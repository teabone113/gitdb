import { GitDbRevisionHistoryError } from "../errors.js"
import { COMPACTED_SQL_MANIFEST_VERSION, type GitDbManifest, type SegmentId } from "../types.js"

/**
 * The database-level facts of one verified revision that a later revision
 * must preserve: its manifest (`null` when the revision holds no database)
 * and the content identity of each committed journal segment.
 * `GitDbPinnedRevision` satisfies it.
 */
export type GitDbRevisionHistoryView = {
  readonly revision: string | null
  readonly manifest: GitDbManifest | null
  segmentIdentity(segment: SegmentId): string | undefined
}

/**
 * Refuses a revision whose database history does not extend a verified base:
 * the base's manifest disappeared, its sequence went back, or a committed
 * journal segment the new manifest keeps has different content. A base
 * without a manifest (an absent ref or a commit holding no database yet)
 * constrains nothing; dropping segments (compaction) is allowed.
 *
 * Commit ancestry is checked separately: this guard catches an ordinary
 * descendant commit that deletes or rewrites the database.
 */
export function assertDatabaseHistoryExtends(
  base: GitDbRevisionHistoryView,
  next: GitDbRevisionHistoryView,
  /** How the base is described in the error, e.g. `installed` or `confirmed`. */
  label: string,
): void {
  const baseManifest = base.manifest
  if (base.revision === null || baseManifest === null || base.revision === next.revision) {
    return
  }
  const rewritten = (reason: string) =>
    new GitDbRevisionHistoryError(
      `revision ${next.revision ?? "(absent)"} does not extend ${label} revision ${base.revision}: ${reason}; the installed state is unchanged`,
      "rewritten",
      base.revision as string,
      next.revision,
    )
  const manifest = next.manifest
  if (manifest === null) {
    throw rewritten("its database manifest was removed")
  }
  if (
    baseManifest.version === COMPACTED_SQL_MANIFEST_VERSION &&
    manifest.version !== COMPACTED_SQL_MANIFEST_VERSION
  ) {
    throw rewritten(
      `its manifest version ${manifest.version} downgraded the ${label} compacted SQL format (version ${COMPACTED_SQL_MANIFEST_VERSION})`,
    )
  }
  if (manifest.sequence < baseManifest.sequence) {
    throw rewritten(
      `its manifest sequence ${manifest.sequence} is behind the ${label} sequence ${baseManifest.sequence}`,
    )
  }
  const kept = new Set(manifest.logSegments)
  for (const segment of baseManifest.logSegments) {
    if (!kept.has(segment)) {
      continue
    }
    const before = base.segmentIdentity(segment)
    const after = next.segmentIdentity(segment)
    if (before !== undefined && after !== undefined && before !== after) {
      throw rewritten(`its committed journal segment ${segment} was rewritten`)
    }
  }
}
