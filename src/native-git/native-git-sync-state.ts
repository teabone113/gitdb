import { z } from "zod"
import { GitDbStorageError } from "../errors.js"
import { runGitAllowFailure } from "./git-cli.js"
import { redactCredentials } from "./native-git-config.js"
import { readCommitRef } from "./native-git-publication.js"
import type { NativeGitDatabaseRef } from "./native-git-ref.js"

/**
 * Durable, ref-derived synchronization state of one local-first database
 * (one remote identity and database ref in one persistent bare cache).
 *
 * Everything is stored as Git refs under `refs/gitdb/local/<remote key>/`, so
 * it is written with Git's locked, fsynced ref updates, survives restart and
 * is a Git maintenance root (objects reachable from it are never pruned):
 *
 * For a branch the refs are `<kind>/<branch>` (the Phase 2 layout); for a
 * custom database ref they are `ref/<ref key>/<kind>` (see
 * `NativeGitDatabaseRef`). The kinds are:
 *
 * - `heads/<branch>`: the authoritative local committed tip (#15).
 * - `upstream/<branch>`: the last upstream revision this cache confirmed.
 * - `inflight/<branch>`: the unresolved publication attempt, if any. It points
 *   at an attempt record commit whose first parent is the captured candidate
 *   and whose second parent (when present) is the expected upstream revision,
 *   with the attempt metadata in its tree. Both revisions therefore stay
 *   reachable until the attempt is settled, wherever the local tip moves.
 * - `error/<branch>`: the last synchronization error, as a parentless record.
 *
 * There is no queue to enqueue into. Pending work is derived from the refs:
 * the unpublished commits are exactly `upstream..heads`, so a process killed
 * immediately after a local commit advanced `heads` loses nothing and needs no
 * secondary bookkeeping on restart.
 */
export const LOCAL_NAMESPACE = "refs/gitdb/local"
const ATTEMPT_FILE = "attempt.json"
const ERROR_FILE = "error.json"
/** Same durability as local commits: objects and refs are fsynced, ref locks are never waited for. */
const DURABLE_REF_CONFIG = [
  "-c",
  "core.fsync=committed",
  "-c",
  "core.fsyncMethod=fsync",
  "-c",
  "core.filesRefLockTimeout=0",
]
/** Records are internal metadata; their identity never depends on user Git configuration. */
const RECORD_IDENTITY = {
  GIT_AUTHOR_EMAIL: "gitdb@localhost",
  GIT_AUTHOR_NAME: "GitDB",
  GIT_COMMITTER_EMAIL: "gitdb@localhost",
  GIT_COMMITTER_NAME: "GitDB",
}

/** The refs holding the local-first state of one remote identity and database ref. */
export type NativeGitSyncRefs = {
  readonly error: string
  readonly inFlight: string
  readonly local: string
  readonly upstream: string
}

export function nativeGitSyncRefs(
  remoteKey: string,
  databaseRef: NativeGitDatabaseRef,
): NativeGitSyncRefs {
  const root = `${LOCAL_NAMESPACE}/${remoteKey}`
  return {
    error: databaseRef.slot(root, "error"),
    inFlight: databaseRef.slot(root, "inflight"),
    local: databaseRef.slot(root, "heads"),
    upstream: databaseRef.slot(root, "upstream"),
  }
}

/**
 * Which remote ref the state belongs to. `remoteKey` is credential-free (see
 * `remoteIdentityKey`). `remoteRef` is the canonical full ref. `branch` is how
 * the database ref is named: the branch name when `remoteRef` is
 * `refs/heads/<branch>` (unchanged from Phase 2), and the full ref itself for
 * a custom database ref (#27), so it is always a string; compare `remoteRef`
 * to tell a branch from a custom ref.
 */
export type NativeGitSyncTarget = {
  readonly branch: string
  readonly remoteKey: string
  readonly remoteRef: string
}

/** A durably recorded publication attempt that has not been settled yet. */
export type NativeGitPublicationAttempt = {
  /** The attempt record commit; unique per attempt and the compare-and-swap token to settle it. */
  readonly id: string
  /** The exact local commit to publish. */
  readonly candidate: string
  /** The upstream revision the push must replace (`null`: the remote ref must not exist). */
  readonly expectedUpstream: string | null
  readonly recordedAt: string
  readonly target: NativeGitSyncTarget
}

