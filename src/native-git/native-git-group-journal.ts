import { createHash } from "node:crypto"
import { z } from "zod"
import {
  type GitDbGroupParticipantAttempt,
  GitDbGroupPublicationPendingError,
  GitDbStorageError,
} from "../errors.js"
import { runGitAllowFailure } from "./git-cli.js"
import { gitHubRefProblem } from "./native-git-github-atomic.js"
import {
  lockRefAt,
  NativeGitLocalRefConflictError,
  type RefLock,
  readCommitRef,
} from "./native-git-publication.js"
import {
  NativeGitRecoveryRecordError,
  nativeGitRecoveryRefs,
  nativeGitRevisionRefs,
} from "./native-git-recovery.js"
import { resolveDatabaseRef } from "./native-git-ref.js"
import { nativeGitSyncRefs } from "./native-git-sync-state.js"

/**
 * Durable journal of cross-database group publications (#32), one per
 * persistent bare cache, generalizing the single-ref journal of #12
 * (`native-git-recovery.ts`) to a whole transaction group. Everything is a
 * Git ref under `refs/gitdb/groups/`, written with Git's locked, fsynced
 * compare-and-swap ref updates (`core.fsync=committed`), so it survives a
 * restart, is shared safely by every process and store handle using the
 * cache, and is a Git maintenance root (`cleanNativeGitCache` and `git gc`
 * never prune what it reaches):
 *
 * - `attempts/<transaction id>`: a group attempt without finished local
 *   bookkeeping. It points at the attempt record commit: its parents are
 *   every candidate and every distinct expected base, its tree holds the
 *   transaction id, the certified repository key and physical endpoint, the
 *   participants' remote key, and the exact ordered participant list
 *   (ref, prefix, expected and candidate revision). Every candidate and base
 *   therefore stays reachable for as long as the attempt is unresolved.
 * - `blocks/<ref key>`: one per participant ref, pointing at the same record.
 *   It blocks every overlapping write, retry, refresh confirmation and group
 *   admission of that ref on the cache, whatever prefix, publication mode or
 *   handle the caller uses. The key is a hash of the full ref, so the name
 *   never conflicts with a nested or case-variant ref.
 * - `settled/<transaction id>`: the terminal outcome, kept indefinitely (one
 *   small commit per group). A committed outcome has every candidate as a
 *   parent; a non-commit outcome has none, so candidates of a group that
 *   definitely did not land become ordinary unreachable data for cleanup.
 * - `violations/<transaction id>`: the first history violation (mixed
 *   candidate evidence, a deleted or rewritten ref) a verified observation
 *   found, kept indefinitely. After it, the group is never settled by
 *   exclusion; only every candidate on the remote settles it.
 *
 * Git's files backend installs the writes of a multi-ref transaction one
 * after another, so no step relies on a multi-ref transaction being atomic
 * across a crash: every step writes exactly one ref (optionally verifying
 * others in the same locked transaction) and the order makes every
 * interruption resumable:
 *
 * Recording (before anything is pushed, under every participant's
 * same-cache publication guard):
 * 1. the attempt ref is created (create-only);
 * 2. each block is created (create-only), verifying in the same ref
 *    transaction that the participant's own authority has no pending
 *    single-ref attempt (#12).
 * Only once every block exists is the group **armed**; the push runs only
 * after that. A record that is not armed was never sent and is settled
 * `notCommitted` (`notSent`) without any network operation.
 *
 * Settlement:
 * 1. the outcome is recorded (create-only on the transaction id; an outcome
 *    already recorded stands and is reused);
 * 2. a committed outcome advances every participant's confirmed revision to
 *    its candidate (never backwards, never across a rewrite), conditioned on
 *    the participant's block still holding this record;
 * 3. every block is deleted, conditioned on the record;
 * 4. the attempt ref is deleted, conditioned on the record.
 */
const GROUP_NAMESPACE = "refs/gitdb/groups"
const ATTEMPT_FILE = "group-attempt.json"
const OUTCOME_FILE = "group-outcome.json"
const VIOLATION_FILE = "group-violation.json"
const ABSENCE_FILE = "group-absence.json"
const DURABLE = ["-c", "core.fsync=committed", "-c", "core.fsyncMethod=fsync"]
/** Records are internal metadata; their identity never depends on user Git configuration. */
const RECORD_IDENTITY = {
  GIT_AUTHOR_EMAIL: "gitdb@localhost",
  GIT_AUTHOR_NAME: "GitDB",
  GIT_COMMITTER_EMAIL: "gitdb@localhost",
  GIT_COMMITTER_NAME: "GitDB",
}
const ADVANCE_ATTEMPTS = 20
const TRANSACTION_ID = z.string().regex(/^[0-9a-f]{32}$/)
const OID = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/)

/** The block ref of `ref` on a cache (see the module comment). */
export function groupBlockRef(ref: string): string {
  return `${GROUP_NAMESPACE}/blocks/${createHash("sha256").update(ref, "utf8").digest("hex").slice(0, 32)}`
}

/**
 * The publication fence of `ref` on a cache: a ref that never exists and is
 * only ever locked (`lockRefAt` of an absent ref, a prepared and then aborted
 * ref transaction). Unlike the publication guard, which is keyed by the
 * configured remote spelling, it is keyed by the full ref name only, so
 * every native publisher of that ref name on the cache serializes on it,
 * whatever remote spelling (another path, a symlink, a rewritten URL),
 * prefix or publication mode it uses:
 *
 * - every publication through a store's publication guard (sync and
 *   remote-authoritative writes, initialization, single-ref record and
 *   retry, every group participant) holds it from its group block check
 *   through its push and settlement;
 * - a local-first push holds it from its block check through the push;
 * - a group holds every participant's fence (after the guard, in ref order)
 *   from before its record through its settlement; group resolution holds
 *   them under the guards as well.
 *
 * A writer therefore can never pass its block check, wait, and push while a
 * group that armed meanwhile is unresolved: the group cannot record or arm
 * until the writer has pushed and released the fence, and every writer
 * after it sees the block. Fences of different refs never interact. The
 * lock is held by a `git update-ref --stdin` child that aborts (removing the
 * lock file) when its parent exits or dies, so a crash leaves no fence held.
 */
export function groupFenceRef(ref: string): string {
  return `${GROUP_NAMESPACE}/fences/${createHash("sha256").update(ref, "utf8").digest("hex").slice(0, 32)}`
}

/** How long a publisher waits for another holder of a ref's fence (a push of that ref in flight). */
export const GROUP_FENCE_TIMEOUT_MS = 60_000

