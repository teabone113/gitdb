import { ConfigError, GitDbRevisionHistoryError } from "../errors.js"
import type { GitDbPinnedRevision, GitDbRevisionFreshness, GitDbStore } from "../storage/store.js"
import type { GitDbManifest, SegmentId, VisibleDatabaseSnapshot } from "../types.js"
import {
  type AlaSqlDatabase,
  createDatabase,
  disposeDatabase,
  execOn,
  restoreSnapshot,
  snapshotFromDatabase,
  stageDatabase,
} from "./database.js"
import { type PreparedEqualityIndex, prepareEqualityIndex } from "./equality-index.js"
import { normalizeGitDbSql } from "./normalize.js"

/** How the installed state of a revision was built. */
export type GitDbRevisionMaterialization = {
  /**
   * - `full`: built from the revision alone (its visible snapshot when that is
   *   at the manifest sequence, otherwise its whole journal), as a cold open does.
   * - `incremental`: the previously installed state plus only the journal
   *   segments appended since, after append-only ancestry and journal
   *   continuity were proven.
   * - `unchanged`: the revision was already installed; nothing was read or replayed.
   */
  readonly kind: "full" | "incremental" | "unchanged"
  /** Journal mutations (one per segment) applied to build the state. */
  readonly replayedMutations: number
  /** `full` only: what the state was restored from. */
  readonly source?: "visibleSnapshot" | "journal"
  /** `full` on refresh only: why incremental replay was unsafe or unavailable. */
  readonly fallbackReason?: string
}

/** The revision a revision-aware database currently serves. */
export type GitDbRevisionState = {
  /** The installed immutable revision; `null` when the database ref was absent. */
  readonly revision: string | null
  /** Manifest sequence of the installed state. */
  readonly sequence: number
  readonly materialization: GitDbRevisionMaterialization
}

export type GitDbRefreshOptions = {
  /** Defaults to `validate`; `cached` reads only the local cache. */
  readonly freshness?: GitDbRevisionFreshness
  /**
   * A verified revision to install, such as the observed revision of a
   * transaction conflict. The installed revision is that revision or, when
   * the ref has moved on since, the newer verified revision that contains it.
   */
  readonly target?: string
}

export type GitDbRefreshResult = GitDbRevisionState & {
  readonly previousRevision: string | null
  /** The `target` passed to `refresh`, or `null`. */
  readonly requestedRevision: string | null
  /** True when a newer verified revision than `target` was installed. */
  readonly newerThanRequested: boolean
}

/** A materialized revision built off to the side, not yet visible to queries. */
export type StagedRevision = {
  readonly db: AlaSqlDatabase
  readonly indexes: PreparedEqualityIndex
  readonly manifest: GitDbManifest
  readonly materialization: GitDbRevisionMaterialization
}

/** What a handle keeps about its installed revision to decide the next refresh. */
export type InstalledRevision = {
  readonly manifestPresent: boolean
  readonly revision: string | null
  readonly segmentIdentities: ReadonlyMap<SegmentId, string | undefined>
  readonly state: GitDbRevisionState
}

export type RevisionAwareStore = GitDbStore & {
  readonly pinRevision: NonNullable<GitDbStore["pinRevision"]>
}

export function revisionAwareStore(store: GitDbStore): RevisionAwareStore | null {
  if (store.capabilities?.pinnedRevisions !== true) {
    return null
  }
  if (typeof store.pinRevision !== "function") {
    throw new ConfigError("store advertises pinnedRevisions but does not implement pinRevision")
  }
  return store as RevisionAwareStore
}

export function validateFreshness(freshness: string): GitDbRevisionFreshness {
  if (freshness !== "validate" && freshness !== "cached") {
    throw new ConfigError(
      `revision freshness must be "validate" or "cached", got ${JSON.stringify(freshness)}`,
    )
  }
  return freshness
}

export function emptyManifest(): GitDbManifest {
  const now = new Date().toISOString()
  return { createdAt: now, logSegments: [], sequence: 0, updatedAt: now, version: 1 }
}

/** The rule a cold open uses to decide whether a visible snapshot can stand in for the journal. */
export function snapshotMatches(
  snapshot: VisibleDatabaseSnapshot | null,
  sequence: number,
): snapshot is VisibleDatabaseSnapshot {
  if (snapshot === null) {
    return false
  }
  return snapshot.sequence === undefined ? sequence === 0 : snapshot.sequence === sequence
}

