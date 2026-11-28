import type { GitDbInitialization, GitDbRevisionFreshness, GitDbStore } from "../storage/store.js"
import type { GitDbDurabilityMode } from "../types.js"
import type { SnapshotPolicy } from "./snapshot-policy.js"

export type GitDbEngineOptions = {
  readonly durability?: GitDbDurabilityMode
  /**
   * Revision-aware stores only (`capabilities.pinnedRevisions`): `validate`
   * (default) verifies the current remote revision before opening; `cached`
   * opens the last confirmed revision in the local cache with no network.
   */
  readonly freshness?: GitDbRevisionFreshness
  /**
   * Revision-aware stores only: whether an open may publish a new empty
   * database when the verified revision holds none; see `GitDbInitialization`.
   * Defaults to `never`.
   */
  readonly initialize?: GitDbInitialization
  readonly snapshotPolicy?: SnapshotPolicy
  readonly store: GitDbStore
}
