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
  /**
   * Revision-aware stores only, the lifecycle-aware open (#39): `require`
   * fails with `GitDbDatabaseNotFoundError` (writing nothing) when the
   * verified revision holds no database, the ref is absent, or the cache had
   * verified it and the remote ref is gone; `create` explicitly creates a
   * new empty database (as `initialize: "ifMissing"`) and fails with
   * `GitDbDatabaseExistsError` when one exists. Unset: the legacy open.
   */
  readonly existence?: "require" | "create"
  readonly snapshotPolicy?: SnapshotPolicy
  readonly store: GitDbStore
}
