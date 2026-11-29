import { ConfigError } from "../errors.js"
import type { GitDb } from "../gitdb/database.js"
import type { GitDbRefreshResult } from "../sql/engine.js"
import {
  type GitDbMultiRefConflictError,
  type GitDbParticipantConflict,
  sameDatabaseIdentity,
} from "./conflict.js"

export type GitDbConflictRefreshOptions = {
  /**
   * What to do with handles of participants observed at their expected
   * revision. `skip` (default) leaves them as they are, with no network
   * operation; `refresh` validates them too (`refresh()` with no target).
   */
  readonly notShownStale?: "skip" | "refresh"
}

/** What happened to one participant's handle. Exactly one per participant, in conflict order. */
export type GitDbParticipantRefresh =
  | {
      readonly participant: GitDbParticipantConflict
      readonly outcome: "installed"
      /** The handle's own `refresh()` result: the verified revision now installed. */
      readonly result: GitDbRefreshResult
      /**
       * True when the installed revision is newer than the one observed after
       * the refusal (the ref moved on again); `null` when nothing was observed.
       */
      readonly newerThanObserved: boolean | null
    }
  | {
      readonly participant: GitDbParticipantConflict
      readonly outcome: "failed"
      /** Why the handle's refresh failed; the handle still serves `revision`. */
      readonly error: unknown
      /** The revision the handle still serves, unchanged by the failed refresh. */
      readonly revision: string | null
    }
  | {
      readonly participant: GitDbParticipantConflict
      readonly outcome: "skipped"
      /** `notShownStale`: left alone by option; `noHandle`: no handle was supplied for it. */
      readonly reason: "notShownStale" | "noHandle"
    }

export type GitDbConflictRefreshResult = {
  /**
   * Always `independent`: each handle installed its own verified revision at
   * its own moment. Together they are not a globally consistent cross-ref
   * snapshot, and a successful refresh is not permission to publish.
   */
  readonly snapshot: "independent"
  readonly refreshes: readonly GitDbParticipantRefresh[]
}

/**
 * After a `GitDbMultiRefConflictError`, refreshes the caller's existing
 * handles of the affected databases through their own `refresh()` (the Phase
 * 3 path, with incremental replay where it is safe), one handle at a time,
 * and reports one result per participant:
 *
 * - verified `stale` ref observed present: `refresh({ target: observed })`,
 *   which installs that revision or a newer verified one containing it;
 * - verified `stale` ref observed absent, and `unavailable` refs:
 *   `refresh()`, which observes and verifies the ref itself (a deleted
 *   database fails as `GitDbRevisionHistoryError`);
 * - `notShownStale`: skipped unless `options.notShownStale` is `refresh`.
 *
 * A failed refresh is reported, not thrown, and leaves that handle's previous
 * coherent state installed; the other handles are still refreshed.
 *
 * Handles are matched to participants by exact `getDatabaseIdentity()`
 * (repository, ref and prefix). Before any refresh runs, a handle without an
 * identity, a handle of a database that is not a participant (another
 * repository, ref or prefix) and two handles of the same database are refused
 * with `ConfigError`. No handle is opened, reopened or replaced.
 *
 * Nothing is retried or replayed: no transaction callback is run and no
 * mutation is reapplied. The caller re-reads and re-evaluates the entire
 * transaction on the refreshed handles and decides whether to retry it.
 */
export async function refreshConflictedHandles(
  conflict: GitDbMultiRefConflictError,
  handles: readonly GitDb[],
  options: GitDbConflictRefreshOptions = {},
): Promise<GitDbConflictRefreshResult> {
  const notShownStale = options.notShownStale ?? "skip"
  if (notShownStale !== "skip" && notShownStale !== "refresh") {
    throw new ConfigError(
      `notShownStale must be "skip" or "refresh", got ${JSON.stringify(notShownStale)}`,
    )
  }
  const assigned = assignHandles(conflict.participants, handles)
  const refreshes: GitDbParticipantRefresh[] = []
  for (const [index, participant] of conflict.participants.entries()) {
    const handle = assigned[index]
    if (handle === undefined) {
      refreshes.push({ outcome: "skipped", participant, reason: "noHandle" })
      continue
    }
    if (participant.state === "notShownStale" && notShownStale === "skip") {
      refreshes.push({ outcome: "skipped", participant, reason: "notShownStale" })
      continue
    }
    const observed =
      participant.observed.status === "observed" ? participant.observed.revision : undefined
    const target = participant.state === "stale" && typeof observed === "string" ? observed : null
    try {
      const result = await handle.refresh(target === null ? {} : { target })
      refreshes.push({
        newerThanObserved: observed === undefined ? null : result.revision !== observed,
        outcome: "installed",
        participant,
        result,
      })
    } catch (error: unknown) {
      refreshes.push({
        error,
        outcome: "failed",
        participant,
        revision: handle.getRevision()?.revision ?? null,
      })
    }
  }
  return { refreshes, snapshot: "independent" }
}

function assignHandles(
  participants: readonly GitDbParticipantConflict[],
  handles: readonly GitDb[],
): readonly (GitDb | undefined)[] {
  const assigned: (GitDb | undefined)[] = participants.map(() => undefined)
  for (const handle of handles) {
    const identity = handle.getDatabaseIdentity()
    if (identity === undefined || handle.getRevision() === undefined) {
      throw new ConfigError(
        "refreshConflictedHandles needs revision-aware handles whose store states its database identity; nothing was refreshed",
      )
    }
    const index = participants.findIndex((participant) =>
      sameDatabaseIdentity(participant.identity, identity),
    )
    if (index < 0) {
      throw new ConfigError(
        `handle of ${identity.ref} (prefix ${identity.prefix}) is not a participant of this conflict in its repository; nothing was refreshed`,
      )
    }
    if (assigned[index] !== undefined) {
      throw new ConfigError(
        `two handles were supplied for ${identity.ref} (prefix ${identity.prefix}); nothing was refreshed`,
      )
    }
    assigned[index] = handle
  }
  return assigned
}