/**
 * How the remote ref relates to the history this cache published, observed on
 * a privately fetched remote revision. Both histories are kept; nothing is
 * merged, replayed or force-pushed.
 *
 * - `remoteAdvanced`: the remote is an append-only advance of the revision this
 *   cache confirmed (or attempted to publish on), but it does not contain the
 *   local commits: another writer published independently.
 * - `remoteBranchMissing`: the remote ref was deleted although this cache
 *   expected it to exist.
 * - `remoteRewritten`: the remote ref no longer contains the expected revision
 *   (history rewrite or force push).
 * - `remoteCreated`: the remote ref was expected to be absent (a new database),
 *   but another writer created it first.
 */
export type NativeGitSyncConflict = {
  readonly reason: "remoteAdvanced" | "remoteBranchMissing" | "remoteRewritten" | "remoteCreated"
  /** The local committed tip when the conflict was observed. */
  readonly local: string | null
  /** The confirmed upstream revision when the conflict was observed. */
  readonly upstream: string | null
  /** The remote ref observed, `null` when it was absent. */
  readonly remote: string | null
}

/**
 * The last synchronization error. `attempt`, `message` and `recordedAt`
 * describe the latest failed cycle; `conflict` is the last divergence that was
 * verified on a fetched remote revision and has not been resolved since.
 *
 * A conflict is kept across later cycles that could not verify the remote
 * (the remote was unreachable, a local error occurred): their error replaces
 * `message`, while `conflict` and `conflictObservedAt` still describe the
 * last observation, with the local, confirmed upstream and remote tips as
 * they were then. It is replaced only by newly verified evidence (another
 * observed divergence) and cleared by a verified resolution: the remote is
 * back at the expected revision, the candidate is confirmed, or a remote
 * revision is adopted.
 */
export type NativeGitSyncError = {
  /** The attempt that failed, if the error belongs to one. */
  readonly attempt: string | null
  /** Error text with URL credentials removed. */
  readonly message: string
  readonly recordedAt: string
  /** The last verified divergence that needs explicit resolution, if any. */
  readonly conflict: NativeGitSyncConflict | null
  /** When `conflict` was observed on the remote; `null` without one. */
  readonly conflictObservedAt: string | null
}

export type NativeGitSyncStatus = {
  readonly target: NativeGitSyncTarget
  /** Local committed tip; `null` before the database has any local revision. */
  readonly local: string | null
  /** Last confirmed published revision; `null` when none was confirmed. */
  readonly upstream: string | null
  /** True while unpublished local commits or an unresolved attempt exist. */
  readonly pending: boolean
  /** Local commits not in the confirmed upstream history (`upstream..local`). */
  readonly pendingCommits: number
  /** The unresolved publication attempt, kept apart from later local commits. */
  readonly inFlight: NativeGitPublicationAttempt | null
  /** Commits the in-flight attempt would publish (`expectedUpstream..candidate`); 0 without one. */
  readonly inFlightCommits: number
  /** Unpublished local commits not covered by the in-flight attempt; all of them without one. */
  readonly queuedCommits: number
  readonly lastError: NativeGitSyncError | null
}

export type NativeGitCapturedAttempt = {
  readonly attempt: NativeGitPublicationAttempt
  /** False when an unresolved attempt already existed and is returned unchanged. */
  readonly created: boolean
}

/** A sync-state ref no longer holds the value an operation was conditioned on. Nothing changed. */
export class NativeGitSyncStateConflictError extends GitDbStorageError {
  readonly name: string = "NativeGitSyncStateConflictError"
}

const OID = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/)
const AttemptRecord = z.object({
  branch: z.string(),
  candidate: OID,
  expectedUpstream: OID.nullable(),
  kind: z.literal("gitdb.publicationAttempt"),
  recordedAt: z.string(),
  remoteKey: z.string(),
  remoteRef: z.string(),
  version: z.literal(1),
})
const ConflictRecord = z.object({
  local: OID.nullable(),
  reason: z.enum(["remoteAdvanced", "remoteBranchMissing", "remoteRewritten", "remoteCreated"]),
  remote: OID.nullable(),
  upstream: OID.nullable(),
})
const ErrorRecord = z.object({
  attempt: OID.nullable(),
  // Optional, so records written before conflicts were recorded stay readable.
  conflict: ConflictRecord.optional(),
  conflictObservedAt: z.string().optional(),
  branch: z.string(),
  kind: z.literal("gitdb.syncError"),
  message: z.string(),
  recordedAt: z.string(),
  remoteKey: z.string(),
  /** Written for custom database refs only, so branch records keep the Phase 2 shape. */
  remoteRef: z.string().optional(),
  version: z.literal(1),
})

