import { createHash } from "node:crypto"
import { z } from "zod"
import {
  type GitDbObservedRevision,
  GitDbPublicationPendingError,
  GitDbStorageError,
} from "../errors.js"
import { runGitAllowFailure } from "./git-cli.js"
import { readCommitRef } from "./native-git-publication.js"
import type { NativeGitDatabaseRef } from "./native-git-ref.js"
import type { NativeGitLocalRepositoryIdentity } from "./native-git-remote-identity.js"

/**
 * Durable recovery journal of remote-authoritative publication (#12), for one
 * local authority: one persistent bare cache, remote identity, database ref
 * and database prefix. Everything is a Git ref under the authority's revision
 * root (`refs/gitdb/revisions/<remote key>/<prefix key>/`), written with
 * Git's locked, fsynced compare-and-swap ref updates, so it survives restart,
 * is shared safely by processes using the same cache, and is a Git
 * maintenance root (`cleanNativeGitCache` never prunes what it reaches).
 * For a branch the refs below are `<kind>/<branch>` (the Phase 3 layout); a
 * custom database ref uses `ref/<ref key>/<kind>` (see `NativeGitDatabaseRef`):
 *
 * - `pending/<branch>`: the one publication attempt of this authority that has
 *   no terminal outcome yet. It points at an attempt record commit whose
 *   first parent is the exact candidate and whose second parent (when the ref
 *   was not absent) is the exact expected base, with the stable attempt
 *   identity, target and operation in its tree. Both revisions therefore stay
 *   reachable for as long as the attempt is pending, whatever else moves.
 * - `settled/<branch>/<attempt id>`: the terminal outcome of an attempt,
 *   kept indefinitely (one small commit per attempt). A committed outcome has
 *   the candidate as its parent; a non-commit outcome has none, so the
 *   candidate of a publication that definitely did not happen becomes
 *   ordinary unreachable data for cleanup to reclaim.
 * - `violations/<branch>/<attempt id>`: the first history violation (a deleted
 *   or rewritten ref) a verified observation found while the attempt was
 *   pending, kept indefinitely and never replaced. Once one is recorded, the
 *   attempt can no longer be settled as an append-only exclusion (a tip that
 *   looks compatible again proves nothing after a known discontinuity); only
 *   positive evidence (the candidate on the remote) settles it.
 * - `confirmed/<branch>` (owned by the store): the last confirmed revision. A
 *   committed settlement advances it to the candidate; nothing else moves it
 *   while an attempt is pending.
 *
 * Every step is its own single-ref transaction, because Git's files backend
 * installs the writes of a multi-ref transaction one after another (updates
 * before deletions), so an interrupted multi-write transaction is not atomic
 * (the Phase 2 precedent, `NativeGitSyncState.confirm`). Settlement therefore
 * runs in an order that every interruption leaves resumable:
 *
 * 1. the terminal outcome is recorded (create-only on the attempt id; an
 *    outcome already recorded for that id stands and is reused),
 * 2. a committed outcome advances the confirmed revision to the candidate,
 *    conditioned on the attempt still being the pending one,
 * 3. the pending ref is deleted, conditioned on the attempt record id.
 *
 * A pending ref whose attempt already has a recorded outcome is reported as
 * such and finished (steps 2 and 3) only by explicit resolution. No step ever
 * clears or replaces a newer attempt, releases the pin before a terminal
 * outcome is durable, or rewrites an outcome.
 */
const ATTEMPT_FILE = "attempt.json"
const OUTCOME_FILE = "outcome.json"
const VIOLATION_FILE = "violation.json"
const DURABLE_REF_CONFIG = ["-c", "core.fsync=committed", "-c", "core.fsyncMethod=fsync"]
/** Records are internal metadata; their identity never depends on user Git configuration. */
const RECORD_IDENTITY = {
  GIT_AUTHOR_EMAIL: "gitdb@localhost",
  GIT_AUTHOR_NAME: "GitDB",
  GIT_COMMITTER_EMAIL: "gitdb@localhost",
  GIT_COMMITTER_NAME: "GitDB",
}
const ADVANCE_ATTEMPTS = 20

/**
 * The remote ref and database a recovery record belongs to. `remoteKey` is
 * credential-free. `ref` is the canonical full ref. `branch` is how the
 * database ref is named: the branch name when `ref` is `refs/heads/<branch>`
 * (unchanged from Phase 3), and the full ref itself for a custom database ref
 * (#27), so it is always a string; compare `ref` to tell them apart.
 */
export type NativeGitPublicationTarget = {
  readonly branch: string
  readonly prefix: string
  readonly ref: string
  readonly remoteKey: string
}

/** How a committed outcome was established. */
export type NativeGitCommittedEvidence =
  /** The remote acknowledged the ref update of this exact candidate. */
  | "acknowledgement"
  /** A verified fetch found the candidate at the remote tip. */
  | "remoteTip"
  /** A verified fetch found the candidate in the history of the remote tip. */
  | "remoteAncestry"

/** How a definite non-commit was established. */
export type NativeGitNotCommittedEvidence =
  /** The first push of the attempt was refused because the ref no longer held the expected base. */
  | "conflict"
  /** The first push of the attempt was refused by the remote for another reason (for example a hook). */
  | "rejected"
  /**
   * A verified fetch found the ref advanced append-only past the expected base
   * (or created, for a create-only attempt) without the candidate, so the
   * attempt's lease can never succeed again.
   */
  | "excluded"

/**
 * What was known about the remote ref when an outcome was established. A
 * definite refusal stays definite whether or not the ref could be observed
 * afterwards; this only says what is known about the tip.
 */
export type NativeGitOutcomeObservation =
  /**
   * A verified fetch (or, for `acknowledgement`, the remote's acknowledged ref
   * update) showed the ref at `revision`; `null` is a verified absent ref.
   */
  | { readonly status: "observed"; readonly revision: string | null }
  /** The ref was fetched to be observed, and the fetch failed; `reason` says why. */
  | { readonly status: "unavailable"; readonly reason: string }
  /** The ref was not observed (a hook or other refusal is reported without a fetch). */
  | { readonly status: "unobserved" }

/**
 * A history violation a verified observation found while an attempt was
 * pending, recorded durably for that attempt (the first one is kept).
 */
export type NativeGitRecordedHistoryViolation = {
  readonly kind: "deleted" | "rewritten"
  /** The remote revision observed (`null`: the ref was absent). */
  readonly observedRevision: string | null
  readonly detectedAt: string
  readonly detail: string
}