/**
 * Acquires the publication fence of `ref` (see `groupFenceRef`), waiting at
 * most `timeoutMs` for another holder. A `GitDbStorageError` when it cannot
 * be acquired: nothing may be published then.
 */
export async function acquireGroupFence(
  input: { readonly cacheDir: string; readonly gitBinary: string },
  ref: string,
  timeoutMs: number = GROUP_FENCE_TIMEOUT_MS,
): Promise<RefLock> {
  const fence = groupFenceRef(ref)
  try {
    return await lockRefAt(
      // `gitdb.lock=fence` changes nothing in Git; it only names the process
      // (diagnostics and tests tell it from a publication guard's lock).
      { args: ["-c", "gitdb.lock=fence", "--git-dir", input.cacheDir], gitBinary: input.gitBinary },
      { expected: null, ref: fence, timeoutMs },
    )
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new GitDbStorageError(
      `native Git could not acquire the publication fence of ${ref} (${fence}) on cache ${input.cacheDir}${error instanceof NativeGitLocalRefConflictError ? ` within ${timeoutMs} ms (another publication of this ref on the cache is in flight)` : ""}; nothing was published: ${detail}`,
      { cause: error },
    )
  }
}

/** Prefix of every block ref (a `for-each-ref` pattern). */
export const GROUP_BLOCK_NAMESPACE = `${GROUP_NAMESPACE}/blocks/`

/**
 * The repository a certified group push reaches.
 *
 * - Git's local transport (#31): the real path of the bare repository and
 *   its device and inode, so a re-pointed symlink or a repository replaced
 *   at the same path is never taken for the recorded one. Records written
 *   before GitHub groups existed have exactly this shape.
 * - GitHub (`kind: "github"`): the canonical credential-free endpoint
 *   `https://github.com/<owner>/<repo>.git` and the opted-in ref namespace
 *   (`githubAtomicRefPrefix`) every participant was checked against.
 *   Recovery and retries use exactly these, never another spelling.
 */
export type NativeGitGroupEndpoint =
  | {
      readonly path: string
      readonly device: string
      readonly inode: string
    }
  | {
      readonly kind: "github"
      /** The canonical endpoint, credential-free. */
      readonly url: string
      /** The `githubAtomicRefPrefix` of every participant. */
      readonly refPrefix: string
    }

/**
 * Durable evidence (#39) that a verified observation found a deleted
 * source (a `delete` or `moveFrom` participant) absent while the group was
 * unresolved. Tied to the attempt record and to the participant's exact
 * lease (the source revision it was deleted at). Absence alone never proves
 * the deletion; but once observed, the ref seen present again later is a
 * recreation, never the original ref still at its lease.
 */
export type NativeGitObservedAbsence = {
  readonly ref: string
  /** The participant's exact lease: the source revision the deletion was conditioned on. */
  readonly expectedRevision: string
  readonly observedAt: string
}

/** What a group record holds (see `NativeGitPendingGroupPublication`). */
export type NativeGitGroupRecordInput = {
  readonly transactionId: string
  /** The verified, credential-free repository key the group was certified for. */
  readonly repository: string
  /** The credential-free key of the participants' configured remote spelling (their cache bookkeeping key). */
  readonly remoteKey: string
  readonly endpoint: NativeGitGroupEndpoint
  /** Every participant, in group order. */
  readonly participants: readonly GitDbGroupParticipantAttempt[]
}

/** A history violation recorded for a group (the first one is kept). */
export type NativeGitGroupHistoryViolation = {
  /**
   * `mixed`: some candidates are on the remote and others are not, which one
   * atomic push never produces (a ref was rewritten, or the transport was not
   * all-or-nothing); `deleted` / `rewritten`: a participant ref was deleted,
   * or no longer descends from its expected or confirmed revision, without
   * its candidate; `recreated` (#39): a deleted source that a verified
   * observation found absent is present again (even at exactly its lease),
   * so the ref is not one continuous original incarnation and neither a
   * retry nor an exclusion may be decided from it.
   */
  readonly kind: "mixed" | "deleted" | "rewritten" | "recreated"
  /** The remote revision observed per ref (`null`: absent); refs that could not be observed are omitted. */
  readonly observed: Readonly<Record<string, string | null>>
  readonly detectedAt: string
  readonly detail: string
}

/** How a committed group outcome was established. */
export type NativeGitGroupCommittedEvidence =
  /** The remote acknowledged every update of the one atomic push. */
  | "acknowledgement"
  /** A verified batched fetch found every candidate at its ref's tip or in its verified history. */
  | "remoteHistory"

/** How a definite group non-commit was established. */
export type NativeGitGroupNotCommittedEvidence =
  /** The first push was refused as a whole because a lease was stale. */
  | "conflict"
  /** The first push was refused as a whole for another reason (for example a hook). */
  | "rejected"
  /**
   * A verified fetch (repeated under every participant's publication guard)
   * found at least one participant ref advanced append-only past its
   * expected revision without its candidate, and no candidate on the remote:
   * the group's leases can never all succeed again.
   */
  | "excluded"
  /** The record was never armed (a crash or failure while recording): no push was ever sent. */
  | "notSent"

/** The durable terminal outcome of a group attempt. */
export type NativeGitGroupPublicationOutcome = {
  readonly transactionId: string
  readonly repository: string
  readonly participants: readonly GitDbGroupParticipantAttempt[]
  /** The remote revision observed per ref when the outcome was established; `null` when nothing was observed. */
  readonly observed: Readonly<Record<string, string | null>> | null
  readonly historyViolation: NativeGitGroupHistoryViolation | null
  readonly settledAt: string
} & (
  | { readonly status: "committed"; readonly evidence: NativeGitGroupCommittedEvidence }
  | { readonly status: "notCommitted"; readonly evidence: NativeGitGroupNotCommittedEvidence }
)

/** A durably recorded group attempt whose bookkeeping is not finished. */
export type NativeGitPendingGroupPublication = NativeGitGroupRecordInput & {
  /** The attempt record commit (the compare-and-swap token of every later step). */
  readonly recordId: string
  readonly recordedAt: string
  /** Whether every participant's block holds this record: only an armed group can have been sent. */
  readonly armed: boolean
  readonly historyViolation: NativeGitGroupHistoryViolation | null
  /**
   * Deleted sources a verified observation already found absent (#39),
   * durable across processes and restarts; empty for ordinary groups.
   */
  readonly observedAbsent: readonly NativeGitObservedAbsence[]
  /** A terminal outcome already recorded whose bookkeeping was interrupted; resolution finishes it. */
  readonly outcome: NativeGitGroupPublicationOutcome | null
}

