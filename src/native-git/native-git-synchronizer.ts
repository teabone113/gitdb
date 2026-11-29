import { ConfigError, GitDbStorageError } from "../errors.js"
import { redactCredentials } from "./native-git-config.js"
import {
  NativeGitPublicationRejectedError,
  NativeGitRefConflictError,
} from "./native-git-publication.js"
import type {
  NativeGitPublicationAttempt,
  NativeGitSyncConflict,
  NativeGitSyncState,
} from "./native-git-sync-state.js"

/**
 * When a local-first database publishes its local commits upstream.
 *
 * - `manual` (default): only explicit `flush()` and `sync()` calls run network
 *   operations. Nothing runs in the background.
 * - `automatic`: a background loop in this process publishes pending local
 *   commits after each local commit and, once the database is opened, any
 *   pending work left by an earlier process. It never polls or adopts remote
 *   changes; call `sync()` for that. Transient failures are retried with
 *   bounded exponential backoff; a rejected or diverged publication pauses the loop until
 *   an explicit `flush()` or `sync()` confirms publication again.
 */
export type NativeGitSynchronizationPolicy =
  | { readonly mode: "manual" }
  | {
      readonly mode: "automatic"
      /** Wait after a local commit before publishing, so bursts share one push. Defaults to 100 ms. */
      readonly delayMs?: number
      readonly retry?: {
        /** First retry delay after a failed cycle. Defaults to 1 s; must be positive. */
        readonly initialDelayMs?: number
        /** Upper bound of the doubling retry delay. Defaults to 60 s. */
        readonly maxDelayMs?: number
      }
      /** Observes every background cycle. Exceptions it throws are ignored. */
      readonly onCycle?: (event: NativeGitSyncCycleEvent) => void
    }

/**
 * The outcome of one publication cycle: record (or resume) the durable
 * publication attempt, push exactly its candidate with a lease on its expected
 * upstream (create-only when that is absent), and settle it.
 *
 * An attempt whose earlier push may have landed (it was resumed, or a conflict
 * is recorded) is reconciled before it is pushed again: the remote ref is
 * fetched into a private staging ref and compared with the recorded candidate
 * and expected upstream. A push whose lease is rejected is reconciled the same
 * way, because a stale lease does not prove that an earlier push of the
 * candidate never landed.
 */
export type NativeGitPublication =
  /** Every local commit is already in the confirmed upstream history; no network operation ran. */
  | { readonly status: "nothingToPublish"; readonly upstream: string | null }
  /** The candidate is on the remote and the confirmed upstream advanced to it. */
  | {
      readonly status: "confirmed"
      readonly attempt: NativeGitPublicationAttempt
      /** True when the attempt was recorded earlier (for example by a previous process) and resumed. */
      readonly resumed: boolean
      /**
       * How the candidate was confirmed: the remote acknowledged this cycle's
       * push, or reconciliation found the candidate at the remote tip or in its
       * history (for example after a lost acknowledgement), without pushing it again.
       */
      readonly confirmedBy: "acknowledgement" | "remoteTip" | "remoteAncestry"
      /**
       * The remote tip known when the candidate was confirmed. It differs from
       * the candidate only for `remoteAncestry`: the remote has advanced past
       * it, and `sync()` then adopts that advance if nothing else is pending.
       */
      readonly remote: string
    }
  /**
   * The push reported no definite outcome (for example the remote was
   * unreachable or the transport failed), or the remote could not be read to
   * reconcile an earlier one or a stale-lease rejection (a rejection alone
   * does not show whether the candidate landed). The candidate may or may not
   * be on the remote.
   * The attempt is retained; the next cycle reconciles it before it pushes the
   * same candidate on the same lease, which cannot overwrite anything.
   */
  | {
      readonly status: "indeterminate"
      readonly attempt: NativeGitPublicationAttempt
      readonly error: Error
    }
  /**
   * The remote refused the update: its ref is no longer at the expected
   * upstream (`remoteMoved`), or it declined it (`refused`, for example a
   * hook). Nothing was overwritten. The attempt and every local commit are
   * retained for explicit resolution; it is not retried in the background.
   * `divergence` classifies a moved remote observed by reconciliation, and is
   * `null` when the remote refused the update or was back at the expected
   * state when read afterwards. A stale lease whose remote cannot be read
   * afterwards is `indeterminate`, not `rejected`.
   */
  | {
      readonly status: "rejected"
      readonly attempt: NativeGitPublicationAttempt
      readonly reason: "remoteMoved" | "refused"
      readonly divergence: NativeGitSyncConflict | null
      readonly error: Error
    }
  /**
   * Reconciliation found the unresolved attempt's candidate in the remote
   * history (its acknowledgement was lost) and settled it, but the remote has
   * since advanced past the candidate while newer local commits are pending.
   * The confirmed upstream is the candidate; the newer local commits are kept
   * and nothing was pushed. `divergence` reports both tips (`remoteAdvanced`).
   */
  | {
      readonly status: "diverged"
      /** No attempt is left unresolved: `settled` was confirmed. */
      readonly attempt: null
      readonly settled: NativeGitPublicationAttempt
      readonly divergence: NativeGitSyncConflict
      readonly error: Error
    }
  /**
   * The remote acknowledged the candidate, but the local confirmation could
   * not be recorded. The attempt is retained as evidence; the next cycle
   * pushes it again, finds the remote already at the candidate and confirms.
   */
  | {
      readonly status: "unrecorded"
      readonly attempt: NativeGitPublicationAttempt
      readonly error: Error
    }
  /** A local operation failed; nothing was pushed by this cycle unless `attempt` says otherwise. */
  | {
      readonly status: "failed"
      readonly attempt: NativeGitPublicationAttempt | null
      readonly error: Error
    }