/**
 * Durable synchronization state and its restart-safe primitives. It never runs
 * a network operation; the scheduler and transport (#18) and reconciliation
 * (#19) build on it:
 *
 * 1. `capture()` records the current local tip as the candidate together with
 *    the confirmed upstream it must replace, before anything is sent. If an
 *    attempt is already unresolved (for example after a restart), that attempt
 *    is returned instead, so a new candidate is never recorded over it.
 * 2. Push exactly `attempt.candidate` with a lease on `attempt.expectedUpstream`.
 * 3. Settle by outcome:
 *    - confirmed upstream (push acknowledged, or after restart the remote ref
 *      equals or contains the candidate): `confirm(attempt)` advances the
 *      confirmed upstream to the candidate and clears the attempt in one ref
 *      transaction. The transaction is all-or-nothing up to its commit, but
 *      Git's files backend commits ref updates before it deletes refs
 *      (`files_transaction_finish`), so an interruption or I/O failure can
 *      leave the upstream at the candidate with the attempt still recorded.
 *      `confirm()` and `capture()` recognize that state and finish it;
 *    - definitely not applied (lease rejected, nothing sent):
 *      `abandon(attempt)` clears only the attempt; its commits stay pending;
 *    - unknown: leave the attempt recorded and reconcile it later by its
 *      candidate identity and ancestry against the original expected base.
 *
 * Every settle is conditioned on the attempt record id and is idempotent when
 * repeated after a crash, so no logical mutation is lost or published twice.
 * The confirmed upstream is never moved backwards and an attempt other than
 * the one being settled is never cleared.
 */
export class NativeGitSyncState {
  readonly refs: NativeGitSyncRefs
  readonly target: NativeGitSyncTarget
  readonly #cacheDir: string
  readonly #gitBinary: string
  readonly #ready: () => Promise<void>

  constructor(input: {
    readonly cacheDir: string
    readonly databaseRef: NativeGitDatabaseRef
    readonly gitBinary: string
    /** Prepares the cache before the first operation. */
    readonly ready: () => Promise<void>
    readonly remoteKey: string
  }) {
    this.refs = nativeGitSyncRefs(input.remoteKey, input.databaseRef)
    this.target = {
      branch: input.databaseRef.label,
      remoteKey: input.remoteKey,
      remoteRef: input.databaseRef.ref,
    }
    this.#cacheDir = input.cacheDir
    this.#gitBinary = input.gitBinary
    this.#ready = input.ready
  }

  /** Reads the programmatic synchronization status from durable state only. */
  async readStatus(): Promise<NativeGitSyncStatus> {
    await this.#ready()
    const local = await this.#resolve(this.refs.local)
    const upstream = await this.#resolve(this.refs.upstream)
    const inFlight = await this.readAttempt()
    const lastError = await this.readLastError()
    const pendingCommits = local === null ? 0 : await this.#count(local, [upstream])
    const inFlightCommits =
      inFlight === null ? 0 : await this.#count(inFlight.candidate, [inFlight.expectedUpstream])
    const queuedCommits =
      local === null
        ? 0
        : inFlight === null
          ? pendingCommits
          : await this.#count(local, [upstream, inFlight.candidate])
    return {
      inFlight,
      inFlightCommits,
      lastError,
      local,
      pending: pendingCommits > 0 || inFlight !== null,
      pendingCommits,
      queuedCommits,
      target: this.target,
      upstream,
    }
  }