const Participant = z.object({
  /** `null` only for a lifecycle deletion (`delete`, `moveFrom`, #39). */
  candidate: OID.nullable(),
  expected: OID.nullable(),
  /** Version 1 records only updates; version 2 (#39) adds leased deletions and moves. */
  operation: z.enum(["update", "delete", "moveFrom", "moveTo"]),
  move: z.object({ from: z.string(), to: z.string() }).optional(),
  prefix: z.string(),
  ref: z.string(),
})
const AttemptRecord = z.object({
  endpoint: z.union([
    z
      .object({
        kind: z.literal("github"),
        refPrefix: z.string().startsWith("refs/gitdb-").endsWith("/"),
        url: z.string().regex(/^https:\/\/github\.com\/[a-z0-9-]+\/[a-z0-9._-]+\.git$/),
      })
      .strict(),
    z.object({ device: z.string(), inode: z.string(), path: z.string() }),
  ]),
  kind: z.literal("gitdb.groupPublicationAttempt"),
  participants: z.array(Participant).min(1),
  recordedAt: z.string(),
  remoteKey: z.string(),
  repository: z.string(),
  transactionId: TRANSACTION_ID,
  version: z.union([z.literal(1), z.literal(2)]),
})
const Observed = z.record(z.string(), OID.nullable())
const Violation = z.object({
  detail: z.string(),
  detectedAt: z.string(),
  kind: z.enum(["mixed", "deleted", "rewritten", "recreated"]),
  observed: Observed,
})
const ViolationRecord = Violation.extend({
  record: OID,
  transactionId: TRANSACTION_ID,
  type: z.literal("gitdb.groupPublicationHistoryViolation"),
  version: z.literal(1),
})
const AbsenceRecord = z.object({
  absent: z.array(z.object({ expected: OID, observedAt: z.string(), ref: z.string() })).min(1),
  record: OID,
  transactionId: TRANSACTION_ID,
  type: z.literal("gitdb.groupPublicationAbsence"),
  version: z.literal(1),
})
const OutcomeRecord = z.object({
  evidence: z.enum([
    "acknowledgement",
    "remoteHistory",
    "conflict",
    "rejected",
    "excluded",
    "notSent",
  ]),
  kind: z.literal("gitdb.groupPublicationOutcome"),
  observed: Observed.nullable(),
  /** The outcome is self-contained: the attempt record is not reachable from it. */
  participants: z.array(Participant).min(1),
  record: OID,
  repository: z.string(),
  settledAt: z.string(),
  status: z.enum(["committed", "notCommitted"]),
  transactionId: TRANSACTION_ID,
  version: z.union([z.literal(1), z.literal(2)]),
  violation: Violation.nullable(),
})
const COMMITTED = new Set(["acknowledgement", "remoteHistory"])

/** The decision a settlement records. */
export type NativeGitGroupSettlement = {
  readonly evidence: NativeGitGroupCommittedEvidence | NativeGitGroupNotCommittedEvidence
  readonly observed: Readonly<Record<string, string | null>> | null
}

/** Internal: an exclusion (or `notSent`) was refused because a history violation is recorded. */
export class NativeGitGroupExclusionRefusedError extends GitDbStorageError {
  readonly name: string = "NativeGitGroupExclusionRefusedError"

  constructor(readonly violation: NativeGitGroupHistoryViolation) {
    super(
      `a history violation (${violation.kind}) was recorded for this group; it cannot be settled by exclusion`,
    )
  }
}

/** The bookkeeping refs of one participant's own authority on the cache. */
function authorityRefs(remoteKey: string, participant: { ref: string; prefix: string }) {
  const databaseRef = resolveDatabaseRef({ ref: participant.ref })
  const revision = nativeGitRevisionRefs(remoteKey, participant.prefix, databaseRef)
  return {
    confirmed: revision.confirmed,
    /** The same-cache publication guard ref of `#acquirePublicationGuard`. */
    guard: nativeGitSyncRefs(remoteKey, databaseRef).local,
    pending: nativeGitRecoveryRefs(revision.root, databaseRef).pending,
  }
}

/** The publication guard ref every publisher of `ref` through `remoteKey` locks on a cache. */
export function groupGuardRef(remoteKey: string, ref: string): string {
  return nativeGitSyncRefs(remoteKey, resolveDatabaseRef({ ref })).local
}

/** The typed refusal of an operation on `ref` while `group` is unresolved. */
export function groupPendingError(
  group: NativeGitPendingGroupPublication,
  ref: string,
  detail: string,
): GitDbGroupPublicationPendingError {
  const participant =
    group.participants.find((entry) => entry.ref === ref) ??
    (group.participants[0] as GitDbGroupParticipantAttempt)
  return new GitDbGroupPublicationPendingError(
    `cross-database transaction ${group.transactionId} over ${group.participants.map((entry) => entry.ref).join(", ")} has ${group.outcome === null ? "no terminal outcome" : "a recorded outcome whose local bookkeeping was interrupted"} on cache; ${ref} stays blocked until the whole group is resolved with resolveGroupPublication({ transactionId: "${group.transactionId}" }); ${detail}`,
    ref,
    participant.expectedRevision,
    participant.candidateRevision,
    group.transactionId,
    group.participants,
  )
}

export class NativeGitGroupJournal {
  readonly #cacheDir: string
  readonly #gitBinary: string

  constructor(input: { readonly cacheDir: string; readonly gitBinary: string }) {
    this.#cacheDir = input.cacheDir
    this.#gitBinary = input.gitBinary
  }