export type NativeGitPublicationFailure = Extract<
  NativeGitPublication,
  { readonly status: "indeterminate" | "rejected" | "diverged" | "unrecorded" | "failed" }
>

/**
 * The result of `flush()`. `target` is the local committed tip read when
 * `flush()` was called. `confirmed` means that exact revision is in the
 * confirmed upstream history; it says nothing about local commits made later.
 */
export type NativeGitFlushResult =
  | {
      readonly status: "confirmed"
      readonly target: string | null
      readonly upstream: string | null
    }
  | {
      readonly status: NativeGitPublicationFailure["status"]
      readonly target: string | null
      readonly upstream: string | null
      readonly publication: NativeGitPublicationFailure
    }

/** The result of `sync()`. */
export type NativeGitSyncResult =
  /** Pending local work up to the tip read at invocation was published and confirmed. */
  | {
      readonly status: "published"
      readonly local: string | null
      readonly upstream: string | null
    }
  /** Nothing was pending and the remote ref is at the confirmed upstream revision. */
  | {
      readonly status: "upToDate"
      readonly local: string | null
      readonly upstream: string | null
    }
  /**
   * Nothing was pending and the remote had advanced append-only; the local
   * committed ref and the confirmed upstream now point at `to`. The store that
   * adopted it refuses further reads and writes: open a new store and database.
   */
  | {
      readonly status: "adopted"
      readonly from: string | null
      readonly to: string
      /** The confirmed upstream after adoption; still the previous one if recording it failed. */
      readonly upstream: string | null
      readonly reopenRequired: true
    }
  /**
   * The local and remote histories diverged and need explicit resolution:
   * the remote is not an append-only advance of the confirmed upstream, a
   * local commit landed while the remote advance was being adopted, or
   * pending local commits could not be published because the remote moved
   * (`publication` is then the failed cycle, see `NativeGitSyncConflict` for
   * the reasons). Nothing was adopted, overwritten, merged or discarded.
   */
  | {
      readonly status: "conflict"
      readonly reason: NativeGitSyncConflict["reason"]
      readonly local: string | null
      readonly upstream: string | null
      readonly remote: string | null
      readonly publication?: Extract<
        NativeGitPublicationFailure,
        { readonly status: "rejected" | "diverged" }
      >
    }
  /** A local commit landed after publication finished; it stays pending and the remote was not read. */
  | {
      readonly status: "localAdvanced"
      readonly local: string | null
      readonly upstream: string | null
    }
  /**
   * The remote is an append-only advance, but its revision is not a usable
   * GitDB revision (for example a missing or malformed manifest, or journal
   * data an ordinary reopen could not replay). Nothing was adopted: the local
   * committed ref, the confirmed upstream and this store are unchanged.
   * `error` is a `NativeGitRemoteStateInvalidError`.
   */
  | {
      readonly status: "invalidRemote"
      readonly local: string | null
      readonly upstream: string | null
      readonly remote: string
      readonly error: Error
    }
  /** The remote could not be read. Nothing changed. */
  | { readonly status: "fetchFailed"; readonly error: Error }
  /** Publishing the pending work did not confirm; see `publication`. */
  | {
      readonly status: NativeGitPublicationFailure["status"]
      readonly publication: NativeGitPublicationFailure
    }