/** The durable terminal outcome of one publication attempt. */
export type NativeGitPublicationOutcome = {
  readonly attemptId: string
  readonly candidateRevision: string
  readonly expectedRevision: string | null
  /** What was known about the remote ref when the outcome was established. */
  readonly observation: NativeGitOutcomeObservation
  /**
   * The observed remote revision (`null`: verified absent). Present only when
   * `observation.status` is `"observed"`; an unavailable or unobserved tip
   * has no `observedRevision`.
   */
  readonly observedRevision?: string | null
  /** A history violation recorded while the attempt was pending, or `null`. */
  readonly historyViolation: NativeGitRecordedHistoryViolation | null
  readonly settledAt: string
  readonly target: NativeGitPublicationTarget
} & (
  | { readonly status: "committed"; readonly evidence: NativeGitCommittedEvidence }
  | { readonly status: "notCommitted"; readonly evidence: NativeGitNotCommittedEvidence }
)

/**
 * Credential-free pinned endpoint identity stored on opt-in publication
 * attempts (#62) so same-cache observation and retry fail closed if `origin`,
 * URL rewrites, or local symlinks change across callback or restart.
 */
export type NativeGitPinnedEndpointBinding = {
  readonly repository: string
  readonly local?: NativeGitLocalRepositoryIdentity
}

/** A durably recorded publication attempt without a terminal outcome yet. */
export type NativeGitPendingPublication = {
  /** Stable identity of the attempt, also carried by the candidate commit (`GitDB-Attempt:`). */
  readonly attemptId: string
  /** The attempt record commit (the compare-and-swap token of its settlement). */
  readonly recordId: string
  readonly operation: "initialize" | "write"
  readonly target: NativeGitPublicationTarget
  /** The exact revision the push is conditioned on; `null`: the ref had to be absent. */
  readonly expectedRevision: string | null
  /** The prior confirmed revision replaced only after a create-only recreation commits. */
  readonly replacesConfirmed?: string
  /** The exact candidate offered to the remote. */
  readonly candidateRevision: string
  readonly recordedAt: string
  /**
   * Verified endpoint identity pinned for opt-in external-persistence attempts
   * (#62); omitted for default/legacy records.
   */
  readonly pinnedEndpoint?: NativeGitPinnedEndpointBinding
  /**
   * The first history violation observed for this attempt (see
   * `NativeGitRecordedHistoryViolation`), or `null`. It survives restarts
   * and later observations, and rules out settling by exclusion.
   */
  readonly historyViolation: NativeGitRecordedHistoryViolation | null
  /**
   * A terminal outcome already recorded for this attempt whose local
   * bookkeeping was interrupted (for example by a crash); explicit resolution
   * finishes it and returns it. `null`: no outcome is known yet.
   */
  readonly outcome: NativeGitPublicationOutcome | null
}

export type NativeGitResolvePendingInput = {
  /**
   * The attempt to resolve. When it is no longer pending, its recorded
   * terminal outcome is returned unchanged (`notFound` without one). Defaults
   * to this authority's pending attempt.
   */
  readonly attemptId?: string
  /**
   * When verified evidence shows the remote ref still at the attempt's
   * expected base (still absent, for a create-only attempt), push exactly the
   * recorded candidate once more with exactly the original lease. Nothing is
   * re-staged or re-applied. Default `false`: resolution only observes.
   */
  readonly retry?: boolean
}

/**
 * Versioned, JSON-serializable record of a single-ref remote-authoritative
 * publication attempt persisted outside the local Git cache (#62). Bound to
 * the verified credential-free repository identity (`resolveDatabaseIdentity`),
 * physical local repository identity when local transport is used, full ref,
 * prefix, exact expected and candidate SHAs, canonical candidate commit bytes
 * for receipt self-integrity, and any caller-persisted history violation.
 */
export type NativeGitExternalPendingPublication = {
  readonly kind: "gitdb.externalRemotePublicationAttempt"
  readonly version: 1
  readonly attemptId: string
  readonly operation: "initialize" | "write"
  /** Verified, credential-free repository key (`resolveDatabaseIdentity().repository`). */
  readonly repository: string
  /**
   * Physical local repository identity (`path`, `device`, `inode`) when the
   * pinned endpoint uses Git's local transport, so symlink or directory swaps
   * across callback or restart fail closed. Omitted for network transports.
   */
  readonly localRepository?: NativeGitLocalRepositoryIdentity
  readonly ref: string
  readonly prefix: string
  /** Exact revision the push is conditioned on (`null`: create-only). */
  readonly expectedRevision: string | null
  /** Exact candidate commit SHA offered to the remote. */
  readonly candidateRevision: string
  /**
   * Base64-encoded canonical Git commit object bytes of `candidateRevision`.
   * Verified against `candidateRevision` (canonical Git object hash), exact
   * parent(s) (`expectedRevision`), and exact `GitDB-Attempt: <attemptId>`
   * trailer before trusting positive or negative remote evidence.
   */
  readonly candidateCommit: string
  readonly recordedAt: string
  /**
   * First history violation observed for this attempt, or `null`. When
   * `resolvePendingPublication({ record })` returns `status: "historyViolation"`,
   * its `record` carries this recorded violation; callers must durably persist
   * that updated `record` before any subsequent resolution so a later sibling
   * tip can never authorize exclusion or replay.
   */
  readonly historyViolation: NativeGitRecordedHistoryViolation | null
}

/**
 * Resolve an externally persisted publication attempt record against the remote
 * (#62). Observation-only: `retry` is not supported for external records.
 */
export type NativeGitResolveExternalPendingInput = {
  readonly record: NativeGitExternalPendingPublication
  readonly attemptId?: undefined
  readonly retry?: false
}

/**
 * What `resolvePendingPublication({ record })` established by observing the
 * remote against an externally persisted attempt record (#62).
 */
export type NativeGitExternalPublicationResolution =
  /** Terminal outcome established from verified remote history (or existing same-cache settlement). */
  | NativeGitPublicationOutcome
  /** No terminal outcome could be established from the remote observation. */
  | {
      readonly status: "unknown"
      readonly record: NativeGitExternalPendingPublication
      readonly reason: Extract<
        NativeGitUnknownOutcomeReason,
        "remoteAtExpected" | "remoteUnavailable" | "historyIncomplete"
      >
      /** What the verified fetch saw, or why the remote could not be observed. */
      readonly observed: GitDbObservedRevision
      readonly retried: false
      readonly detail: string
    }
  /**
   * The remote ref was deleted, or its history no longer extends the expected
   * base (or confirmed revision) and does not contain the candidate; or a
   * history violation was previously recorded on `record` and the remote now
   * lacks the candidate. Callers MUST durably persist `record` (which carries
   * `historyViolation`) before any subsequent resolution.
   */
  | {
      readonly status: "historyViolation"
      readonly record: NativeGitExternalPendingPublication
      readonly historyViolation: NativeGitRecordedHistoryViolation
      readonly kind: "deleted" | "rewritten"
      /** What the remote holds now (`null`: absent). */
      readonly observedRevision: string | null
      readonly detail: string
    }