  /** Every group attempt with unfinished bookkeeping, in transaction id order. Local only. */
  async list(): Promise<readonly NativeGitPendingGroupPublication[]> {
    const listed = await this.#checked([
      "for-each-ref",
      "--format=%(refname)",
      `${GROUP_NAMESPACE}/attempts/`,
    ])
    const found: NativeGitPendingGroupPublication[] = []
    for (const name of listed.split("\n").filter(Boolean)) {
      const id = name.slice(`${GROUP_NAMESPACE}/attempts/`.length)
      const group = await this.read(id)
      if (group !== null) found.push(group)
    }
    return found
  }

  /** The unfinished attempt `transactionId`, verified against its record, or `null`. */
  async read(transactionId: string): Promise<NativeGitPendingGroupPublication | null> {
    if (!TRANSACTION_ID.safeParse(transactionId).success) return null
    const recordId = await this.#resolve(`${GROUP_NAMESPACE}/attempts/${transactionId}`)
    if (recordId === null) return null
    const record = await this.readRecord(recordId)
    if (record.transactionId !== transactionId) {
      throw corrupt(recordId, `it records transaction ${record.transactionId}`)
    }
    const blocks = await this.#blockValues(record.participants.map((entry) => entry.ref))
    return {
      ...record,
      armed: record.participants.every((entry) => blocks.get(entry.ref) === recordId),
      historyViolation: await this.readViolation(transactionId),
      observedAbsent: await this.readAbsences(transactionId, recordId, record.participants),
      outcome: await this.readOutcome(transactionId),
      recordId,
    }
  }

  /**
   * The unfinished attempt that blocks `ref` on this cache, or `null`. One
   * local Git process when nothing blocks it.
   */
  async readBlocking(ref: string): Promise<NativeGitPendingGroupPublication | null> {
    const recordId = await this.#resolve(groupBlockRef(ref))
    return recordId === null ? null : await this.#blockingRecord(ref, recordId)
  }

  /** Resolves a block value read elsewhere (for example by a combined `for-each-ref`). */
  async blockingRecord(ref: string, recordId: string): Promise<NativeGitPendingGroupPublication> {
    return await this.#blockingRecord(ref, recordId)
  }

  async #blockingRecord(ref: string, recordId: string): Promise<NativeGitPendingGroupPublication> {
    const record = await this.readRecord(recordId)
    if (!record.participants.some((entry) => entry.ref === ref)) {
      throw corrupt(recordId, `it blocks ${ref}, which is not one of its participants`)
    }
    const group = await this.read(record.transactionId)
    if (group !== null && group.recordId === recordId) return group
    // A block whose attempt ref is gone (an interrupted cleanup of step 3 or
    // 4 cannot produce this; a manual change can): keep blocking, from the
    // record alone, until resolution clears it.
    return {
      ...record,
      armed: false,
      historyViolation: await this.readViolation(record.transactionId),
      observedAbsent: await this.readAbsences(record.transactionId, recordId, record.participants),
      outcome: await this.readOutcome(record.transactionId),
      recordId,
    }
  }

  /** The verified content of an attempt record commit. */
  async readRecord(recordId: string): Promise<NativeGitGroupRecordInput & { recordedAt: string }> {
    const record = this.#parse(AttemptRecord, await this.#blob(recordId, ATTEMPT_FILE), recordId)
    const parents = await this.#parents(recordId)
    const participants = record.participants.map(participantOf)
    const problem = participantsProblem(participants, record.version)
    if (problem !== null) throw corrupt(recordId, problem)
    if (parents.join(" ") !== recordParents(participants).join(" ")) {
      throw corrupt(recordId, "its parents do not pin every recorded candidate and expected base")
    }
    if (new Set(participants.map((entry) => entry.ref)).size !== participants.length) {
      throw corrupt(recordId, "it lists a ref twice")
    }
    const endpoint = record.endpoint
    if ("kind" in endpoint) {
      // A GitHub group: every participant was admitted under its namespace.
      for (const entry of participants) {
        const outside = gitHubRefProblem(endpoint.refPrefix, entry.ref)
        if (outside !== null) throw corrupt(recordId, outside)
      }
    }
    return {
      endpoint: record.endpoint,
      participants: Object.freeze(participants),
      recordedAt: record.recordedAt,
      remoteKey: record.remoteKey,
      repository: record.repository,
      transactionId: record.transactionId,
    }
  }

  async readOutcome(transactionId: string): Promise<NativeGitGroupPublicationOutcome | null> {
    if (!TRANSACTION_ID.safeParse(transactionId).success) return null
    const id = await this.#resolve(`${GROUP_NAMESPACE}/settled/${transactionId}`)
    if (id === null) return null
    const record = this.#parse(OutcomeRecord, await this.#blob(id, OUTCOME_FILE), id)
    const participants = Object.freeze(record.participants.map(participantOf))
    const committed = COMMITTED.has(record.evidence)
    if (
      record.transactionId !== transactionId ||
      committed !== (record.status === "committed") ||
      participantsProblem(participants, record.version) !== null ||
      (await this.#parents(id)).join(" ") !==
        (committed ? outcomeParents(participants).join(" ") : "")
    ) {
      throw corrupt(id, `it is not a consistent outcome of group ${transactionId}`)
    }
    const base = {
      historyViolation: record.violation,
      observed: record.observed,
      participants,
      repository: record.repository,
      settledAt: record.settledAt,
      transactionId,
    }
    return committed
      ? {
          ...base,
          evidence: record.evidence as NativeGitGroupCommittedEvidence,
          status: "committed",
        }
      : {
          ...base,
          evidence: record.evidence as NativeGitGroupNotCommittedEvidence,
          status: "notCommitted",
        }
  }

  async readViolation(transactionId: string): Promise<NativeGitGroupHistoryViolation | null> {
    if (!TRANSACTION_ID.safeParse(transactionId).success) return null
    const id = await this.#resolve(`${GROUP_NAMESPACE}/violations/${transactionId}`)
    if (id === null) return null
    const record = this.#parse(ViolationRecord, await this.#blob(id, VIOLATION_FILE), id)
    if (record.transactionId !== transactionId || (await this.#parents(id)).length !== 0) {
      throw corrupt(id, `it is not a history violation of group ${transactionId}`)
    }
    return {
      detail: record.detail,
      detectedAt: record.detectedAt,
      kind: record.kind,
      observed: record.observed,
    }
  }

  /**
   * Durably records the attempt before anything is pushed (see the module
   * comment): the record, then every block. Returns the armed attempt. If a
   * block cannot be created (another unresolved group holds the ref, or the
   * participant's authority has a pending single-ref attempt), the record is
   * settled `notSent` and cleared again, and the typed refusal is thrown;
   * nothing is pushed either way.
   */
  async record(input: NativeGitGroupRecordInput): Promise<NativeGitPendingGroupPublication> {
    const recordedAt = new Date().toISOString()
    const recordId = await this.#writeRecord(
      ATTEMPT_FILE,
      {
        endpoint: input.endpoint,
        kind: "gitdb.groupPublicationAttempt",
        participants: input.participants.map(participantRecord),
        recordedAt,
        remoteKey: input.remoteKey,
        repository: input.repository,
        transactionId: input.transactionId,
        version: recordVersion(input.participants),
      } satisfies z.infer<typeof AttemptRecord>,
      recordParents(input.participants),
      `gitdb group publication attempt ${input.transactionId}`,
    )
    const attemptRef = `${GROUP_NAMESPACE}/attempts/${input.transactionId}`
    const created = await this.#git([
      ...DURABLE,
      "update-ref",
      "-m",
      "gitdb-group:record",
      attemptRef,
      recordId,
      zeroOid(recordId),
    ])
    if (created.exitCode !== 0) {
      throw new GitDbStorageError(
        `native Git could not record cross-database transaction ${input.transactionId} in ${attemptRef}; nothing was pushed: ${created.stderr.trim()}`,
      )
    }
    const group: NativeGitPendingGroupPublication = {
      ...input,
      armed: false,
      historyViolation: null,
      observedAbsent: [],
      outcome: null,
      recordId,
      recordedAt,
    }
    // Every block in one ref transaction, each verifying in it that the
    // participant's own authority has no pending single-ref attempt. The
    // files backend may install part of it if interrupted: a partly armed
    // group is never pushed and is settled `notSent` by resolution.
    const result = await this.#git(
      [...DURABLE, "update-ref", "-m", "gitdb-group:block", "--stdin"],
      {
        input: input.participants
          .map((participant) => {
            const own = authorityRefs(input.remoteKey, participant)
            return `create ${groupBlockRef(participant.ref)} ${recordId}\nverify ${own.pending} ${zeroOid(recordId)}\n`
          })
          .join(""),
      },
    )
    if (result.exitCode !== 0) {
      let refusal: Error | null = null
      for (const participant of input.participants) {
        refusal ??= await this.#blockRefusal(
          participant,
          groupBlockRef(participant.ref),
          authorityRefs(input.remoteKey, participant).pending,
          recordId,
        )
      }
      // Never armed, so never sent: settle and clear it now (or leave it
      // unarmed for resolution, which settles it the same way).
      await this.settle(group, { evidence: "notSent", observed: null }).catch(() => undefined)
      throw (
        refusal ??
        new GitDbStorageError(
          `native Git could not block the participant refs of cross-database transaction ${input.transactionId}; nothing was pushed: ${result.stderr.trim()}`,
        )
      )
    }
    return { ...group, armed: true }
  }

  async #blockRefusal(
    participant: GitDbGroupParticipantAttempt,
    block: string,
    pending: string,
    recordId: string,
  ): Promise<Error | null> {
    const holder = await this.#resolve(block).catch(() => null)
    if (holder !== null && holder !== recordId) {
      const other = await this.#blockingRecord(participant.ref, holder).catch(() => null)
      if (other !== null) {
        return groupPendingError(other, participant.ref, "no new group was recorded or pushed")
      }
    }
    const single = await this.#resolve(pending).catch(() => null)
    if (single !== null) {
      return new GitDbStorageError(
        `native Git could not record the group: ${participant.ref} (prefix ${participant.prefix}) has a pending single-ref publication attempt (${pending}); resolve it with resolvePendingPublication() first; nothing was pushed`,
      )
    }
    return null
  }

  /**
   * The observed absences recorded for the attempt `recordId` (#39), each
   * verified to name a deleted source of that record at its exact lease.
   * Evidence of another (earlier) record of the same transaction id is not
   * this attempt's evidence: it is ignored.
   */
  async readAbsences(
    transactionId: string,
    recordId: string,
    participants: readonly GitDbGroupParticipantAttempt[],
  ): Promise<readonly NativeGitObservedAbsence[]> {
    if (!TRANSACTION_ID.safeParse(transactionId).success) return []
    // Only a group that deletes a source can hold absence evidence.
    if (participants.every((entry) => entry.candidateRevision !== null)) return []
    const id = await this.#resolve(`${GROUP_NAMESPACE}/absences/${transactionId}`)
    if (id === null) return []
    const record = this.#parse(AbsenceRecord, await this.#blob(id, ABSENCE_FILE), id)
    if (record.transactionId !== transactionId || (await this.#parents(id)).length !== 0) {
      throw corrupt(id, `it is not absence evidence of group ${transactionId}`)
    }
    if (record.record !== recordId) return []
    const seen = new Set<string>()
    return Object.freeze(
      record.absent.map((entry) => {
        const participant = participants.find((candidate) => candidate.ref === entry.ref)
        if (
          participant === undefined ||
          participant.candidateRevision !== null ||
          participant.expectedRevision !== entry.expected ||
          seen.has(entry.ref)
        ) {
          throw corrupt(
            id,
            `${entry.ref} is not a deleted source of group ${transactionId} at its lease`,
          )
        }
        seen.add(entry.ref)
        return Object.freeze({
          expectedRevision: entry.expected,
          observedAt: entry.observedAt,
          ref: entry.ref,
        })
      }),
    )
  }

  /**
   * Durably adds `refs` (deleted sources a verified observation just found
   * absent) to the group's absence evidence (#39), conditioned on the
   * attempt still being recorded. Evidence is only ever added, never
   * removed while the group is unresolved. Returns the evidence recorded.
   */
  async recordAbsences(
    group: NativeGitPendingGroupPublication,
    refs: readonly string[],
  ): Promise<readonly NativeGitObservedAbsence[]> {
    const ref = `${GROUP_NAMESPACE}/absences/${group.transactionId}`
    const attemptRef = `${GROUP_NAMESPACE}/attempts/${group.transactionId}`
    for (let round = 0; round < ADVANCE_ATTEMPTS; round += 1) {
      const current = await this.#resolve(ref)
      const existing = await this.readAbsences(
        group.transactionId,
        group.recordId,
        group.participants,
      )
      const missing = refs.filter((name) => !existing.some((entry) => entry.ref === name))
      if (missing.length === 0) return existing
      const observedAt = new Date().toISOString()
      const absent = [
        ...existing.map((entry) => ({
          expected: entry.expectedRevision,
          observedAt: entry.observedAt,
          ref: entry.ref,
        })),
        ...missing.map((name) => {
          const participant = group.participants.find((entry) => entry.ref === name)
          if (participant === undefined || participant.candidateRevision !== null) {
            throw new GitDbStorageError(
              `${name} is not a deleted source of cross-database transaction ${group.transactionId}; no absence was recorded`,
            )
          }
          return { expected: participant.expectedRevision as string, observedAt, ref: name }
        }),
      ]
      const id = await this.#writeRecord(
        ABSENCE_FILE,
        {
          absent,
          record: group.recordId,
          transactionId: group.transactionId,
          type: "gitdb.groupPublicationAbsence",
          version: 1,
        } satisfies z.infer<typeof AbsenceRecord>,
        [],
        `gitdb group publication absence ${group.transactionId}`,
      )
      const result = await this.#git(
        [...DURABLE, "update-ref", "-m", "gitdb-group:absence", "--stdin"],
        {
          input: `update ${ref} ${id} ${current ?? zeroOid(id)}\nverify ${attemptRef} ${group.recordId}\n`,
        },
      )
      if (result.exitCode === 0) {
        return await this.readAbsences(group.transactionId, group.recordId, group.participants)
      }
      if ((await this.#resolve(attemptRef)) !== group.recordId) {
        throw new GitDbStorageError(
          `cross-database transaction ${group.transactionId} is no longer recorded as attempt ${group.recordId}; no absence was recorded`,
        )
      }
      await new Promise((resolve) => setTimeout(resolve, 5 + round * 5))
    }
    throw new GitDbStorageError(
      `native Git could not record the observed absence of ${refs.join(", ")} for cross-database transaction ${group.transactionId}; nothing was decided`,
    )
  }

  /**
   * Durably records a history violation for `group` (create-only,
   * conditioned on the attempt still being recorded). The first one is kept
   * and returned.
   */
  async recordViolation(
    group: NativeGitPendingGroupPublication,
    found: Omit<NativeGitGroupHistoryViolation, "detectedAt">,
  ): Promise<NativeGitGroupHistoryViolation | null> {
    const existing = await this.readViolation(group.transactionId)
    if (existing !== null) return existing
    const id = await this.#writeRecord(
      VIOLATION_FILE,
      {
        detail: found.detail,
        detectedAt: new Date().toISOString(),
        kind: found.kind,
        observed: { ...found.observed },
        record: group.recordId,
        transactionId: group.transactionId,
        type: "gitdb.groupPublicationHistoryViolation",
        version: 1,
      } satisfies z.infer<typeof ViolationRecord>,
      [],
      `gitdb group publication history violation ${group.transactionId}`,
    )
    const ref = `${GROUP_NAMESPACE}/violations/${group.transactionId}`
    const created = await this.#git(
      [...DURABLE, "update-ref", "-m", "gitdb-group:violation", "--stdin"],
      {
        input: `create ${ref} ${id}\nverify ${GROUP_NAMESPACE}/attempts/${group.transactionId} ${group.recordId}\n`,
      },
    )
    const recorded = await this.readViolation(group.transactionId)
    if (created.exitCode !== 0 && recorded === null) {
      throw new GitDbStorageError(
        `native Git could not record the history violation of cross-database transaction ${group.transactionId}; it stays unresolved: ${created.stderr.trim()}`,
      )
    }
    return recorded
  }

  /**
   * Settles `group` (see the module comment for the order). Idempotent: an
   * outcome already recorded is kept and returned, and the remaining
   * bookkeeping is finished. An exclusion or `notSent` is recorded only if
   * no history violation is recorded, checked in the same ref transaction
   * (`NativeGitGroupExclusionRefusedError` otherwise).
   */
  async settle(
    group: NativeGitPendingGroupPublication,
    decided: NativeGitGroupSettlement,
  ): Promise<NativeGitGroupPublicationOutcome> {
    const outcome = group.outcome ?? (await this.#recordOutcome(group, decided))
    await this.finish(group, outcome)
    return outcome
  }

  /**
   * Steps 2 to 4 of settlement for a group whose outcome is recorded.
   * Idempotent. Steps 2 and 3 each try one ref transaction for every
   * participant first (an interrupted one may install part of it, which the
   * next run finishes) and fall back to one ref at a time.
   */
  async finish(
    group: NativeGitPendingGroupPublication,
    outcome: NativeGitGroupPublicationOutcome,
  ): Promise<void> {
    const confirmedRefs = group.participants.map(
      (participant) => authorityRefs(group.remoteKey, participant).confirmed,
    )
    const blocks = group.participants.map((participant) => groupBlockRef(participant.ref))
    // The absence evidence (#39) only matters while the group is unresolved;
    // read with the other refs (no extra process).
    const absenceRef = `${GROUP_NAMESPACE}/absences/${group.transactionId}`
    const values = await this.#values([...blocks, ...confirmedRefs, absenceRef])
    if (outcome.status === "committed") {
      const updates: string[] = []
      const pending: GitDbGroupParticipantAttempt[] = []
      for (const [index, participant] of group.participants.entries()) {
        const block = blocks[index] as string
        if (values.get(block) !== group.recordId) continue
        const ref = confirmedRefs[index] as string
        const current = values.get(ref) ?? null
        const candidate = participant.candidateRevision
        if (candidate === null) {
          // A confirmed deletion or move source (#39): the source authority's
          // confirmed revision is released (only if it is still the deleted
          // revision or one of its ancestors, never a newer one), so the
          // cache no longer pins the deleted history for it. Objects stay
          // wherever anything else reaches them (another database, an
          // archive destination, an unresolved attempt); nothing is erased.
          if (current === null) continue
          const expected = participant.expectedRevision as string
          if (current !== expected && !(await this.#isAncestor(current, expected))) continue
          updates.push(`delete ${ref} ${current}\nverify ${block} ${group.recordId}\n`)
          pending.push(participant)
          continue
        }
        if (current === candidate) continue
        // A candidate is a direct child of its lease, so a confirmed
        // revision still at the lease always advances; anything else is
        // compared (never backwards, never across a rewrite).
        if (current !== null && current !== participant.expectedRevision) {
          if (await this.#isAncestor(candidate, current)) continue
          if (!(await this.#isAncestor(current, candidate))) continue
        }
        updates.push(
          `update ${ref} ${candidate} ${current ?? zeroOid(candidate)}\nverify ${block} ${group.recordId}\n`,
        )
        pending.push(participant)
      }
      if (updates.length > 0) {
        const batched = await this.#git(
          [...DURABLE, "update-ref", "-m", "gitdb-group:confirm", "--stdin"],
          { input: updates.join("") },
        )
        if (batched.exitCode !== 0) {
          for (const participant of pending) await this.#advanceConfirmed(group, participant)
        }
      }
    }
    const held = blocks.filter((block) => values.get(block) === group.recordId)
    if (held.length > 0) {
      const batched = await this.#git(
        [...DURABLE, "update-ref", "-m", "gitdb-group:unblock", "--stdin"],
        { input: held.map((block) => `delete ${block} ${group.recordId}\n`).join("") },
      )
      if (batched.exitCode !== 0) {
        for (const block of held) {
          const deleted = await this.#git([
            ...DURABLE,
            "update-ref",
            "-m",
            "gitdb-group:unblock",
            "-d",
            block,
            group.recordId,
          ])
          if (deleted.exitCode !== 0 && (await this.#resolve(block)) === group.recordId) {
            throw new GitDbStorageError(
              `native Git recorded the outcome of cross-database transaction ${group.transactionId} but could not clear ${block}; it stays blocked until resolved again: ${deleted.stderr.trim()}`,
            )
          }
        }
      }
    }
    const absence = values.get(absenceRef) ?? null
    if (absence !== null) {
      await this.#git([
        ...DURABLE,
        "update-ref",
        "-m",
        "gitdb-group:clear",
        "-d",
        absenceRef,
        absence,
      ])
    }
    const attemptRef = `${GROUP_NAMESPACE}/attempts/${group.transactionId}`
    const cleared = await this.#git([
      ...DURABLE,
      "update-ref",
      "-m",
      "gitdb-group:clear",
      "-d",
      attemptRef,
      group.recordId,
    ])
    if (cleared.exitCode !== 0 && (await this.#resolve(attemptRef)) === group.recordId) {
      throw new GitDbStorageError(
        `native Git recorded the outcome of cross-database transaction ${group.transactionId} but could not clear ${attemptRef}; resolve it again: ${cleared.stderr.trim()}`,
      )
    }
  }

  async #recordOutcome(
    group: NativeGitPendingGroupPublication,
    decided: NativeGitGroupSettlement,
  ): Promise<NativeGitGroupPublicationOutcome> {
    const committed = COMMITTED.has(decided.evidence)
    const negative = decided.evidence === "excluded" || decided.evidence === "notSent"
    const violation = await this.readViolation(group.transactionId)
    if (negative && violation !== null) throw new NativeGitGroupExclusionRefusedError(violation)
    const id = await this.#writeRecord(
      OUTCOME_FILE,
      {
        evidence: decided.evidence,
        kind: "gitdb.groupPublicationOutcome",
        observed: decided.observed === null ? null : { ...decided.observed },
        participants: group.participants.map(participantRecord),
        record: group.recordId,
        repository: group.repository,
        settledAt: new Date().toISOString(),
        status: committed ? "committed" : "notCommitted",
        transactionId: group.transactionId,
        version: recordVersion(group.participants),
        violation,
      } satisfies z.infer<typeof OutcomeRecord>,
      committed ? outcomeParents(group.participants) : [],
      `gitdb group publication outcome ${group.transactionId}`,
    )
    const ref = `${GROUP_NAMESPACE}/settled/${group.transactionId}`
    const violationRef = `${GROUP_NAMESPACE}/violations/${group.transactionId}`
    const created = await this.#git(
      [...DURABLE, "update-ref", "-m", "gitdb-group:outcome", "--stdin"],
      {
        input: negative
          ? `create ${ref} ${id}\nverify ${violationRef} ${zeroOid(id)}\n`
          : `create ${ref} ${id}\n`,
      },
    )
    if (created.exitCode !== 0) {
      // Another process settled the same group first; that outcome stands.
      const existing = await this.readOutcome(group.transactionId)
      if (existing === null && negative) {
        const recorded = await this.readViolation(group.transactionId)
        if (recorded !== null) throw new NativeGitGroupExclusionRefusedError(recorded)
      }
      if (existing === null) {
        throw new GitDbStorageError(
          `native Git could not record the outcome of cross-database transaction ${group.transactionId} in ${ref}; it stays unresolved: ${created.stderr.trim()}`,
        )
      }
      if (existing.status !== (committed ? "committed" : "notCommitted")) {
        throw new NativeGitRecoveryRecordError(
          `cross-database transaction ${group.transactionId} is already settled as ${existing.status} (${existing.evidence}), but new evidence says ${decided.evidence}; the recorded outcome is kept and the remote history needs inspection`,
        )
      }
      return existing
    }
    return (await this.readOutcome(group.transactionId)) as NativeGitGroupPublicationOutcome
  }

  /**
   * Advances one participant's confirmed revision to its committed candidate
   * by compare-and-swap, verifying in the same ref transaction that the
   * participant's block still holds this record. A confirmed revision that
   * already contains the candidate, or that the candidate does not descend
   * from (a rewrite), is left as it is.
   */
  async #advanceConfirmed(
    group: NativeGitPendingGroupPublication,
    participant: GitDbGroupParticipantAttempt,
  ): Promise<void> {
    const ref = authorityRefs(group.remoteKey, participant).confirmed
    const block = groupBlockRef(participant.ref)
    const candidate = participant.candidateRevision
    for (let round = 0; round < ADVANCE_ATTEMPTS; round += 1) {
      if ((await this.#resolve(block)) !== group.recordId) return
      const current = await this.#resolve(ref)
      if (candidate === null) {
        // Release a deleted source's confirmed revision (#39), as in `finish`.
        if (current === null) return
        const expected = participant.expectedRevision as string
        if (current !== expected && !(await this.#isAncestor(current, expected))) return
        const released = await this.#git(
          [...DURABLE, "update-ref", "-m", "gitdb-group:release", "--stdin"],
          { input: `delete ${ref} ${current}\nverify ${block} ${group.recordId}\n` },
        )
        if (released.exitCode === 0) return
        await new Promise((resolve) => setTimeout(resolve, 5 + round * 5))
        continue
      }
      if (current === candidate) return
      if (current !== null) {
        if (await this.#isAncestor(candidate, current)) return
        if (!(await this.#isAncestor(current, candidate))) return
      }
      const result = await this.#git(
        [...DURABLE, "update-ref", "-m", "gitdb-group:confirm", "--stdin"],
        {
          input: `update ${ref} ${candidate} ${current ?? zeroOid(candidate)}\nverify ${block} ${group.recordId}\n`,
        },
      )
      if (result.exitCode === 0) return
      await new Promise((resolve) => setTimeout(resolve, 5 + round * 5))
    }
    throw new GitDbStorageError(
      `native Git could not advance ${ref} to committed candidate ${candidate} of cross-database transaction ${group.transactionId}; it stays blocked until resolved again`,
    )
  }

  /** The values of the given full refs that exist, in one local process. */
  async #values(names: readonly string[]): Promise<ReadonlyMap<string, string>> {
    const listed = await this.#checked([
      "for-each-ref",
      "--format=%(refname) %(objectname)",
      ...names,
    ])
    const wanted = new Set(names)
    const values = new Map<string, string>()
    for (const line of listed.split("\n")) {
      const [name, oid] = line.split(" ")
      if (name !== undefined && oid !== undefined && wanted.has(name)) values.set(name, oid)
    }
    return values
  }

  /** Every block value of `refs` in one local process. */
  async #blockValues(refs: readonly string[]): Promise<ReadonlyMap<string, string>> {
    const names = new Map(refs.map((ref) => [groupBlockRef(ref), ref]))
    const listed = await this.#checked([
      "for-each-ref",
      "--format=%(refname) %(objectname)",
      ...names.keys(),
    ])
    const values = new Map<string, string>()
    for (const line of listed.split("\n")) {
      const [name, oid] = line.split(" ")
      const ref = name === undefined ? undefined : names.get(name)
      if (ref !== undefined && oid !== undefined) values.set(ref, oid)
    }
    return values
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

  #parse<T>(schema: z.ZodType<T>, payload: string, id: string): T {
    let value: unknown
    try {
      value = JSON.parse(payload)
    } catch {
      throw corrupt(id, "its record is not JSON")
    }
    const parsed = schema.safeParse(value)
    if (!parsed.success) throw corrupt(id, "its record has an unexpected shape")
    return parsed.data
  }

  async #parents(id: string): Promise<readonly string[]> {
    return (await this.#checked(["rev-list", "--parents", "-n", "1", id]))
      .trim()
      .split(" ")
      .slice(1)
  }

  async #writeRecord(
    file: string,
    record: unknown,
    parents: readonly string[],
    message: string,
  ): Promise<string> {
    const blob = (
      await this.#checked([...DURABLE, "hash-object", "-w", "--stdin"], {
        input: `${JSON.stringify(record, null, 2)}\n`,
      })
    ).trim()
    const tree = (
      await this.#checked([...DURABLE, "mktree"], { input: `100644 blob ${blob}\t${file}\n` })
    ).trim()
    return (
      await this.#checked(
        [
          ...DURABLE,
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
    const result = await this.#git(["cat-file", "blob", `${commit}:${file}`])
    if (result.exitCode !== 0) {
      throw corrupt(commit, `its ${file} cannot be read: ${result.stderr.trim()}`)
    }
    return result.stdout.toString("utf8")
  }

  async #resolve(ref: string): Promise<string | null> {
    try {
      return await readCommitRef((args) => this.#git(args), ref)
    } catch (error: unknown) {
      throw new NativeGitRecoveryRecordError(
        `native Git group recovery ref ${ref} cannot be read; it was left unchanged: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
    }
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
    const config: string[] = []
    let index = 0
    while (args[index] === "-c" && args[index + 1] !== undefined) {
      config.push("-c", args[index + 1] as string)
      index += 2
    }
    return await runGitAllowFailure(
      [...config, "--git-dir", this.#cacheDir, ...args.slice(index)],
      { ...options, gitBinary: this.#gitBinary },
    )
  }
}

function participantOf(entry: z.infer<typeof Participant>): GitDbGroupParticipantAttempt {
  // An ordinary update keeps exactly its #31/#32 shape (no lifecycle fields).
  return Object.freeze({
    candidateRevision: entry.candidate,
    expectedRevision: entry.expected,
    prefix: entry.prefix,
    ref: entry.ref,
    ...(entry.operation === "update" ? {} : { operation: entry.operation }),
    ...(entry.move === undefined ? {} : { move: Object.freeze({ ...entry.move }) }),
  })
}

function participantRecord(entry: GitDbGroupParticipantAttempt): z.infer<typeof Participant> {
  return {
    candidate: entry.candidateRevision,
    expected: entry.expectedRevision,
    operation: entry.operation ?? "update",
    ...(entry.move === undefined ? {} : { move: { from: entry.move.from, to: entry.move.to } }),
    prefix: entry.prefix,
    ref: entry.ref,
  }
}

/** Version 1 records only ordinary updates; a record with a lifecycle participant is version 2 (#39). */
function recordVersion(participants: readonly GitDbGroupParticipantAttempt[]): 1 | 2 {
  return participants.some((entry) => entry.operation !== undefined) ? 2 : 1
}

/**
 * Why a recorded participant list is not a consistent group, or `null`:
 * updates have candidates, deletions an exact lease and no candidate, and
 * every move is one `moveFrom` (leased deletion) and one `moveTo`
 * (create-only, with a candidate) naming each other.
 */
function participantsProblem(
  participants: readonly GitDbGroupParticipantAttempt[],
  version: number,
): string | null {
  for (const entry of participants) {
    const operation = entry.operation ?? "update"
    if (version === 1 && operation !== "update")
      return "a version 1 record lists a lifecycle participant"
    if (operation === "update" && (entry.candidateRevision === null || entry.move !== undefined)) {
      return `update ${entry.ref} has no candidate`
    }
    if (
      (operation === "delete" || operation === "moveFrom") &&
      (entry.candidateRevision !== null || entry.expectedRevision === null)
    ) {
      return `deletion of ${entry.ref} is not an exact leased deletion`
    }
    if (operation === "delete" && entry.move !== undefined)
      return `deletion of ${entry.ref} names a move`
    if (
      operation === "moveTo" &&
      (entry.candidateRevision === null || entry.expectedRevision !== null)
    ) {
      return `move destination ${entry.ref} is not a create-only update`
    }
    if (operation === "moveFrom" || operation === "moveTo") {
      const move = entry.move
      if (move === undefined || (operation === "moveFrom" ? move.from : move.to) !== entry.ref) {
        return `move participant ${entry.ref} does not name its own ref`
      }
      const other = participants.find(
        (candidate) =>
          candidate.ref === (operation === "moveFrom" ? move.to : move.from) &&
          candidate.operation === (operation === "moveFrom" ? "moveTo" : "moveFrom") &&
          candidate.move?.from === move.from &&
          candidate.move?.to === move.to,
      )
      if (other === undefined) return `move participant ${entry.ref} has no counterpart`
    }
  }
  return null
}

/** Every candidate, then every distinct expected base, in group order. */
function recordParents(participants: readonly GitDbGroupParticipantAttempt[]): readonly string[] {
  const parents: string[] = []
  for (const entry of participants) {
    if (entry.candidateRevision !== null && !parents.includes(entry.candidateRevision)) {
      parents.push(entry.candidateRevision)
    }
  }
  for (const entry of participants) {
    if (entry.expectedRevision !== null && !parents.includes(entry.expectedRevision)) {
      parents.push(entry.expectedRevision)
    }
  }
  return parents
}

/**
 * The parents of a committed outcome: every candidate, in group order (a
 * deletion has none, so a confirmed delete keeps nothing reachable; a move
 * keeps its destination revision).
 */
function outcomeParents(participants: readonly GitDbGroupParticipantAttempt[]): readonly string[] {
  const parents: string[] = []
  for (const entry of participants) {
    if (entry.candidateRevision !== null && !parents.includes(entry.candidateRevision)) {
      parents.push(entry.candidateRevision)
    }
  }
  return parents
}

function zeroOid(like: string): string {
  return "0".repeat(like.length)
}

function corrupt(id: string, reason: string): NativeGitRecoveryRecordError {
  return new NativeGitRecoveryRecordError(
    `native Git group recovery record ${id} is not valid: ${reason}; it was left unchanged`,
  )
}
