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
   * operation; `refresh` validates them too, with the observed revision as
   * the target when it was present (`refresh({ target })`), so only that
   * revision or a newer verified one containing it can be installed.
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
       * Whether the installed revision is a verified newer revision containing
       * the one observed after the refusal (the ref moved on again): `false`
       * when exactly the observed revision was installed. `null` when no
       * present revision was observed (absent or unknown), so the handle was
       * refreshed without a target and nothing could be compared.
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
 * - every refreshed ref observed present (`stale`, and `notShownStale` with
 *   `options.notShownStale: "refresh"`): `refresh({ target: observed })`,
 *   which installs exactly that revision or a newer verified one containing
 *   it, and fails (keeping the handle's state) when the ref has since been
 *   rewound or moved to a revision that does not contain it;
 * - verified `stale` ref observed absent, and `unavailable` refs:
 *   `refresh()`, which observes and verifies the ref itself (a deleted
 *   database fails as `GitDbRevisionHistoryError`);
 * - `notShownStale`: skipped unless `options.notShownStale` is `refresh`.
 *
 * A failed refresh is reported, not thrown, and leaves that handle's previous
 * coherent state installed; the other handles are still refreshed.
 *
 * Handles are matched to participants by exact `resolveDatabaseIdentity()`
 * (repository, ref and prefix), resolved for every handle from its store's
 * current configuration before any refresh runs. A handle without an
 * identity, a handle whose repository cannot be verified, a handle of a
 * database that is not a participant (another repository, ref or prefix) and
 * two handles of the same database are refused with `ConfigError`, and then
 * no handle is refreshed. Each refresh checks that identity immediately
 * before and after pinning. No handle is opened, reopened or replaced.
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
  const assigned = await assignHandles(conflict.participants, handles)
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
    // A present observation is always the target: an older handle must never
    // accept a rewound ref or a sibling history in its place.
    const target =
      participant.observed.status === "observed" && participant.observed.revision !== null
        ? participant.observed.revision
        : null
    try {
      const result = await handle
        .getEngine()
        .refresh(target === null ? {} : { target }, participant.identity)
      refreshes.push({
        newerThanObserved: target === null ? null : result.newerThanRequested,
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

async function assignHandles(
  participants: readonly GitDbParticipantConflict[],
  handles: readonly GitDb[],
): Promise<readonly (GitDb | undefined)[]> {
  const assigned: (GitDb | undefined)[] = participants.map(() => undefined)
  for (const handle of handles) {
    let identity: Awaited<ReturnType<GitDb["resolveDatabaseIdentity"]>>
    try {
      identity = await handle.resolveDatabaseIdentity()
    } catch (error: unknown) {
      throw new ConfigError(
        `${error instanceof Error ? error.message : String(error)}; nothing was refreshed`,
        { cause: error },
      )
    }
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