export type NativeGitSyncCycleEvent = {
  readonly publication: NativeGitPublication
  /** Failed background cycles since the last success. */
  readonly consecutiveFailures: number
  /** The background loop is paused after a rejected publication. */
  readonly blocked: boolean
  /** Delay before the next background cycle; `null` when none is scheduled. */
  readonly nextDelayMs: number | null
}

/** How `adopt` installed a fetched remote revision. */
export type NativeGitAdoption =
  | { readonly status: "adopted"; readonly upstreamRecorded: boolean }
  /** The local committed ref no longer holds the inspected revision. */
  | { readonly status: "localMoved" }
  /** The confirmed upstream or the attempt ref changed since inspection. */
  | { readonly status: "stateMoved" }

/** What the synchronizer needs from the store. Every method except `push` and `fetchRemote` is local. */
export type NativeGitSynchronizerHost = {
  /**
   * Identifies the physical cache, remote and branch; cycles with the same key
   * never overlap in this process. Resolved per cycle (it may touch the file
   * system), never on the local commit path.
   */
  key(): Promise<string>
  readonly syncState: NativeGitSyncState
  readLocal(): Promise<string | null>
  readUpstream(): Promise<string | null>
  isAncestor(commit: string, descendant: string): Promise<boolean>
  /** Pushes `attempt.candidate` with a lease on `attempt.expectedUpstream`. */
  push(attempt: NativeGitPublicationAttempt): Promise<void>
  /** Fetches the remote ref into a private staging ref, runs `inspect` while it is held, then deletes it. */
  fetchRemote<T>(inspect: (remote: string | null) => Promise<T>): Promise<T>
  /**
   * Read-only check that the fetched `remote` (held by `fetchRemote`) is a
   * usable GitDB revision that an ordinary reopen can hydrate. Returns the
   * reason it is not, or `null`. Never writes a ref or object.
   */
  validate(remote: string, upstream: string | null): Promise<Error | null>
  /**
   * Moves the local committed ref from `local` to `remote` only while the
   * confirmed upstream is still `upstream` and no attempt is recorded, then
   * records `remote` as the confirmed upstream.
   */
  adopt(input: {
    readonly local: string | null
    readonly remote: string
    readonly upstream: string | null
  }): Promise<NativeGitAdoption>
  /** Called once the local committed ref was moved by an adoption. */
  adopted(from: string | null, to: string): void
}

/** What reconciliation found on the privately fetched remote ref. */
type Reconciliation =
  /** The candidate is the remote tip or in its history. */
  | { readonly kind: "landed"; readonly remote: string }
  /** The remote is still at the expected upstream (or absent for a new ref): the candidate did not land. */
  | { readonly kind: "notApplied" }
  | {
      readonly kind: "conflict"
      readonly reason: NativeGitSyncConflict["reason"]
      readonly remote: string | null
    }

const DEFAULT_DELAY_MS = 100
const DEFAULT_INITIAL_RETRY_MS = 1_000
const DEFAULT_MAX_RETRY_MS = 60_000
/**
 * Publication cycles a flush may run: an unresolved older attempt, then the
 * attempt covering the target, plus slack for a cycle that found its work
 * already published by a concurrent one.
 */
const MAX_FLUSH_CYCLES = 4

/** Publication cycles in flight per cache, remote and branch in this process. */
const cycles = new Map<string, Promise<unknown>>()

async function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = cycles.get(key) ?? Promise.resolve()
  const run = previous.then(work)
  const tail = run.catch(() => undefined)
  cycles.set(key, tail)
  try {
    return await run
  } finally {
    if (cycles.get(key) === tail) {
      cycles.delete(key)
    }
  }
}

type ResolvedPolicy =
  | { readonly mode: "manual" }
  | {
      readonly mode: "automatic"
      readonly delayMs: number
      readonly initialDelayMs: number
      readonly maxDelayMs: number
      readonly onCycle: ((event: NativeGitSyncCycleEvent) => void) | undefined
    }