/** Why a resolution could not establish a terminal outcome. */
export type NativeGitUnknownOutcomeReason =
  /**
   * The remote ref is still at the expected base (still absent, for a
   * create-only attempt). This does not show that the candidate was never
   * published: an earlier push may still land, so it stays pending.
   */
  | "remoteAtExpected"
  /** The remote could not be fetched. */
  | "remoteUnavailable"
  /** The fetched history could not be verified completely (for example a shallow cache, missing objects). */
  | "historyIncomplete"
  /**
   * An explicit retry was refused while an earlier push may still land: by the
   * remote (for example a hook), or, with `retried: false`, before anything was
   * sent because client push policy cannot apply to an opt-in push (#62).
   */
  | "retryRejected"
  /** An explicit retry reported no definite outcome. */
  | "retryUncertain"

/** What `resolvePendingPublication()` established. Terminal results are idempotent. */
export type NativeGitPublicationResolution =
  /** Terminal: durably recorded; repeated resolution returns the same outcome. */
  | NativeGitPublicationOutcome
  /** No terminal outcome; the attempt stays pending, its candidate pinned, writes blocked. */
  | {
      readonly status: "unknown"
      readonly attempt: NativeGitPendingPublication
      readonly reason: NativeGitUnknownOutcomeReason
      /** What the verified fetch saw, or why the remote could not be observed. */
      readonly observed: GitDbObservedRevision
      /** Whether this resolution pushed the original candidate again. */
      readonly retried: boolean
      readonly detail: string
    }
  /**
   * The remote ref was deleted, or its history no longer extends the
   * expected base or the confirmed revision, and does not contain the
   * candidate; or such a violation was recorded earlier for this attempt
   * (`attempt.historyViolation`) and the remote now lacks the candidate. The
   * attempt stays pending, its violation recorded durably, and needs operator
   * inspection: only the candidate on the remote can settle it.
   */
  | {
      readonly status: "historyViolation"
      readonly attempt: NativeGitPendingPublication
      readonly kind: "deleted" | "rewritten"
      /** What the remote holds now (`null`: absent). */
      readonly observedRevision: string | null
      readonly detail: string
    }
  /** Nothing is pending for this authority (and no `attemptId` was given). */
  | { readonly status: "none" }
  /** `attemptId` is neither pending nor settled in this cache. */
  | { readonly status: "notFound"; readonly attemptId: string }

const OID = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/)
const ATTEMPT_ID = z.string().regex(/^[0-9a-f]{32}$/)
const REPOSITORY_KEY = z.string().regex(/^[0-9a-f]{32}$/)
const LocalRepositorySchema = z
  .object({
    device: z.string().min(1),
    inode: z.string().min(1),
    path: z.string().min(1),
  })
  .strict()
const PinnedEndpointSchema = z
  .object({
    local: LocalRepositorySchema.optional(),
    repository: REPOSITORY_KEY,
  })
  .strict()
const ExternalViolationSchema = z
  .object({
    detail: z.string().min(1),
    detectedAt: z.string().min(1),
    kind: z.enum(["deleted", "rewritten"]),
    observedRevision: OID.nullable(),
  })
  .strict()
const ExternalAttemptRecord = z
  .object({
    attemptId: ATTEMPT_ID,
    candidateCommit: z.string().min(1),
    candidateRevision: OID,
    expectedRevision: OID.nullable(),
    historyViolation: ExternalViolationSchema.nullable(),
    kind: z.literal("gitdb.externalRemotePublicationAttempt"),
    localRepository: LocalRepositorySchema.optional(),
    operation: z.enum(["initialize", "write"]),
    prefix: z.string().min(1),
    recordedAt: z.string().min(1),
    ref: z.string().min(1),
    repository: REPOSITORY_KEY,
    version: z.literal(1),
  })
  .strict()
const Target = {
  branch: z.string(),
  prefix: z.string(),
  ref: z.string(),
  remoteKey: z.string(),
}
const AttemptRecord = z.object({
  ...Target,
  attemptId: ATTEMPT_ID,
  candidate: OID,
  expected: OID.nullable(),
  kind: z.literal("gitdb.remotePublicationAttempt"),
  operation: z.enum(["initialize", "write"]),
  pinnedEndpoint: PinnedEndpointSchema.optional(),
  recordedAt: z.string(),
  replacesConfirmed: OID.optional(),
  version: z.literal(1),
})
const Violation = z.object({
  detail: z.string(),
  detectedAt: z.string(),
  kind: z.enum(["deleted", "rewritten"]),
  observed: OID.nullable(),
})
const ViolationRecord = Violation.extend({
  ...Target,
  attemptId: ATTEMPT_ID,
  kind: z.enum(["deleted", "rewritten"]),
  record: OID,
  type: z.literal("gitdb.remotePublicationHistoryViolation"),
  version: z.literal(1),
})
const Observation = z.discriminatedUnion("status", [
  z.object({ revision: OID.nullable(), status: z.literal("observed") }),
  z.object({ reason: z.string(), status: z.literal("unavailable") }),
  z.object({ status: z.literal("unobserved") }),
])
const OutcomeRecord = z.object({
  ...Target,
  attemptId: ATTEMPT_ID,
  candidate: OID,
  evidence: z.enum([
    "acknowledgement",
    "remoteTip",
    "remoteAncestry",
    "conflict",
    "rejected",
    "excluded",
  ]),
  expected: OID.nullable(),
  kind: z.literal("gitdb.remotePublicationOutcome"),
  /** Version 2: what was known about the tip (version 1 has only `observed`). */
  observation: Observation.optional(),
  observed: OID.nullable(),
  record: OID,
  settledAt: z.string(),
  status: z.enum(["committed", "notCommitted"]),
  version: z.union([z.literal(1), z.literal(2)]),
  violation: Violation.nullable().optional(),
})
const COMMITTED = new Set(["acknowledgement", "remoteTip", "remoteAncestry"])

export type NativeGitRecoveryRefs = {
  readonly confirmed: string
  readonly pending: string
  /** Prefix of the settled outcome refs; an outcome is at `<settled><attempt id>`. */
  readonly settled: string
  /** Prefix of the recorded history violations; one is at `<violations><attempt id>`. */
  readonly violations: string
}