/** Builds a revision's state exactly as a cold open does, in a new database. */
export async function materializeFull(
  pinned: GitDbPinnedRevision,
  fallbackReason?: string,
): Promise<StagedRevision> {
  const manifest = pinned.manifest ?? emptyManifest()
  const db = createDatabase()
  try {
    const snapshot = await pinned.readVisibleSnapshot()
    let replayedMutations = 0
    let source: "visibleSnapshot" | "journal"
    if (snapshotMatches(snapshot, manifest.sequence)) {
      restoreSnapshot(db, snapshot)
      source = "visibleSnapshot"
    } else {
      const mutations = await pinned.readMutations(manifest.logSegments)
      for (const mutation of mutations) {
        execOn(db, normalizeGitDbSql(mutation.sql), mutation.sql)
      }
      replayedMutations = mutations.length
      source = "journal"
    }
    const indexes = prepareEqualityIndex(snapshotFromDatabase(db, manifest.sequence))
    return {
      db,
      indexes,
      manifest,
      materialization: {
        kind: "full",
        replayedMutations,
        source,
        ...(fallbackReason === undefined ? {} : { fallbackReason }),
      },
    }
  } catch (error: unknown) {
    disposeDatabase(db)
    throw error
  }
}

/**
 * Refuses a revision whose database history does not extend the installed
 * one: the manifest disappeared, its sequence went back, or a committed
 * journal segment kept by the new manifest has different content.
 */
export function assertDatabaseAppendOnly(
  installed: InstalledRevision,
  installedManifest: GitDbManifest,
  pinned: GitDbPinnedRevision,
): void {
  if (installed.revision === null || !installed.manifestPresent) {
    return
  }
  const rewritten = (reason: string) =>
    new GitDbRevisionHistoryError(
      `revision ${pinned.revision ?? "(absent)"} does not extend installed revision ${installed.revision}: ${reason}; the installed state is unchanged`,
      "rewritten",
      installed.revision as string,
      pinned.revision,
    )
  const next = pinned.manifest
  if (next === null) {
    throw rewritten("its database manifest was removed")
  }
  if (next.sequence < installedManifest.sequence) {
    throw rewritten(
      `its manifest sequence ${next.sequence} is behind the installed sequence ${installedManifest.sequence}`,
    )
  }
  const kept = new Set(next.logSegments)
  for (const segment of installedManifest.logSegments) {
    if (!kept.has(segment)) {
      continue
    }
    const before = installed.segmentIdentities.get(segment)
    const after = pinned.segmentIdentity(segment)
    if (before !== undefined && after !== undefined && before !== after) {
      throw rewritten(`its committed journal segment ${segment} was rewritten`)
    }
  }
}

/**
 * Applies only the journal segments appended since the installed revision to
 * a staged copy of the installed database. Returns the reason instead when
 * that is unsafe or unavailable, so the caller materializes in full.
 */
export async function materializeIncremental(
  installed: InstalledRevision,
  installedManifest: GitDbManifest,
  installedDb: AlaSqlDatabase,
  pinned: GitDbPinnedRevision,
): Promise<StagedRevision | string> {
  const next = pinned.manifest
  if (installed.revision === null || !installed.manifestPresent || next === null) {
    return "no installed journal to extend"
  }
  const previous = installedManifest.logSegments
  const extendsJournal =
    next.logSegments.length >= previous.length &&
    previous.every((segment, index) => next.logSegments[index] === segment)
  if (!extendsJournal) {
    return "the journal does not extend the installed journal (compacted or reordered)"
  }
  for (const segment of previous) {
    const identity = installed.segmentIdentities.get(segment)
    if (identity === undefined || identity !== pinned.segmentIdentity(segment)) {
      return `the identity of installed journal segment ${segment} cannot be verified`
    }
  }
  const added = next.logSegments.slice(previous.length)
  if (next.sequence - installedManifest.sequence !== added.length) {
    return `the journal is discontinuous (${added.length} new segments for sequence ${installedManifest.sequence} to ${next.sequence})`
  }
  const mutations = await pinned.readMutations(added)
  const discontinuous = mutations.findIndex(
    (mutation, index) => mutation.sequence !== installedManifest.sequence + index + 1,
  )
  if (discontinuous !== -1 || mutations.length !== added.length) {
    return `the journal is discontinuous at segment ${added[discontinuous] ?? "(missing)"}`
  }
  const db = stageDatabase(installedDb)
  try {
    for (const mutation of mutations) {
      execOn(db, normalizeGitDbSql(mutation.sql), mutation.sql)
    }
    const indexes = prepareEqualityIndex(snapshotFromDatabase(db, next.sequence))
    return {
      db,
      indexes,
      manifest: next,
      materialization: { kind: "incremental", replayedMutations: mutations.length },
    }
  } catch (error: unknown) {
    disposeDatabase(db)
    return `incremental replay failed: ${error instanceof Error ? error.message : String(error)}`
  }
}