export function validateSynchronizationPolicy(
  policy: NativeGitSynchronizationPolicy,
): ResolvedPolicy {
  if (policy.mode === "manual") {
    return { mode: "manual" }
  }
  if (policy.mode !== "automatic") {
    throw new ConfigError(
      `native Git synchronization mode must be "manual" or "automatic", got ${JSON.stringify((policy as { mode: unknown }).mode)}`,
    )
  }
  const delayMs = duration("delayMs", policy.delayMs ?? DEFAULT_DELAY_MS, 0)
  const initialDelayMs = duration(
    "retry.initialDelayMs",
    policy.retry?.initialDelayMs ?? DEFAULT_INITIAL_RETRY_MS,
    1,
  )
  const maxDelayMs = duration(
    "retry.maxDelayMs",
    policy.retry?.maxDelayMs ?? Math.max(DEFAULT_MAX_RETRY_MS, initialDelayMs),
    initialDelayMs,
  )
  return { delayMs, initialDelayMs, maxDelayMs, mode: "automatic", onCycle: policy.onCycle }
}

function duration(name: string, value: number, minimum: number): number {
  if (!Number.isFinite(value) || value < minimum || value > 2_147_483_647) {
    throw new ConfigError(
      `native Git synchronization ${name} must be a finite number of milliseconds of at least ${minimum}, got ${value}`,
    )
  }
  return value
}

/**
 * Publication, flush, sync and the optional background loop for one
 * local-first database. Network operations run only inside serialized cycles,
 * never inside a local commit, and no cycle holds a lock on the local
 * committed ref while it pushes or fetches: local commits keep advancing the
 * ref during a push and are published by a later cycle.
 */
export class NativeGitSynchronizer {
  readonly #host: NativeGitSynchronizerHost
  readonly #policy: ResolvedPolicy
  #timer: ReturnType<typeof setTimeout> | undefined
  #running: Promise<void> | undefined
  #started = false
  #stopped = false
  #dirty = false
  #blocked = false
  #failures = 0

  constructor(host: NativeGitSynchronizerHost, policy: ResolvedPolicy) {
    this.#host = host
    this.#policy = policy
  }

  get mode(): "manual" | "automatic" {
    return this.#policy.mode
  }

  /** The database was opened: start the background loop so pending work from earlier processes resumes. */
  resume(): void {
    if (this.#policy.mode !== "automatic" || this.#started || this.#stopped) {
      return
    }
    this.#started = true
    this.#schedule(this.#policyDelay())
  }

  /**
   * A local commit was acknowledged. Runs on the commit path, so it only
   * marks work and arms a timer; it never waits for anything.
   */
  committed(): void {
    if (this.#policy.mode !== "automatic" || this.#stopped) {
      return
    }
    this.#started = true
    this.#dirty = true
    if (this.#timer === undefined && this.#running === undefined && !this.#blocked) {
      this.#schedule(this.#policyDelay())
    }
  }

  /**
   * Stops the background loop: no further cycle is scheduled, and the cycle
   * in flight (if any) finishes first. Pending work and any unresolved attempt
   * stay recorded for a later `flush()`, `sync()` or reopen.
   */
  async stop(): Promise<void> {
    this.halt()
    await this.#running
  }