  /**
   * Whether this remote and branch hold unsettled local-first work: an
   * attempt ref (`inFlight`, whatever its record says) and the number of local
   * commits the confirmed upstream does not contain. Reads refs only; no
   * network, no change.
   */
  async readUnsettledWork(): Promise<{
    readonly inFlight: boolean
    readonly pendingCommits: number
  }> {
    await this.#ready()
    // One subprocess when there is no local-first state at all (the common case).
    const listed = new Set(
      (
        await this.#checked([
          "for-each-ref",
          "--format=%(refname)",
          this.refs.local,
          this.refs.inFlight,
        ])
      )
        .split("\n")
        .filter((line) => line !== ""),
    )
    const inFlight = listed.has(this.refs.inFlight)
    const local = listed.has(this.refs.local) ? await this.#resolve(this.refs.local) : null
    const pendingCommits =
      local === null ? 0 : await this.#count(local, [await this.#resolve(this.refs.upstream)])
    return { inFlight, pendingCommits }
  }

  /** The unresolved publication attempt, verified against its record commit. */
  async readAttempt(): Promise<NativeGitPublicationAttempt | null> {
    await this.#ready()
    const id = await this.#resolve(this.refs.inFlight)
    return id === null ? null : await this.#readAttemptRecord(id)
  }

  async readLastError(): Promise<NativeGitSyncError | null> {
    await this.#ready()
    const id = await this.#resolve(this.refs.error)
    if (id === null) {
      return null
    }
    const record = this.#parse(ErrorRecord, await this.#blob(id, ERROR_FILE), id)
    this.#assertTarget(record, id)
    const conflict = record.conflict ?? null
    return {
      attempt: record.attempt,
      conflict,
      conflictObservedAt:
        conflict === null ? null : (record.conflictObservedAt ?? record.recordedAt),
      message: record.message,
      recordedAt: record.recordedAt,
    }
  }

  /**
   * Durably records the local tip as the next publication candidate and the
   * confirmed upstream as its expected base, before any push. Returns `null`
   * when every local commit is already confirmed upstream. Returns the
   * existing attempt (`created: false`) while one is unresolved. An attempt
   * whose confirmation was interrupted after the confirmed upstream reached its
   * candidate is settled first, so later local commits can be captured.
   */
  async capture(): Promise<NativeGitCapturedAttempt | null> {
    await this.#ready()
    const existing = await this.readAttempt()
    if (existing !== null && !(await this.#finishInterruptedConfirm(existing))) {
      return { attempt: existing, created: false }
    }
    const candidate = await this.#resolve(this.refs.local)
    if (candidate === null) {
      return null
    }
    const expectedUpstream = await this.#resolve(this.refs.upstream)
    if (expectedUpstream !== null) {
      if (await this.#isAncestor(candidate, expectedUpstream)) {
        return null
      }
      if (!(await this.#isAncestor(expectedUpstream, candidate))) {
        throw new GitDbStorageError(
          `native Git local tip ${candidate} of ${this.refs.local} does not contain the confirmed upstream revision ${expectedUpstream}; it cannot be published append-only`,
        )
      }
    }
    const recordedAt = new Date().toISOString()
    const id = await this.#writeRecord(
      ATTEMPT_FILE,
      {
        branch: this.target.branch,
        candidate,
        expectedUpstream,
        kind: "gitdb.publicationAttempt",
        recordedAt,
        remoteKey: this.target.remoteKey,
        remoteRef: this.target.remoteRef,
        version: 1,
      } satisfies z.infer<typeof AttemptRecord>,
      expectedUpstream === null ? [candidate] : [candidate, expectedUpstream],
      `gitdb publication attempt ${candidate}`,
    )
    const created = await this.#git([
      ...DURABLE_REF_CONFIG,
      "update-ref",
      this.refs.inFlight,
      id,
      zeroOid(id),
    ])
    if (created.exitCode !== 0) {
      // Another process recorded an attempt first; that one stands.
      const winner = await this.readAttempt()
      if (winner !== null) {
        return { attempt: winner, created: false }
      }
      throw new GitDbStorageError(
        `native Git could not record the publication attempt in ${this.refs.inFlight}: ${created.stderr.trim()}`,
      )
    }
    return {
      attempt: { candidate, expectedUpstream, id, recordedAt, target: this.target },
      created: true,
    }
  }

  /**
   * Settles a publication confirmed upstream: in one ref transaction the
   * confirmed upstream moves from `expectedUpstream` to `candidate` and the
   * attempt is cleared. Repeating it after it landed is a no-op. If an earlier
   * confirmation was interrupted after the upstream moved but before the
   * attempt was deleted, only the attempt is cleared (compare-and-swap on its
   * id); the upstream is left where it is.
   */
  async confirm(attempt: NativeGitPublicationAttempt): Promise<void> {
    await this.#ready()
    const result = await this.#git([...DURABLE_REF_CONFIG, "update-ref", "--stdin"], {
      input: [
        `update ${this.refs.upstream} ${attempt.candidate} ${attempt.expectedUpstream ?? zeroOid(attempt.candidate)}`,
        `delete ${this.refs.inFlight} ${attempt.id}`,
        "",
      ].join("\n"),
    })
    if (result.exitCode === 0) {
      return
    }
    if (await this.#finishInterruptedConfirm(attempt)) {
      return
    }
    const inFlight = await this.#resolve(this.refs.inFlight)
    throw this.#settleFailure("confirm", attempt, result.stderr, inFlight)
  }

  /**
   * True once `attempt` is settled as confirmed: the confirmed upstream holds
   * its candidate and the attempt is no longer recorded. When the upstream
   * already holds the candidate but the attempt is still recorded (a confirm
   * transaction whose ref update was committed before its deletion), the
   * attempt is cleared by compare-and-swap on its id. The upstream ref is
   * only read, never rolled back, and a different recorded attempt is left
   * untouched.
   */
  async #finishInterruptedConfirm(attempt: NativeGitPublicationAttempt): Promise<boolean> {
    const upstream = await this.#resolve(this.refs.upstream)
    if (upstream === null || !(await this.#isAncestor(attempt.candidate, upstream))) {
      return false
    }
    if ((await this.#resolve(this.refs.inFlight)) !== attempt.id) {
      return true
    }
    await this.#git([...DURABLE_REF_CONFIG, "update-ref", "-d", this.refs.inFlight, attempt.id])
    return (await this.#resolve(this.refs.inFlight)) !== attempt.id
  }

  /**
   * Clears an attempt that definitely did not update the remote ref. Its
   * commits stay pending in the local history for a later attempt. Repeating
   * it after it landed is a no-op.
   */
  async abandon(attempt: NativeGitPublicationAttempt): Promise<void> {
    await this.#ready()
    const result = await this.#git([
      ...DURABLE_REF_CONFIG,
      "update-ref",
      "-d",
      this.refs.inFlight,
      attempt.id,
    ])
    if (result.exitCode === 0) {
      return
    }
    const inFlight = await this.#resolve(this.refs.inFlight)
    if (inFlight === null) {
      return
    }
    throw this.#settleFailure("abandon", attempt, result.stderr, inFlight)
  }

  /**
   * Durably records the last synchronization error, replacing the previous
   * one. A new `conflict` is recorded as observed now. Without one, the
   * previously recorded conflict is carried over unchanged when
   * `keepConflict` is set (the cycle could not verify the remote, so the last
   * observation still stands) and dropped otherwise.
   */
  async recordError(input: {
    readonly attempt?: NativeGitPublicationAttempt | null
    readonly conflict?: NativeGitSyncConflict | null
    readonly keepConflict?: boolean
    readonly message: string
  }): Promise<NativeGitSyncError> {
    await this.#ready()
    const recordedAt = new Date().toISOString()
    let conflict = input.conflict ?? null
    let conflictObservedAt = conflict === null ? null : recordedAt
    if (conflict === null && input.keepConflict === true) {
      // An unreadable previous record has nothing to carry over.
      const previous = await this.readLastError().catch(() => null)
      conflict = previous?.conflict ?? null
      conflictObservedAt = previous?.conflictObservedAt ?? null
    }
    const error: NativeGitSyncError = {
      attempt: input.attempt?.id ?? null,
      conflict,
      conflictObservedAt,
      message: redactCredentials(input.message),
      recordedAt,
    }
    const id = await this.#writeRecord(
      ERROR_FILE,
      {
        attempt: error.attempt,
        message: error.message,
        recordedAt,
        ...(conflict === null
          ? {}
          : { conflict, conflictObservedAt: conflictObservedAt ?? recordedAt }),
        branch: this.target.branch,
        kind: "gitdb.syncError",
        remoteKey: this.target.remoteKey,
        ...(this.target.remoteRef === `refs/heads/${this.target.branch}`
          ? {}
          : { remoteRef: this.target.remoteRef }),
        version: 1,
      } satisfies z.infer<typeof ErrorRecord>,
      [],
      "gitdb synchronization error",
    )
    await this.#checked([...DURABLE_REF_CONFIG, "update-ref", this.refs.error, id])
    return error
  }

  async clearError(): Promise<void> {
    await this.#ready()
    const id = await this.#resolve(this.refs.error)
    if (id !== null) {
      await this.#git([...DURABLE_REF_CONFIG, "update-ref", "-d", this.refs.error, id])
    }
  }

  #settleFailure(
    operation: string,
    attempt: NativeGitPublicationAttempt,
    stderr: string,
    inFlight: string | null,
  ): GitDbStorageError {
    const message = `native Git could not ${operation} publication attempt ${attempt.id} (recorded attempt: ${inFlight ?? "(none)"}): ${stderr.trim()}`
    return inFlight !== attempt.id || /but expected|already exists|lock/i.test(stderr)
      ? new NativeGitSyncStateConflictError(message)
      : new GitDbStorageError(message)
  }

  async #readAttemptRecord(id: string): Promise<NativeGitPublicationAttempt> {
    const record = this.#parse(AttemptRecord, await this.#blob(id, ATTEMPT_FILE), id)
    this.#assertTarget(record, id)
    if (record.remoteRef !== this.target.remoteRef) {
      throw corrupt(id, `it targets ${record.remoteRef}`)
    }
    const parents = (await this.#checked(["rev-list", "--parents", "-n", "1", id]))
      .trim()
      .split(" ")
      .slice(1)
    const expectedParents =
      record.expectedUpstream === null
        ? [record.candidate]
        : [record.candidate, record.expectedUpstream]
    if (parents.join(" ") !== expectedParents.join(" ")) {
      throw corrupt(id, "its parents do not pin the recorded candidate and expected upstream")
    }
    return {
      candidate: record.candidate,
      expectedUpstream: record.expectedUpstream,
      id,
      recordedAt: record.recordedAt,
      target: this.target,
    }
  }

  #assertTarget(
    record: {
      readonly branch: string
      readonly remoteKey: string
      readonly remoteRef?: string | undefined
    },
    id: string,
  ): void {
    // Phase 2 error records of a branch carry no `remoteRef`.
    const remoteRef = record.remoteRef ?? `refs/heads/${record.branch}`
    if (
      record.branch !== this.target.branch ||
      record.remoteKey !== this.target.remoteKey ||
      remoteRef !== this.target.remoteRef
    ) {
      throw corrupt(id, `it belongs to remote ${record.remoteKey} ref ${remoteRef}`)
    }
  }

  #parse<T>(schema: z.ZodType<T>, payload: string, id: string): T {
    let value: unknown
    try {
      value = JSON.parse(payload)
    } catch {
      throw corrupt(id, "its record is not JSON")
    }
    const parsed = schema.safeParse(value)
    if (!parsed.success) {
      throw corrupt(id, "its record has an unexpected shape")
    }
    return parsed.data
  }

  async #writeRecord(
    file: string,
    record: unknown,
    parents: readonly string[],
    message: string,
  ): Promise<string> {
    const blob = (
      await this.#checked([...DURABLE_REF_CONFIG, "hash-object", "-w", "--stdin"], {
        input: `${JSON.stringify(record, null, 2)}\n`,
      })
    ).trim()
    const tree = (
      await this.#checked([...DURABLE_REF_CONFIG, "mktree"], {
        input: `100644 blob ${blob}\t${file}\n`,
      })
    ).trim()
    return (
      await this.#checked(
        [
          ...DURABLE_REF_CONFIG,
          "commit-tree",
          tree,
          ...parents.flatMap((parent) => ["-p", parent]),
          "-m",
          message,
        ],
        { env: RECORD_IDENTITY },
      )
    ).trim()
  }

  async #blob(commit: string, file: string): Promise<string> {
    return await this.#checked(["cat-file", "blob", `${commit}:${file}`])
  }

  async #count(tip: string, exclude: readonly (string | null)[]): Promise<number> {
    const excluded = exclude.filter((oid): oid is string => oid !== null).map((oid) => `^${oid}`)
    return Number.parseInt(
      (await this.#checked(["rev-list", "--count", tip, ...excluded, "--"])).trim(),
      10,
    )
  }

  async #isAncestor(commit: string, descendant: string): Promise<boolean> {
    const result = await this.#git(["merge-base", "--is-ancestor", commit, descendant])
    if (result.exitCode > 1) {
      throw new GitDbStorageError(
        `native Git could not compare ${commit} with ${descendant}: ${result.stderr.trim()}`,
      )
    }
    return result.exitCode === 0
  }

  async #resolve(ref: string): Promise<string | null> {
    return await readCommitRef((args) => this.#git(args), ref)
  }

  async #checked(
    args: readonly string[],
    options: { readonly env?: NodeJS.ProcessEnv; readonly input?: string } = {},
  ): Promise<string> {
    const result = await this.#git(args, options)
    if (result.exitCode !== 0) {
      throw new GitDbStorageError(
        `git ${args.find((arg) => !arg.startsWith("-") && !arg.includes("=")) ?? ""} failed with exit code ${result.exitCode}: ${result.stderr.trim()}`,
      )
    }
    return result.stdout.toString("utf8")
  }

  async #git(
    args: readonly string[],
    options: { readonly env?: NodeJS.ProcessEnv; readonly input?: string } = {},
  ) {
    return await gitInCache(this.#gitBinary, this.#cacheDir, args, options)
  }
}