/** The revision bookkeeping refs of one remote-authoritative authority (remote key, prefix, ref). */
export type NativeGitRevisionRefs = {
  readonly confirmed: string
  readonly root: string
}

export const REVISION_REF_NAMESPACE = "refs/gitdb/revisions"

export function nativeGitRevisionRefs(
  remoteKey: string,
  prefix: string,
  databaseRef: NativeGitDatabaseRef,
): NativeGitRevisionRefs {
  const prefixKey = createHash("sha256").update(prefix, "utf8").digest("hex").slice(0, 16)
  const root = `${REVISION_REF_NAMESPACE}/${remoteKey}/${prefixKey}`
  return { confirmed: databaseRef.slot(root, "confirmed"), root }
}

export function nativeGitRecoveryRefs(
  root: string,
  databaseRef: NativeGitDatabaseRef,
): NativeGitRecoveryRefs {
  return {
    confirmed: databaseRef.slot(root, "confirmed"),
    pending: databaseRef.slot(root, "pending"),
    settled: `${databaseRef.slot(root, "settled")}/`,
    violations: `${databaseRef.slot(root, "violations")}/`,
  }
}

/** A recovery record is unreadable or does not belong to this authority. Nothing was changed. */
export class NativeGitRecoveryRecordError extends GitDbStorageError {
  readonly name: string = "NativeGitRecoveryRecordError"
}

/**
 * Internal: an exclusion was not recorded because a history violation was
 * recorded for the attempt first (checked in the same ref transaction).
 */
export class NativeGitExclusionRefusedError extends GitDbStorageError {
  readonly name: string = "NativeGitExclusionRefusedError"

  constructor(readonly violation: NativeGitRecordedHistoryViolation) {
    super(
      `a history violation (${violation.kind}) was recorded for this attempt; it cannot be settled by exclusion`,
    )
  }
}

/** The evidence a settlement records. */
export type NativeGitSettlementEvidence = {
  readonly evidence: NativeGitCommittedEvidence | NativeGitNotCommittedEvidence
  readonly observation: NativeGitOutcomeObservation
}

export class NativeGitRecoveryJournal {
  readonly refs: NativeGitRecoveryRefs
  readonly target: NativeGitPublicationTarget
  readonly #cacheDir: string
  readonly #gitBinary: string
  readonly #blockedBy: readonly string[]

  constructor(input: {
    readonly cacheDir: string
    readonly gitBinary: string
    readonly refs: NativeGitRecoveryRefs
    readonly target: NativeGitPublicationTarget
    /**
     * Refs that must be absent for a new attempt to be recorded, verified in
     * the record's ref transaction (the #32 group block of this ref).
     */
    readonly blockedBy?: readonly string[]
  }) {
    this.refs = input.refs
    this.target = input.target
    this.#blockedBy = input.blockedBy ?? []
    this.#cacheDir = input.cacheDir
    this.#gitBinary = input.gitBinary
  }

  /** The pending attempt, verified against its record commit, with any recorded outcome. */
  async readPending(): Promise<NativeGitPendingPublication | null> {
    const id = await this.#resolve(this.refs.pending)
    if (id === null) {
      return null
    }
    const attempt = await this.#readAttempt(id)
    return {
      ...attempt,
      historyViolation: await this.readViolation(attempt.attemptId),
      outcome: await this.readOutcome(attempt.attemptId),
    }
  }

