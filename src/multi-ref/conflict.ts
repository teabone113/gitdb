import { ConfigError, type GitDbObservedRevision, GitDbStorageError } from "../errors.js"

/**
 * The exact identity of one database: the repository it lives in, its full
 * ref and its prefix inside that ref's tree. `repository` is an opaque,
 * credential-free key of the remote (for the native Git store, the same key
 * that scopes its cache bookkeeping); two spellings of one remote may get
 * different keys, so identities compare conservatively and never match a
 * database of another repository.
 */
export type GitDbDatabaseIdentity = {
  readonly repository: string
  /** The full ref, such as `refs/heads/main` or `refs/gitdb-data/runs/42`. */
  readonly ref: string
  readonly prefix: string
}

/**
 * What one participant's post-rejection observation shows, per ref:
 *
 * - `stale`: the ref was observed at a revision other than the expected one
 *   (present or absent): verified stale, at observation time.
 * - `notShownStale`: the ref was observed at exactly the expected revision.
 *   Its lease may still have been the cause of the refusal (for example the
 *   ref moved and moved back), or it may only have been refused along with
 *   the group; nothing shows it was stale.
 * - `unavailable`: the ref could not be observed; its current state is
 *   unknown. It is neither stale nor current as far as GitDB knows.
 */
export type GitDbRefConflictState = "stale" | "notShownStale" | "unavailable"

/** One participant of a refused multi-ref publication, with what was observed afterwards. */
export type GitDbParticipantConflict = {
  readonly identity: GitDbDatabaseIdentity
  /** The exact revision the participant's update was conditioned on; `null`: the ref had to be absent. */
  readonly expectedRevision: string | null
  /**
   * The Phase 3 single-ref observation of this ref after the refusal. It is
   * evidence of the revision at observation time only: not of the revision
   * at the instant of the refusal, and not consistent with any other
   * participant's observation.
   */
  readonly observed: GitDbObservedRevision
  readonly state: GitDbRefConflictState
}

/** Input to `GitDbMultiRefConflictError`: the participant's identity within the group's repository. */
export type GitDbParticipantObservation = {
  readonly ref: string
  readonly prefix: string
  readonly expectedRevision: string | null
  readonly observed: GitDbObservedRevision
}

/** Classifies one participant by comparing its expected revision with its later observation. */
export function participantConflictState(
  expectedRevision: string | null,
  observed: GitDbObservedRevision,
): GitDbRefConflictState {
  if (observed.status === "unknown") return "unavailable"
  return observed.revision === expectedRevision ? "notShownStale" : "stale"
}

/**
 * A multi-ref publication over one repository was definitely refused as a
 * whole: none of its candidates was published, nothing was retried, and
 * nothing was written over another writer. `participants` reports, for every
 * participating database in order, the Phase 3 conflict information of its
 * ref: the expected revision and what was observed after the refusal,
 * classified as verified `stale`, `notShownStale` or `unavailable`.
 *
 * Observations are taken only after the refusal, one per ref, at different
 * moments: they are not the state at the refusal and do not form a globally
 * consistent cross-ref snapshot. Refresh the affected handles
 * (`refreshConflictedHandles`), re-read and re-evaluate the entire
 * transaction, and retry it explicitly if it still applies.
 *
 * Not used for an unknown outcome: a publication that may have landed is
 * never reported as a conflict.
 */
export class GitDbMultiRefConflictError extends GitDbStorageError {
  readonly name: string = "GitDbMultiRefConflictError"
  /** The repository key every participant belongs to. */
  readonly repository: string
  readonly participants: readonly GitDbParticipantConflict[]

  constructor(
    message: string,
    input: {
      readonly repository: string
      readonly participants: readonly GitDbParticipantObservation[]
    },
    options?: ErrorOptions,
  ) {
    const participants = multiRefParticipants(input.repository, input.participants)
    super(`${message} (${conflictSummary(participants)})`, options)
    this.repository = input.repository
    this.participants = participants
  }