/**
 * Prune expiry for `cleanNativeGitCache`: unreachable objects younger than this
 * are kept, so objects a concurrent writer has written but not yet referenced
 * (between writing a commit and its ref compare-and-swap) are never removed.
 */
const CLEANUP_PRUNE_EXPIRE = "2.weeks.ago"

/**
 * The supported application cleanup of a native Git cache: Git garbage
 * collection that reclaims space from unreachable objects older than two
 * weeks. It deletes no ref and no directory, so it never removes local-first
 * work (local tips, publication attempts and their pinned commits are refs),
 * an open store's state, or any history reachable from a ref, and it is safe
 * to run while stores on the cache are open and writing. The prune expiry and
 * ref packing are fixed here, overriding repository or user Git configuration
 * such as `gc.pruneExpire=now`. A path that is not a bare Git repository is
 * refused without change.
 *
 * GitDB has no API that deletes a cache directory. A `sync`-mode cache is a
 * disposable copy of the remote that the application may delete while no
 * store has it open; it is rebuilt by the next open. A cache that has held
 * `localFirst` work is authoritative storage and must not be deleted.
 */
export async function cleanNativeGitCache(input: {
  readonly cacheDir: string
  readonly gitBinary?: string
}): Promise<void> {
  const gitBinary = input.gitBinary ?? "git"
  const bare = await gitInCache(gitBinary, input.cacheDir, ["rev-parse", "--is-bare-repository"])
  if (bare.exitCode !== 0 || bare.stdout.toString("utf8").trim() !== "true") {
    throw new GitDbStorageError(
      `native Git cache cleanup refused: ${input.cacheDir} is not a bare Git repository`,
    )
  }
  const result = await gitInCache(gitBinary, input.cacheDir, [
    "-c",
    `gc.pruneExpire=${CLEANUP_PRUNE_EXPIRE}`,
    "-c",
    "gc.packRefs=false",
    "gc",
    "--quiet",
    `--prune=${CLEANUP_PRUNE_EXPIRE}`,
  ])
  if (result.exitCode !== 0) {
    throw new GitDbStorageError(
      `native Git cache cleanup of ${input.cacheDir} failed: ${result.stderr.trim()}`,
    )
  }
}

async function gitInCache(
  gitBinary: string,
  cacheDir: string,
  args: readonly string[],
  options: { readonly env?: NodeJS.ProcessEnv; readonly input?: string } = {},
) {
  // Leading `-c` options must precede `--git-dir` and the subcommand.
  const config: string[] = []
  let index = 0
  while (args[index] === "-c" && args[index + 1] !== undefined) {
    config.push("-c", args[index + 1] as string)
    index += 2
  }
  return await runGitAllowFailure([...config, "--git-dir", cacheDir, ...args.slice(index)], {
    ...options,
    gitBinary,
  })
}

function zeroOid(like: string): string {
  return "0".repeat(like.length)
}

function corrupt(id: string, reason: string): GitDbStorageError {
  return new GitDbStorageError(
    `native Git synchronization record ${id} is not valid for this database: ${reason}`,
  )
}