  /** The history violation recorded for `attemptId`, or `null`. */
  async readViolation(attemptId: string): Promise<NativeGitRecordedHistoryViolation | null> {
    if (!ATTEMPT_ID.safeParse(attemptId).success) {
      return null
    }
    const id = await this.#resolve(`${this.refs.violations}${attemptId}`)
    if (id === null) {
      return null
    }
    const record = this.#parse(ViolationRecord, await this.#blob(id, VIOLATION_FILE), id)
    this.#assertTarget(record, id)
    if (record.attemptId !== attemptId || (await this.#parents(id)).length !== 0) {
      throw corrupt(id, `it is not a history violation of attempt ${attemptId}`)
    }
    return violationOf(record)
  }

  /**
   * Durably records a history violation observed for the pending `attempt`
   * (create-only, conditioned on the attempt still being pending). The first
   * recorded violation is kept and returned; `null` when the attempt is no
   * longer pending and none was recorded.
   */
  async recordViolation(
    attempt: NativeGitPendingPublication,
    found: {
      readonly kind: "deleted" | "rewritten"
      readonly observed: string | null
      readonly detail: string
      /** When an external receipt (#62) first recorded it; default: now. */
      readonly detectedAt?: string
    },
  ): Promise<NativeGitRecordedHistoryViolation | null> {
    const existing = await this.readViolation(attempt.attemptId)
    if (existing !== null) {
      return existing
    }
    const id = await this.#writeRecord(
      VIOLATION_FILE,
      {
        ...this.target,
        attemptId: attempt.attemptId,
        detail: found.detail,
        detectedAt: found.detectedAt ?? new Date().toISOString(),
        kind: found.kind,
        observed: found.observed,
        record: attempt.recordId,
        type: "gitdb.remotePublicationHistoryViolation",
        version: 1,
      } satisfies z.infer<typeof ViolationRecord>,
      [],
      `gitdb remote publication history violation ${attempt.attemptId}`,
    )
    const created = await this.#git([...DURABLE_REF_CONFIG, "update-ref", "--stdin"], {
      input: [
        `create ${this.refs.violations}${attempt.attemptId} ${id}`,
        `verify ${this.refs.pending} ${attempt.recordId}`,
        "",
      ].join("\n"),
    })
    const recorded = await this.readViolation(attempt.attemptId)
    if (
      created.exitCode !== 0 &&
      recorded === null &&
      (await this.#resolve(this.refs.pending)) === attempt.recordId
    ) {
      throw new GitDbStorageError(
        `native Git could not record the history violation of publication attempt ${attempt.attemptId}; it stays pending: ${created.stderr.trim()}`,
      )
    }
    return recorded
  }

  /** The terminal outcome recorded for `attemptId`, or `null`. */
  async readOutcome(attemptId: string): Promise<NativeGitPublicationOutcome | null> {
    if (!ATTEMPT_ID.safeParse(attemptId).success) {
      return null
    }
    const id = await this.#resolve(`${this.refs.settled}${attemptId}`)
    return id === null ? null : await this.#readOutcomeRecord(id, attemptId)
  }

  /**
   * Pre-checks whether a new attempt can be recorded locally without writing
   * anything: fails with `GitDbPublicationPendingError` or `GitDbStorageError`
   * if an attempt is already pending, a cross-database group blocks this ref,
   * or `replacesConfirmed` no longer matches `confirmed`. Used before calling
   * an opt-in external persistence hook so a locally blocked publication never
   * writes an external record.
   */
  async assertCanRecord(input: {
    readonly attemptId: string
    readonly replacesConfirmed?: string
  }): Promise<void> {
    const existing = await this.readPending()
    if (existing !== null) {
      throw pendingError(existing, "no new publication was recorded or pushed")
    }
    for (const ref of this.#blockedBy) {
      if ((await this.#resolve(ref)) !== null) {
        throw new GitDbStorageError(
          `native Git did not record publication attempt ${input.attemptId}: ${this.target.ref} is blocked by an unresolved cross-database group (${ref}); resolve it with resolveGroupPublication() first; nothing was pushed`,
        )
      }
    }
    if (input.replacesConfirmed !== undefined) {
      const confirmed = await this.#resolve(this.refs.confirmed)
      if (confirmed !== input.replacesConfirmed) {
        throw new GitDbStorageError(
          `native Git could not record publication attempt ${input.attemptId} in ${this.refs.pending}: confirmed revision ${confirmed ?? "(absent)"} does not match ${input.replacesConfirmed}; nothing was pushed`,
        )
      }
    }
  }

  /**
   * Durably records the attempt before anything is pushed: the record commit
   * pins the candidate and expected base (or the prior confirmation for a
   * create-only recreation), and the pending ref is created only
   * if this authority has no pending attempt (create-only). Throws
   * `GitDbPublicationPendingError` naming the attempt that is pending instead.
   */
  async record(input: {
    readonly attemptId: string
    readonly candidate: string
    readonly expected: string | null
    readonly operation: "initialize" | "write"
    readonly pinnedEndpoint?: NativeGitPinnedEndpointBinding
    readonly recordedAt?: string
    readonly replacesConfirmed?: string
  }): Promise<NativeGitPendingPublication> {
    const recordedAt = input.recordedAt ?? new Date().toISOString()
    const previous = input.expected ?? input.replacesConfirmed
    const recordId = await this.#writeRecord(
      ATTEMPT_FILE,
      {
        ...this.target,
        attemptId: input.attemptId,
        candidate: input.candidate,
        expected: input.expected,
        kind: "gitdb.remotePublicationAttempt",
        operation: input.operation,
        ...(input.pinnedEndpoint === undefined ? {} : { pinnedEndpoint: input.pinnedEndpoint }),
        recordedAt,
        ...(input.replacesConfirmed === undefined
          ? {}
          : { replacesConfirmed: input.replacesConfirmed }),
        version: 1,
      } satisfies z.infer<typeof AttemptRecord>,
      previous === undefined ? [input.candidate] : [input.candidate, previous],
      `gitdb remote publication attempt ${input.attemptId}`,
    )
    // Create-only, and only while no unresolved group blocks this ref (#32),
    // checked in the same locked ref transaction (one ref is written).
    const created = await this.#git([...DURABLE_REF_CONFIG, "update-ref", "--stdin"], {
      input: [
        `create ${this.refs.pending} ${recordId}`,
        ...this.#blockedBy.map((ref) => `verify ${ref} ${zeroOid(recordId)}`),
        ...(input.replacesConfirmed === undefined
          ? []
          : [`verify ${this.refs.confirmed} ${input.replacesConfirmed}`]),
        "",
      ].join("\n"),
    })
    if (created.exitCode !== 0) {
      const existing = await this.readPending()
      if (existing !== null) {
        throw pendingError(existing, "no new publication was recorded or pushed")
      }
      for (const ref of this.#blockedBy) {
        if ((await this.#resolve(ref)) !== null) {
          throw new GitDbStorageError(
            `native Git did not record publication attempt ${input.attemptId}: ${this.target.ref} is blocked by an unresolved cross-database group (${ref}); resolve it with resolveGroupPublication() first; nothing was pushed`,
          )
        }
      }
      throw new GitDbStorageError(
        `native Git could not record publication attempt ${input.attemptId} in ${this.refs.pending}; nothing was pushed: ${created.stderr.trim()}`,
      )
    }
    return {
      attemptId: input.attemptId,
      candidateRevision: input.candidate,
      expectedRevision: input.expected,
      historyViolation: null,
      operation: input.operation,
      outcome: null,
      ...(input.pinnedEndpoint === undefined ? {} : { pinnedEndpoint: input.pinnedEndpoint }),
      recordId,
      recordedAt,
      ...(input.replacesConfirmed === undefined
        ? {}
        : { replacesConfirmed: input.replacesConfirmed }),
      target: this.target,
    }
  }

  /**
   * Settles `attempt` with a terminal outcome (see the class comment for the
   * order). Idempotent: an outcome already recorded for the attempt is kept
   * and returned (it is never replaced), and the remaining bookkeeping is
   * finished. `isAncestor` decides whether the confirmed revision may advance
   * to a committed candidate, except that a confirmed create-only recreation
   * may replace the exact prior confirmation stored in its attempt. An
   * `excluded` outcome is recorded only if no history violation is recorded
   * for the attempt, checked in the same ref transaction; otherwise it fails
   * with `NativeGitExclusionRefusedError` and the attempt stays pending.
   */
  async settle(
    attempt: NativeGitPendingPublication,
    decided: NativeGitSettlementEvidence,
    isAncestor: (commit: string, descendant: string) => Promise<boolean>,
  ): Promise<NativeGitPublicationOutcome> {
    const outcome = attempt.outcome ?? (await this.#recordOutcome(attempt, decided))
    await this.finish(attempt, outcome, isAncestor)
    return outcome
  }

  /** Steps 2 and 3 of settlement for an attempt whose outcome is recorded. Idempotent. */
  async finish(
    attempt: NativeGitPendingPublication,
    outcome: NativeGitPublicationOutcome,
    isAncestor: (commit: string, descendant: string) => Promise<boolean>,
  ): Promise<void> {
    if (outcome.status === "committed") {
      await this.#advanceConfirmed(attempt, isAncestor)
    }
    const deleted = await this.#git([
      ...DURABLE_REF_CONFIG,
      "update-ref",
      "-d",
      this.refs.pending,
      attempt.recordId,
    ])
    if (deleted.exitCode !== 0 && (await this.#resolve(this.refs.pending)) === attempt.recordId) {
      throw new GitDbStorageError(
        `native Git recorded the outcome of publication attempt ${attempt.attemptId} but could not clear ${this.refs.pending}; it stays pending until resolved again: ${deleted.stderr.trim()}`,
      )
    }
  }

  async #recordOutcome(
    attempt: NativeGitPendingPublication,
    decided: NativeGitSettlementEvidence,
  ): Promise<NativeGitPublicationOutcome> {
    const committed = COMMITTED.has(decided.evidence)
    const settledAt = new Date().toISOString()
    const ref = `${this.refs.settled}${attempt.attemptId}`
    const violationRef = `${this.refs.violations}${attempt.attemptId}`
    const violation = await this.readViolation(attempt.attemptId)
    const exclusion = decided.evidence === "excluded"
    if (exclusion && violation !== null) {
      throw new NativeGitExclusionRefusedError(violation)
    }
    const observation = decided.observation
    const parents = committed ? [attempt.candidateRevision] : []
    const record = {
      ...this.target,
      attemptId: attempt.attemptId,
      candidate: attempt.candidateRevision,
      evidence: decided.evidence,
      expected: attempt.expectedRevision,
      kind: "gitdb.remotePublicationOutcome",
      observation,
      observed: observation.status === "observed" ? observation.revision : null,
      record: attempt.recordId,
      settledAt,
      status: committed ? "committed" : "notCommitted",
      version: 2,
      violation:
        violation === null
          ? null
          : {
              detail: violation.detail,
              detectedAt: violation.detectedAt,
              kind: violation.kind,
              observed: violation.observedRevision,
            },
    } satisfies z.infer<typeof OutcomeRecord>
    const id = await this.#writeRecord(
      OUTCOME_FILE,
      record,
      parents,
      `gitdb remote publication outcome ${attempt.attemptId}`,
    )
    // An exclusion is conditioned, in the same locked ref transaction, on no
    // history violation having been recorded for the attempt meanwhile.
    const created = exclusion
      ? await this.#git([...DURABLE_REF_CONFIG, "update-ref", "--stdin"], {
          input: `create ${ref} ${id}\nverify ${violationRef} ${zeroOid(id)}\n`,
        })
      : await this.#git([...DURABLE_REF_CONFIG, "update-ref", ref, id, zeroOid(id)])
    if (created.exitCode !== 0) {
      // Another process settled the same attempt first; that outcome stands.
      const existing = await this.readOutcome(attempt.attemptId)
      if (existing === null && exclusion) {
        const recorded = await this.readViolation(attempt.attemptId)
        if (recorded !== null) {
          throw new NativeGitExclusionRefusedError(recorded)
        }
      }
      if (existing === null) {
        throw new GitDbStorageError(
          `native Git could not record the outcome of publication attempt ${attempt.attemptId} in ${ref}; it stays pending: ${created.stderr.trim()}`,
        )
      }
      if (existing.status !== (committed ? "committed" : "notCommitted")) {
        throw new NativeGitRecoveryRecordError(
          `native Git publication attempt ${attempt.attemptId} is already settled as ${existing.status} (${existing.evidence}), but new evidence says ${decided.evidence}; the recorded outcome is kept and the remote history needs inspection`,
        )
      }
      return existing
    }
    // The record this process just wrote and recorded: decoded and checked
    // from the exact content and parents it was written with (#41), not read
    // back from the object store.
    return await this.#outcomeOf(id, attempt.attemptId, JSON.stringify(record), async () => parents)
  }

  /**
   * Advances the confirmed revision to the committed candidate by
   * compare-and-swap, verifying under the same ref transaction that the
   * attempt is still the pending one (a single ref write). A confirmed
   * revision that already contains the candidate, or that the candidate does
   * not descend from (a rewrite), is left as it is, except for the exact
   * confirmed revision superseded by an explicit create-only recreation.
   */
  async #advanceConfirmed(
    attempt: NativeGitPendingPublication,
    isAncestor: (commit: string, descendant: string) => Promise<boolean>,
  ): Promise<void> {
    const candidate = attempt.candidateRevision
    for (let round = 0; round < ADVANCE_ATTEMPTS; round += 1) {
      const current = await this.#resolve(this.refs.confirmed)
      if (current === candidate) return
      if (current !== null && current !== attempt.replacesConfirmed) {
        // Advance only when the candidate strictly descends from the
        // confirmed revision. Commit history is acyclic, so a revision that
        // is a proper ancestor of the candidate never contains it: one
        // ancestry check decides both cases that leave it as it is (#41).
        if (!(await isAncestor(current, candidate))) return
      }
      const result = await this.#git([...DURABLE_REF_CONFIG, "update-ref", "--stdin"], {
        input: [
          `update ${this.refs.confirmed} ${candidate} ${current ?? zeroOid(candidate)}`,
          `verify ${this.refs.pending} ${attempt.recordId}`,
          "",
        ].join("\n"),
      })
      if (result.exitCode === 0) return
      // Another settlement of this attempt finished first (it advances before it clears).
      if ((await this.#resolve(this.refs.pending)) !== attempt.recordId) return
      await new Promise((resolve) => setTimeout(resolve, 5 + round * 5))
    }
    throw new GitDbStorageError(
      `native Git could not advance ${this.refs.confirmed} to committed candidate ${candidate}; publication attempt ${attempt.attemptId} stays pending until resolved again`,
    )
  }

  async #readAttempt(
    id: string,
  ): Promise<Omit<NativeGitPendingPublication, "historyViolation" | "outcome">> {
    const record = this.#parse(AttemptRecord, await this.#blob(id, ATTEMPT_FILE), id)
    this.#assertTarget(record, id)
    if (
      record.replacesConfirmed !== undefined &&
      (record.expected !== null || record.operation !== "initialize")
    ) {
      throw corrupt(id, "only a create-only initialization can replace the previous confirmation")
    }
    const parents = await this.#parents(id)
    const previous = record.expected ?? record.replacesConfirmed
    const expected = previous === undefined ? [record.candidate] : [record.candidate, previous]
    if (parents.join(" ") !== expected.join(" ")) {
      throw corrupt(id, "its parents do not pin the recorded candidate and previous revision")
    }
    return {
      attemptId: record.attemptId,
      candidateRevision: record.candidate,
      expectedRevision: record.expected,
      operation: record.operation,
      ...(record.pinnedEndpoint === undefined
        ? {}
        : {
            pinnedEndpoint: {
              ...(record.pinnedEndpoint.local === undefined
                ? {}
                : { local: record.pinnedEndpoint.local }),
              repository: record.pinnedEndpoint.repository,
            },
          }),
      recordId: id,
      recordedAt: record.recordedAt,
      ...(record.replacesConfirmed === undefined
        ? {}
        : { replacesConfirmed: record.replacesConfirmed }),
      target: this.target,
    }
  }

  async #readOutcomeRecord(id: string, attemptId: string): Promise<NativeGitPublicationOutcome> {
    const payload = await this.#blob(id, OUTCOME_FILE)
    return await this.#outcomeOf(id, attemptId, payload, async () => await this.#parents(id))
  }

  /** Decodes and checks outcome record `id`; `parents` is consulted last, as in a read. */
  async #outcomeOf(
    id: string,
    attemptId: string,
    payload: string,
    parents: () => Promise<readonly string[]>,
  ): Promise<NativeGitPublicationOutcome> {
    const record = this.#parse(OutcomeRecord, payload, id)
    this.#assertTarget(record, id)
    const committed = COMMITTED.has(record.evidence)
    if (
      record.attemptId !== attemptId ||
      committed !== (record.status === "committed") ||
      (await parents()).join(" ") !== (committed ? record.candidate : "")
    ) {
      throw corrupt(id, `it is not a consistent outcome of attempt ${attemptId}`)
    }
    // Version 1 records hold only `observed`; a refusal recorded `null` there
    // without having observed the ref.
    const observation: NativeGitOutcomeObservation =
      record.observation ??
      (record.observed === null && !committed && record.evidence !== "excluded"
        ? { status: "unobserved" }
        : { revision: record.observed, status: "observed" })
    const base = {
      attemptId,
      candidateRevision: record.candidate,
      expectedRevision: record.expected,
      historyViolation:
        record.violation === undefined || record.violation === null
          ? null
          : violationOf(record.violation),
      observation,
      ...(observation.status === "observed" ? { observedRevision: observation.revision } : {}),
      settledAt: record.settledAt,
      target: this.target,
    }
    return record.status === "committed"
      ? { ...base, evidence: record.evidence as NativeGitCommittedEvidence, status: "committed" }
      : {
          ...base,
          evidence: record.evidence as NativeGitNotCommittedEvidence,
          status: "notCommitted",
        }
  }

  #assertTarget(record: NativeGitPublicationTarget, id: string): void {
    const target = this.target
    if (
      record.branch !== target.branch ||
      record.prefix !== target.prefix ||
      record.ref !== target.ref ||
      record.remoteKey !== target.remoteKey
    ) {
      throw corrupt(
        id,
        `it belongs to remote ${record.remoteKey} ref ${record.ref} prefix ${record.prefix}`,
      )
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
        `native Git recovery ref ${ref} cannot be read; it was left unchanged: ${error instanceof Error ? error.message : String(error)}`,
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

/** The typed refusal of a write, initialization or refresh while `attempt` is pending. */
export function pendingError(
  attempt: NativeGitPendingPublication,
  detail: string,
): GitDbPublicationPendingError {
  return new GitDbPublicationPendingError(
    `native Git publication attempt ${attempt.attemptId} of candidate ${attempt.candidateRevision} to ${attempt.target.ref} (prefix ${attempt.target.prefix}) on ${attempt.expectedRevision ?? "(absent)"} has no terminal outcome${attempt.outcome === null ? "" : " recorded locally yet (its bookkeeping was interrupted)"}; resolve it with resolvePendingPublication() first; ${detail}`,
    attempt.target.ref,
    attempt.expectedRevision,
    attempt.candidateRevision,
    attempt.attemptId,
  )
}

/** The violation detected first; the earlier argument on a tie or an unreadable time. */
export function earliestViolation(
  ...violations: readonly (NativeGitRecordedHistoryViolation | null)[]
): NativeGitRecordedHistoryViolation | null {
  let earliest: NativeGitRecordedHistoryViolation | null = null
  for (const violation of violations) {
    if (
      violation !== null &&
      (earliest === null || Date.parse(violation.detectedAt) < Date.parse(earliest.detectedAt))
    ) {
      earliest = violation
    }
  }
  return earliest
}

function violationOf(record: z.infer<typeof Violation>): NativeGitRecordedHistoryViolation {
  return {
    detail: record.detail,
    detectedAt: record.detectedAt,
    kind: record.kind,
    observedRevision: record.observed,
  }
}

function zeroOid(like: string): string {
  return "0".repeat(like.length)
}

function corrupt(id: string, reason: string): NativeGitRecoveryRecordError {
  return new NativeGitRecoveryRecordError(
    `native Git recovery record ${id} is not valid for this database: ${reason}; it was left unchanged`,
  )
}

const CANONICAL_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

/**
 * Verifies raw Git commit object bytes against the canonical Git object hash
 * (`sha1` for 40-hex OIDs, `sha256` for 64-hex OIDs), exact parent list
 * (`expectedRevision`), and exact `GitDB-Attempt: <attemptId>` trailer.
 * Throws `NativeGitRecoveryRecordError` on any mismatch or malformed payload.
 */
export function verifyCandidateCommitPayload(
  rawBytes: Buffer,
  expected: {
    readonly attemptId: string
    readonly candidateRevision: string
    readonly expectedRevision: string | null
  },
): void {
  const hashAlgo = expected.candidateRevision.length === 40 ? "sha1" : "sha256"
  const computed = createHash(hashAlgo)
    .update(`commit ${rawBytes.length}\0`, "utf8")
    .update(rawBytes)
    .digest("hex")
  if (computed !== expected.candidateRevision) {
    throw new NativeGitRecoveryRecordError(
      `native Git external pending-publication record ${expected.attemptId} candidateCommit bytes hash to ${computed}, not candidateRevision ${expected.candidateRevision}`,
    )
  }
  const separator = rawBytes.indexOf("\n\n")
  if (separator < 0) {
    throw new NativeGitRecoveryRecordError(
      `native Git external pending-publication record ${expected.attemptId} carries a malformed candidateCommit object`,
    )
  }
  const header = rawBytes.subarray(0, separator).toString("utf8")
  const message = rawBytes.subarray(separator + 2).toString("utf8")
  const oidLen = expected.candidateRevision.length
  const oidPattern = new RegExp(`^[0-9a-f]{${oidLen}}$`)
  const headerLines = header.split("\n")
  if (
    headerLines[0] === undefined ||
    !headerLines[0].startsWith("tree ") ||
    !oidPattern.test(headerLines[0].slice("tree ".length))
  ) {
    throw new NativeGitRecoveryRecordError(
      `native Git external pending-publication record ${expected.attemptId} candidateCommit is missing a valid tree header`,
    )
  }
  const parents: string[] = []
  let hasAuthor = false
  let hasCommitter = false
  for (const line of headerLines.slice(1)) {
    if (line.startsWith("parent ")) {
      const parent = line.slice("parent ".length)
      if (!oidPattern.test(parent)) {
        throw new NativeGitRecoveryRecordError(
          `native Git external pending-publication record ${expected.attemptId} candidateCommit has a malformed parent header`,
        )
      }
      parents.push(parent)
    } else if (line.startsWith("author ")) {
      hasAuthor = true
    } else if (line.startsWith("committer ")) {
      hasCommitter = true
    }
  }
  if (!hasAuthor || !hasCommitter) {
    throw new NativeGitRecoveryRecordError(
      `native Git external pending-publication record ${expected.attemptId} candidateCommit is missing author or committer headers`,
    )
  }
  const expectedParents = expected.expectedRevision === null ? [] : [expected.expectedRevision]
  if (
    parents.length !== expectedParents.length ||
    parents.some((parent, index) => parent !== expectedParents[index])
  ) {
    throw new NativeGitRecoveryRecordError(
      `native Git external pending-publication record ${expected.attemptId} claims expectedRevision ${expected.expectedRevision ?? "(absent)"}, but candidateCommit ${expected.candidateRevision} has parents [${parents.join(", ")}]`,
    )
  }
  const paragraphs = message
    .trimEnd()
    .split(/\n\n+/)
    .filter((paragraph) => paragraph.length > 0)
  const trailers = (paragraphs.at(-1) ?? "").split("\n")
  const attemptTrailers = trailers.filter((line) => line.startsWith("GitDB-Attempt:"))
  if (
    attemptTrailers.length !== 1 ||
    attemptTrailers[0] !== `GitDB-Attempt: ${expected.attemptId}`
  ) {
    throw new NativeGitRecoveryRecordError(
      `native Git external pending-publication record ${expected.attemptId} does not match the GitDB-Attempt trailer of candidateCommit ${expected.candidateRevision}`,
    )
  }
}

/**
 * Validates an externally supplied publication attempt record (#62), verifies
 * its canonical `candidateCommit` bytes against `candidateRevision`,
 * `expectedRevision`, and `attemptId`, and binds it to the store's verified
 * repository identity (including physical local repository identity when
 * present), full ref, and prefix. Throws `NativeGitRecoveryRecordError` on any
 * malformed, tampered, or mismatched record.
 */
export function parseExternalPendingPublication(
  value: unknown,
  expected: {
    readonly local?: NativeGitLocalRepositoryIdentity
    readonly prefix: string
    readonly ref: string
    readonly repository: string
  },
): {
  readonly candidateCommitBytes: Buffer
  readonly record: NativeGitExternalPendingPublication
} {
  const parsed = ExternalAttemptRecord.safeParse(value)
  if (!parsed.success) {
    throw new NativeGitRecoveryRecordError(
      "native Git external pending-publication record is malformed or has an unsupported version",
    )
  }
  const record = parsed.data
  if (
    record.expectedRevision !== null &&
    (record.expectedRevision === record.candidateRevision ||
      record.expectedRevision.length !== record.candidateRevision.length)
  ) {
    throw new NativeGitRecoveryRecordError(
      `native Git external pending-publication record ${record.attemptId} has inconsistent expectedRevision and candidateRevision`,
    )
  }
  if (
    record.repository !== expected.repository ||
    record.ref !== expected.ref ||
    record.prefix !== expected.prefix
  ) {
    throw new NativeGitRecoveryRecordError(
      `native Git external pending-publication record ${record.attemptId} belongs to repository ${record.repository} ref ${record.ref} prefix ${record.prefix}, not repository ${expected.repository} ref ${expected.ref} prefix ${expected.prefix}`,
    )
  }
  if (expected.local !== undefined) {
    if (
      record.localRepository === undefined ||
      record.localRepository.path !== expected.local.path ||
      record.localRepository.device !== expected.local.device ||
      record.localRepository.inode !== expected.local.inode
    ) {
      throw new NativeGitRecoveryRecordError(
        `native Git external pending-publication record ${record.attemptId} does not match the physical local repository of this store`,
      )
    }
  }
  if (
    record.historyViolation !== null &&
    record.historyViolation.observedRevision !== null &&
    record.historyViolation.observedRevision.length !== record.candidateRevision.length
  ) {
    throw new NativeGitRecoveryRecordError(
      `native Git external pending-publication record ${record.attemptId} has an invalid historyViolation observedRevision length`,
    )
  }
  if (record.candidateCommit.length % 4 !== 0 || !CANONICAL_BASE64.test(record.candidateCommit)) {
    throw new NativeGitRecoveryRecordError(
      `native Git external pending-publication record ${record.attemptId} has invalid base64 candidateCommit bytes`,
    )
  }
  const candidateCommitBytes = Buffer.from(record.candidateCommit, "base64")
  if (candidateCommitBytes.toString("base64") !== record.candidateCommit) {
    throw new NativeGitRecoveryRecordError(
      `native Git external pending-publication record ${record.attemptId} has non-canonical base64 candidateCommit bytes`,
    )
  }
  verifyCandidateCommitPayload(candidateCommitBytes, record)
  const { localRepository, ...rest } = record
  const frozen: NativeGitExternalPendingPublication = Object.freeze({
    ...rest,
    ...(localRepository === undefined
      ? {}
      : { localRepository: Object.freeze({ ...localRepository }) }),
    historyViolation:
      record.historyViolation === null ? null : Object.freeze({ ...record.historyViolation }),
  })
  return { candidateCommitBytes, record: frozen }
}

/**
 * The authority (remote key, prefix, ref and branch label) a single-ref
 * attempt record commit names, read without binding it to any authority
 * first. Used only to bind a pending attempt found under another remote
 * spelling or prefix of the same cache (#39 lifecycle readiness) to the
 * journal that then verifies it completely. Local only.
 */
export async function readAttemptTarget(
  input: { readonly cacheDir: string; readonly gitBinary: string },
  recordId: string,
): Promise<NativeGitPublicationTarget> {
  const result = await runGitAllowFailure(
    ["--git-dir", input.cacheDir, "cat-file", "blob", `${recordId}:${ATTEMPT_FILE}`],
    { gitBinary: input.gitBinary },
  )
  if (result.exitCode !== 0) {
    throw corrupt(recordId, `its ${ATTEMPT_FILE} cannot be read: ${result.stderr.trim()}`)
  }
  let value: unknown
  try {
    value = JSON.parse(result.stdout.toString("utf8"))
  } catch {
    throw corrupt(recordId, "its record is not JSON")
  }
  const parsed = AttemptRecord.safeParse(value)
  if (!parsed.success) throw corrupt(recordId, "its record has an unexpected shape")
  const { branch, prefix, ref, remoteKey } = parsed.data
  return { branch, prefix, ref, remoteKey }
}