  /** Participants whose refs were observed at a revision other than expected. */
  get stale(): readonly GitDbParticipantConflict[] {
    return this.participants.filter((participant) => participant.state === "stale")
  }

  /** Participants whose refs could not be observed; their state is unknown. */
  get unavailable(): readonly GitDbParticipantConflict[] {
    return this.participants.filter((participant) => participant.state === "unavailable")
  }

  /** Participants whose refs were observed at exactly their expected revision. */
  get notShownStale(): readonly GitDbParticipantConflict[] {
    return this.participants.filter((participant) => participant.state === "notShownStale")
  }

  /** The participant with exactly this identity, or `undefined`. */
  participant(identity: GitDbDatabaseIdentity): GitDbParticipantConflict | undefined {
    return this.participants.find((participant) =>
      sameDatabaseIdentity(participant.identity, identity),
    )
  }
}

export function sameDatabaseIdentity(a: GitDbDatabaseIdentity, b: GitDbDatabaseIdentity): boolean {
  return a.repository === b.repository && a.ref === b.ref && a.prefix === b.prefix
}

function multiRefParticipants(
  repository: string,
  observations: readonly GitDbParticipantObservation[],
): readonly GitDbParticipantConflict[] {
  if (typeof repository !== "string" || repository.length === 0) {
    throw new ConfigError("a multi-ref conflict needs the repository key of its participants")
  }
  if (observations.length === 0) {
    throw new ConfigError("a multi-ref conflict needs at least one participant")
  }
  const participants: GitDbParticipantConflict[] = []
  const observedByRef = new Map<string, GitDbObservedRevision>()
  for (const observation of observations) {
    const identity = { prefix: observation.prefix, ref: observation.ref, repository }
    if (participants.some((participant) => sameDatabaseIdentity(participant.identity, identity))) {
      throw new ConfigError(
        `a multi-ref conflict lists ${observation.ref} (prefix ${observation.prefix}) more than once`,
      )
    }
    // One ref is one compare-and-swap: databases sharing it share its lease and its observation.
    const sameRef = participants.find((participant) => participant.identity.ref === identity.ref)
    if (sameRef !== undefined && sameRef.expectedRevision !== observation.expectedRevision) {
      throw new ConfigError(
        `a multi-ref conflict lists ${observation.ref} with two different expected revisions`,
      )
    }
    const observed = observedByRef.get(identity.ref) ?? frozenObservation(observation.observed)
    if (sameRef !== undefined && !sameObservation(observed, observation.observed)) {
      throw new ConfigError(`a multi-ref conflict lists ${observation.ref} with two observations`)
    }
    observedByRef.set(identity.ref, observed)
    participants.push(
      Object.freeze({
        expectedRevision: observation.expectedRevision,
        identity: Object.freeze(identity),
        observed,
        state: participantConflictState(observation.expectedRevision, observed),
      }),
    )
  }
  return Object.freeze(participants)
}

function frozenObservation(observed: GitDbObservedRevision): GitDbObservedRevision {
  if (observed.status === "observed") {
    return Object.freeze({ revision: observed.revision, status: "observed" })
  }
  if (observed.status === "unknown") {
    return Object.freeze({ reason: observed.reason, status: "unknown" })
  }
  throw new ConfigError(`unsupported observation status ${JSON.stringify(observed)}`)
}

function sameObservation(a: GitDbObservedRevision, b: GitDbObservedRevision): boolean {
  if (a.status === "observed" && b.status === "observed") return a.revision === b.revision
  return a.status === "unknown" && b.status === "unknown"
}

function conflictSummary(participants: readonly GitDbParticipantConflict[]): string {
  const count = (state: GitDbRefConflictState) =>
    participants.filter((participant) => participant.state === state).length
  return `${participants.length} participant(s): ${count("stale")} verified stale, ${count("unavailable")} unobservable, ${count("notShownStale")} not shown stale; observed after the refusal, not a consistent snapshot`
}