  /** Stops scheduling without waiting (safe from inside a cycle). */
  halt(): void {
    this.#stopped = true
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer)
      this.#timer = undefined
    }
  }

  async flush(): Promise<NativeGitFlushResult> {
    return (await this.#flush()).result
  }

  async sync(): Promise<NativeGitSyncResult> {
    const { published, remoteAhead, result } = await this.#flush()
    if (result.status !== "confirmed") {
      const { publication } = result
      if (
        (publication.status === "rejected" || publication.status === "diverged") &&
        publication.divergence !== null
      ) {
        return { ...publication.divergence, publication, status: "conflict" }
      }
      return { publication, status: result.status }
    }
    // A candidate confirmed by remote ancestry leaves the remote ahead of it;
    // when nothing else is pending, that advance is adopted as usual.
    if (published && !remoteAhead) {
      return { local: await this.#host.readLocal(), status: "published", upstream: result.upstream }
    }
    try {
      return await this.#serialized(async () => await this.#adoptRemote())
    } catch (error: unknown) {
      return { publication: failed(null, error), status: "failed" }
    }
  }

  async #serialized<T>(work: () => Promise<T>): Promise<T> {
    return await serialized(await this.#host.key(), work)
  }

  /** The confirmed upstream, and whether it contains `target` (a `null` target always is). */
  async #covers(
    target: string | null,
  ): Promise<{ readonly covered: boolean; readonly upstream: string | null }> {
    const upstream = await this.#host.readUpstream()
    const covered =
      target === null || (upstream !== null && (await this.#host.isAncestor(target, upstream)))
    return { covered, upstream }
  }

  async #flush(): Promise<{
    readonly published: boolean
    /** A confirmed candidate was found in the history of a remote that has advanced past it. */
    readonly remoteAhead: boolean
    readonly result: NativeGitFlushResult
  }> {
    let target: string | null
    let published = false
    let remoteAhead = false
    const failure = (
      upstream: string | null,
      publication: NativeGitPublicationFailure,
    ): {
      readonly published: boolean
      readonly remoteAhead: boolean
      readonly result: NativeGitFlushResult
    } => ({
      published,
      remoteAhead,
      result: this.#flushFailure(target, upstream, publication),
    })
    try {
      target = await this.#host.readLocal()
    } catch (error: unknown) {
      target = null
      return failure(null, failed(null, error))
    }
    const confirmed = (upstream: string | null) => {
      if (published) {
        this.#unblock()
      }
      return { published, remoteAhead, result: { status: "confirmed", target, upstream } } as const
    }
    // Fast path without queueing behind a cycle in flight.
    try {
      const { covered, upstream } = await this.#covers(target)
      if (covered) {
        return confirmed(upstream)
      }
    } catch (error: unknown) {
      return failure(null, failed(null, error))
    }
    for (let cycle = 0; ; cycle += 1) {
      // The target is re-checked inside the cycle lock: a cycle that ran while
      // this one was queued (here or on another handle of the same cache) may
      // already have confirmed it, and then nothing further is published, so a
      // later local commit can neither be sent nor fail this flush.
      let step:
        | { readonly kind: "covered"; readonly upstream: string | null }
        | { readonly kind: "exhausted"; readonly upstream: string | null }
        | {
            readonly kind: "published"
            readonly publication: NativeGitPublication
            readonly upstream: string | null
          }
      try {
        step = await this.#serialized(async () => {
          const { covered, upstream } = await this.#covers(target)
          if (covered) {
            return { kind: "covered", upstream } as const
          }
          if (cycle === MAX_FLUSH_CYCLES) {
            return { kind: "exhausted", upstream } as const
          }
          return { kind: "published", publication: await this.#publishOnce(), upstream } as const
        })
      } catch (error: unknown) {
        return failure(null, failed(null, error))
      }
      if (step.kind === "covered") {
        return confirmed(step.upstream)
      }
      if (step.kind === "exhausted") {
        const error = new GitDbStorageError(
          `native Git flush could not confirm ${target}: it is not in the confirmed upstream history after ${MAX_FLUSH_CYCLES} publication cycles`,
        )
        return failure(step.upstream, failed(null, error))
      }
      const { publication } = step
      if (publication.status === "confirmed") {
        published = true
        remoteAhead ||= publication.remote !== publication.attempt.candidate
        continue
      }
      if (publication.status === "diverged") {
        // The settled candidate may be exactly what this flush waits for; only
        // commits made after it diverge from the remote.
        published = true
        remoteAhead = true
        try {
          const { covered, upstream } = await this.#covers(target)
          if (covered) {
            return confirmed(upstream)
          }
        } catch {
          // Reported as the divergence below.
        }
        return failure(publication.settled.candidate, publication)
      }
      if (publication.status !== "nothingToPublish") {
        return failure(step.upstream, publication)
      }
    }
  }

  #flushFailure(
    target: string | null,
    upstream: string | null,
    publication: NativeGitPublicationFailure,
  ): NativeGitFlushResult {
    return { publication, status: publication.status, target, upstream }
  }

  /** One publication cycle. Callers hold the per-database cycle lock. */
  async #publishOnce(): Promise<NativeGitPublication> {
    const state = this.#host.syncState
    let attempt: NativeGitPublicationAttempt
    let resumed: boolean
    let reconcileFirst: boolean
    // Set once this cycle has verified evidence about the remote ref (it was at
    // the expected state, or it acknowledged the push). Until then a failure
    // keeps the last recorded conflict: nothing has shown that it is resolved.
    let verified = false
    try {
      const captured = await state.capture()
      if (captured === null) {
        return { status: "nothingToPublish", upstream: await this.#host.readUpstream() }
      }
      attempt = captured.attempt
      resumed = !captured.created
      // A resumed attempt may already have landed (its acknowledgement may have
      // been lost), and a recorded conflict says the remote moved; both are
      // verified against the remote before anything is pushed again.
      // An unreadable error record is treated as a possible conflict.
      reconcileFirst =
        resumed ||
        (await state.readLastError().then(
          (recorded) => recorded?.conflict != null,
          () => true,
        ))
    } catch (error: unknown) {
      return await this.#recorded(failed(null, error))
    }
    if (reconcileFirst) {
      let found: Reconciliation
      try {
        found = await this.#reconcile(attempt)
      } catch (error: unknown) {
        // Without evidence either way the attempt stays exactly as recorded.
        return await this.#recorded({ attempt, error: asError(error), status: "indeterminate" })
      }
      if (found.kind !== "notApplied") {
        return await this.#settle(attempt, resumed, found)
      }
      verified = true
      // The remote is still at the expected upstream (or still absent for a new
      // ref): the candidate is not there, and the leased or create-only push
      // below can only apply on exactly that state.
    }
    try {
      await this.#host.push(attempt)
    } catch (error: unknown) {
      const cause = asError(error)
      if (error instanceof NativeGitRefConflictError) {
        // A stale lease only says that the remote is not at the expected
        // upstream now. An earlier push of this candidate may have landed
        // before the remote moved on, so the remote is reconciled first.
        let found: Reconciliation
        try {
          found = await this.#reconcile(attempt)
        } catch (verification: unknown) {
          // The rejection alone proves no divergence: the candidate may be in
          // the remote history. Without that evidence the attempt is kept as
          // indeterminate (retried with backoff, not paused), and the next
          // cycle verifies the remote before it pushes anything.
          const unverified = asError(verification)
          const error = new GitDbStorageError(
            `native Git push of ${attempt.candidate} to ${attempt.target.branch ?? attempt.target.remoteRef} was rejected because the remote ref is no longer at ${attempt.expectedUpstream ?? "(absent)"}, and the remote could not be read to verify whether the candidate landed; the attempt is kept and verified before any further push: ${redactCredentials(unverified.message)}`,
            { cause: unverified },
          )
          return await this.#recorded({ attempt, error, status: "indeterminate" }, verified)
        }
        if (found.kind === "notApplied") {
          // The remote returned to the expected state after rejecting the push.
          return await this.#recorded(
            { attempt, divergence: null, error: cause, reason: "remoteMoved", status: "rejected" },
            true,
          )
        }
        return await this.#settle(attempt, resumed, found)
      }
      if (error instanceof NativeGitPublicationRejectedError) {
        return await this.#recorded(
          { attempt, divergence: null, error: cause, reason: "refused", status: "rejected" },
          verified,
        )
      }
      // Without a definite answer from the remote the attempt stays recorded;
      // the next cycle reconciles it before pushing again.
      return await this.#recorded({ attempt, error: cause, status: "indeterminate" }, verified)
    }
    try {
      await state.confirm(attempt)
    } catch (error: unknown) {
      return await this.#recorded({ attempt, error: asError(error), status: "unrecorded" }, true)
    }
    await state.clearError().catch(() => undefined)
    return {
      attempt,
      confirmedBy: "acknowledgement",
      remote: attempt.candidate,
      resumed,
      status: "confirmed",
    }
  }

  /**
   * Fetches the remote ref into a private staging ref and classifies it
   * against the attempt's recorded candidate and expected upstream, while the
   * fetched revision is pinned. Throws when the remote cannot be read or
   * compared; nothing local changes either way.
   */
  async #reconcile(attempt: NativeGitPublicationAttempt): Promise<Reconciliation> {
    const host = this.#host
    const { candidate, expectedUpstream } = attempt
    return await host.fetchRemote(async (remote): Promise<Reconciliation> => {
      if (remote !== null && (remote === candidate || (await host.isAncestor(candidate, remote)))) {
        return { kind: "landed", remote }
      }
      if (remote === null) {
        return expectedUpstream === null
          ? { kind: "notApplied" }
          : { kind: "conflict", reason: "remoteBranchMissing", remote }
      }
      if (expectedUpstream === null) {
        return { kind: "conflict", reason: "remoteCreated", remote }
      }
      if (remote === expectedUpstream) {
        return { kind: "notApplied" }
      }
      return (await host.isAncestor(expectedUpstream, remote))
        ? { kind: "conflict", reason: "remoteAdvanced", remote }
        : { kind: "conflict", reason: "remoteRewritten", remote }
    })
  }

  /**
   * Settles an attempt by what reconciliation found. A candidate in the remote
   * history is confirmed (only the candidate: the confirmed upstream never
   * jumps to a remote revision this cache did not inspect for adoption). A
   * conflict keeps the attempt and every local commit and is recorded durably.
   */
  async #settle(
    attempt: NativeGitPublicationAttempt,
    resumed: boolean,
    found: Exclude<Reconciliation, { readonly kind: "notApplied" }>,
  ): Promise<NativeGitPublication> {
    const host = this.#host
    if (found.kind === "conflict") {
      const divergence: NativeGitSyncConflict = {
        local: await host.readLocal().catch(() => null),
        reason: found.reason,
        remote: found.remote,
        upstream: await host.readUpstream().catch(() => attempt.expectedUpstream),
      }
      const error = new NativeGitRefConflictError(
        `native Git publication of ${attempt.candidate} to ${attempt.target.branch ?? attempt.target.remoteRef} needs explicit resolution (${found.reason}): the remote is at ${found.remote ?? "(absent)"}, the attempt expected ${attempt.expectedUpstream ?? "(absent)"}; nothing was pushed over it and local commits are kept`,
      )
      return await this.#recorded({
        attempt,
        divergence,
        error,
        reason: "remoteMoved",
        status: "rejected",
      })
    }
    try {
      await host.syncState.confirm(attempt)
    } catch (error: unknown) {
      return await this.#recorded({ attempt, error: asError(error), status: "unrecorded" }, true)
    }
    const confirmed: NativeGitPublication = {
      attempt,
      confirmedBy: found.remote === attempt.candidate ? "remoteTip" : "remoteAncestry",
      remote: found.remote,
      resumed,
      status: "confirmed",
    }
    if (found.remote !== attempt.candidate) {
      let local: string | null
      try {
        local = await host.readLocal()
        const published =
          local === null ||
          local === attempt.candidate ||
          (await host.isAncestor(local, found.remote))
        if (!published) {
          const divergence: NativeGitSyncConflict = {
            local,
            reason: "remoteAdvanced",
            remote: found.remote,
            upstream: attempt.candidate,
          }
          const error = new NativeGitRefConflictError(
            `native Git confirmed ${attempt.candidate} in the history of ${attempt.target.branch ?? attempt.target.remoteRef}, but the remote advanced to ${found.remote} while local commits up to ${local} are pending; both histories are kept and need explicit resolution`,
          )
          return await this.#recorded({
            attempt: null,
            divergence,
            error,
            settled: attempt,
            status: "diverged",
          })
        }
      } catch {
        // The candidate is confirmed either way; the next cycle sees the rest.
      }
    }
    await host.syncState.clearError().catch(() => undefined)
    return confirmed
  }

  /**
   * Records a failed cycle's error durably (best effort) and returns the
   * outcome unchanged. A divergence the outcome observed replaces the recorded
   * conflict. Without one, the recorded conflict is kept unless the cycle
   * `verified` the remote (then the last observation no longer stands).
   */
  async #recorded<T extends NativeGitPublicationFailure>(outcome: T, verified = false): Promise<T> {
    const conflict =
      outcome.status === "rejected" || outcome.status === "diverged" ? outcome.divergence : null
    await this.#host.syncState
      .recordError({
        attempt: outcome.attempt,
        conflict,
        keepConflict: !verified,
        message: outcome.error.message,
      })
      .catch(() => undefined)
    return outcome
  }

  /**
   * Adopts an append-only remote advance into a clean database. The remote ref
   * is fetched into a private staging ref, never into the confirmed upstream;
   * it is adopted only if the local tip, confirmed upstream and (absent)
   * attempt inspected as clean still hold under compare-and-swap.
   */
  async #adoptRemote(): Promise<NativeGitSyncResult> {
    const host = this.#host
    let local: string | null
    let upstream: string | null
    try {
      local = await host.readLocal()
      upstream = await host.readUpstream()
      const attempt = await host.syncState.readAttempt()
      const clean =
        attempt === null &&
        (local === null || (upstream !== null && (await host.isAncestor(local, upstream))))
      if (!clean) {
        return { local, status: "localAdvanced", upstream }
      }
    } catch (error: unknown) {
      return { publication: failed(null, error), status: "failed" }
    }
    // A verified deletion or rewrite of the remote ref is recorded durably
    // (only the error record; no attempt, local or upstream ref changes), so it
    // is still reported after a restart and while offline.
    const verifiedConflict = async (
      conflict: NativeGitSyncConflict,
    ): Promise<NativeGitSyncResult> => {
      await host.syncState
        .recordError({
          conflict,
          message: `native Git sync of ${host.syncState.target.branch ?? host.syncState.target.remoteRef} needs explicit resolution (${conflict.reason}): the remote is at ${conflict.remote ?? "(absent)"}, the confirmed upstream is ${conflict.upstream ?? "(none)"}; nothing was adopted and local state is unchanged`,
        })
        .catch(() => undefined)
      return { ...conflict, status: "conflict" }
    }
    // The remote verifiably matches the clean local state: an earlier
    // recorded conflict (for example a deletion since restored) is resolved.
    const upToDate = async (): Promise<NativeGitSyncResult> => {
      await host.syncState.clearError().catch(() => undefined)
      return { local, status: "upToDate", upstream }
    }
    try {
      return await host.fetchRemote(async (remote) => {
        if (remote === null) {
          return upstream === null
            ? await upToDate()
            : await verifiedConflict({ local, reason: "remoteBranchMissing", remote, upstream })
        }
        if (remote === upstream && remote === local) {
          return await upToDate()
        }
        if (upstream !== null && !(await host.isAncestor(upstream, remote))) {
          return await verifiedConflict({ local, reason: "remoteRewritten", remote, upstream })
        }
        // Every check on the fetched data runs before the compare-and-swap that
        // adopts it, so an unusable revision never moves a ref or retires this store.
        const invalid = await host.validate(remote, upstream)
        if (invalid !== null) {
          return { error: invalid, local, remote, status: "invalidRemote", upstream }
        }
        const adoption = await host.adopt({ local, remote, upstream })
        if (adoption.status === "adopted") {
          host.adopted(local, remote)
          await host.syncState.clearError().catch(() => undefined)
          return {
            from: local,
            reopenRequired: true,
            status: "adopted",
            to: remote,
            upstream: adoption.upstreamRecorded ? remote : upstream,
          }
        }
        // Something changed after the clean state was inspected. Nothing was
        // adopted; the current state is reported as it now stands. This only
        // shows contention with a local commit or cycle, not a divergence of
        // the remote, so it is not recorded as a conflict.
        const current = await host.readLocal()
        return {
          local: current,
          reason: "remoteAdvanced",
          remote,
          status: "conflict",
          upstream: await host.readUpstream(),
        }
      })
    } catch (error: unknown) {
      return { error: asError(error), status: "fetchFailed" }
    }
  }

  #unblock(): void {
    if (!this.#blocked) {
      return
    }
    this.#blocked = false
    this.#failures = 0
    if (this.#dirty && this.#timer === undefined && this.#running === undefined && !this.#stopped) {
      this.#schedule(this.#policyDelay())
    }
  }

  #policyDelay(): number {
    return this.#policy.mode === "automatic" ? this.#policy.delayMs : 0
  }

  #schedule(delayMs: number): void {
    if (this.#stopped) {
      return
    }
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      this.#running = this.#cycle().finally(() => {
        this.#running = undefined
      })
    }, delayMs)
    // Background publication never keeps the process alive; unpublished work
    // stays recorded and resumes on the next open.
    this.#timer.unref?.()
  }

  async #cycle(): Promise<void> {
    const policy = this.#policy
    if (policy.mode !== "automatic") {
      return
    }
    this.#dirty = false
    let publication: NativeGitPublication
    try {
      publication = await this.#serialized(async () => await this.#publishOnce())
    } catch (error: unknown) {
      publication = failed(null, error)
    }
    let nextDelayMs: number | null = null
    if (publication.status === "confirmed" || publication.status === "nothingToPublish") {
      this.#failures = 0
      const more =
        publication.status === "confirmed" &&
        (await this.#host.readLocal().catch(() => null)) !== publication.attempt.candidate
      if (this.#dirty || more) {
        nextDelayMs = policy.delayMs
      }
    } else if (publication.status === "rejected" || publication.status === "diverged") {
      this.#blocked = true
    } else {
      this.#failures += 1
      nextDelayMs = Math.min(
        policy.maxDelayMs,
        policy.initialDelayMs * 2 ** Math.min(this.#failures - 1, 30),
      )
    }
    if (this.#stopped || this.#blocked) {
      nextDelayMs = null
    }
    if (nextDelayMs !== null) {
      this.#schedule(nextDelayMs)
    }
    try {
      policy.onCycle?.({
        blocked: this.#blocked,
        consecutiveFailures: this.#failures,
        nextDelayMs,
        publication,
      })
    } catch {
      // An observer never affects synchronization.
    }
  }
}

function failed(
  attempt: NativeGitPublicationAttempt | null,
  error: unknown,
): NativeGitPublicationFailure {
  return { attempt, error: asError(error), status: "failed" }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new GitDbStorageError(String(error))
}
