import { ConfigError, GitDbRevisionWriteUnavailableError, GitDbStorageError } from "../errors.js"
import { assertDatabaseHistoryExtends } from "../storage/revision-history.js"
import type {
  GitDbInitialization,
  GitDbPinnedRevision,
  GitDbRevisionFreshness,
  GitDbRevisionView,
  GitDbStagedRevision,
  GitDbStore,
} from "../storage/store.js"
import type {
  GitDbManifest,
  PersistedMutation,
  SegmentId,
  VisibleDatabaseSnapshot,
} from "../types.js"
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
   *   continuity were proven. New segments are replayed only on a faithful
   *   state (see `basis`); a state restored from a visible snapshot keeps
   *   only column names and rows, so a refresh that would replay new
   *   segments on it materializes in `full` instead (with `fallbackReason`).
   * - `unchanged`: the revision was already installed; nothing was read or replayed.
   * - `published`: this handle published the revision (an exact-base write
   *   on the previously installed revision) and installed the state it
   *   staged, once the remote acknowledged the ref update; nothing was replayed.
   */
  readonly kind: "full" | "incremental" | "unchanged" | "published"
  /** Journal mutations (one per segment) applied to build the state. */
  readonly replayedMutations: number
  /** `full` only: what the state was restored from. */
  readonly source?: "visibleSnapshot" | "journal"
  /** `full` on refresh only: why incremental replay was unsafe or unavailable. */
  readonly fallbackReason?: string
  /**
   * `incremental` only, set when the new segments were replayed not on the
   * visible installed state but on the faithful write basis this handle had
   * already rebuilt for the installed revision (see `rebuildWriteBasis`),
   * because the visible state was restored from a visible snapshot.
   */
  readonly basis?: "writeBasis"
}

/** The revision a revision-aware database currently serves. */
export type GitDbRevisionState = {
  /** The installed immutable revision; `null` when the database ref was absent. */
  readonly revision: string | null
  /** Manifest sequence of the installed state. */
  readonly sequence: number
  readonly materialization: GitDbRevisionMaterialization
  /**
   * Present only when this handle published the initialization of the
   * database it serves: `base` is the exact revision the initialization was
   * built on (`null`: the ref was absent and a root commit created it).
   */
  readonly initialization?: { readonly base: string | null }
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
  /**
   * Whether `db` is a faithful write basis: built through AlaSQL by the
   * revision's journal (directly, or by writes and replays on a faithful
   * basis), so its tables carry the journal's column types, keys, unique
   * constraints, checks, foreign keys, defaults, identities and indexes, and
   * its schema statements are recorded for staging. A state restored from a
   * visible snapshot holds only column names and rows, so it is not.
   */
  readonly faithful: boolean
  readonly indexes: PreparedEqualityIndex
  readonly manifest: GitDbManifest
  readonly materialization: GitDbRevisionMaterialization
}

/** What a handle keeps about its installed revision to decide the next refresh and write. */
export type InstalledRevision = {
  /** The pinned revision itself; its `stage` builds the next write on exactly this revision. */
  readonly pinned: GitDbPinnedRevision
  readonly manifestPresent: boolean
  readonly revision: string | null
  readonly segmentIdentities: ReadonlyMap<SegmentId, string | undefined>
  readonly state: GitDbRevisionState
  /** See `StagedRevision.faithful`. */
  readonly faithful: boolean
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

export function validateInitialization(initialize: string): GitDbInitialization {
  if (initialize !== "never" && initialize !== "ifMissing") {
    throw new ConfigError(
      `initialize must be "never" or "ifMissing", got ${JSON.stringify(initialize)}`,
    )
  }
  return initialize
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
  pinned: GitDbRevisionView,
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
      faithful: source === "journal",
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
 * one (see `assertDatabaseHistoryExtends`).
 */
export function assertDatabaseAppendOnly(
  installed: InstalledRevision,
  installedManifest: GitDbManifest,
  pinned: GitDbPinnedRevision,
): void {
  assertDatabaseHistoryExtends(
    {
      manifest: installed.manifestPresent ? installedManifest : null,
      revision: installed.revision,
      segmentIdentity: (segment) => installed.segmentIdentities.get(segment),
    },
    pinned,
    "installed",
  )
}

/**
 * Applies only the journal segments appended since the installed revision to
 * a staged copy of `basis` (the installed database, or a faithful write basis
 * of the installed revision that serves the same rows). Returns the reason
 * instead when that is unsafe or unavailable, so the caller materializes in
 * full. New segments are never replayed on an unfaithful basis: a state
 * restored from a visible snapshot lacks the journal's column types, keys,
 * constraints, defaults and identities, so replaying arbitrary SQL on it
 * could build a state a cold open does not (a default left unset, a
 * duplicate key accepted). An unfaithful basis may still advance with no
 * new segments, which replays nothing.
 */
export async function materializeIncremental(
  installed: InstalledRevision,
  installedManifest: GitDbManifest,
  basis: { readonly db: AlaSqlDatabase; readonly faithful: boolean; readonly writeBasis: boolean },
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
  if (added.length > 0 && !basis.faithful) {
    return `the installed state was restored from a visible snapshot, which keeps only column names and rows, so replaying the ${added.length} new journal segments on it could diverge from a cold open`
  }
  const mutations = await pinned.readMutations(added)
  const discontinuous = mutations.findIndex(
    (mutation, index) => mutation.sequence !== installedManifest.sequence + index + 1,
  )
  if (discontinuous !== -1 || mutations.length !== added.length) {
    return `the journal is discontinuous at segment ${added[discontinuous] ?? "(missing)"}`
  }
  const db = stageDatabase(basis.db)
  try {
    for (const mutation of mutations) {
      execOn(db, normalizeGitDbSql(mutation.sql), mutation.sql)
    }
    const indexes = prepareEqualityIndex(snapshotFromDatabase(db, next.sequence))
    return {
      db,
      // Replay through AlaSQL keeps a faithful basis faithful; an unfaithful one only advanced without replay.
      faithful: basis.faithful,
      indexes,
      manifest: next,
      materialization: {
        kind: "incremental",
        replayedMutations: mutations.length,
        ...(basis.writeBasis ? { basis: "writeBasis" as const } : {}),
      },
    }
  } catch (error: unknown) {
    disposeDatabase(db)
    return `incremental replay failed: ${error instanceof Error ? error.message : String(error)}`
  }
}

/**
 * Rebuilds a faithful write basis (see `StagedRevision.faithful`) for an
 * installed revision whose state is not one, such as a state restored from a
 * visible snapshot: replays the revision's whole journal through AlaSQL in a
 * new database, exactly as a cold open without a matching snapshot does, and
 * accepts it only if it holds exactly the rows the installed state serves.
 * Fails closed with `GitDbRevisionWriteUnavailableError` when the journal
 * does not reach back to the creation of the database (it was compacted),
 * cannot be replayed, or rebuilds different rows; nothing is staged then.
 */
export async function rebuildWriteBasis(
  installed: InstalledRevision,
  installedManifest: GitDbManifest,
  installedDb: AlaSqlDatabase,
): Promise<AlaSqlDatabase> {
  const refuse = (reason: string, cause?: unknown) =>
    new GitDbRevisionWriteUnavailableError(
      `writes through this revision-aware database are not available: the installed revision ${installed.revision ?? "(absent)"} was restored from its visible snapshot, which keeps only column names and rows (no column types, keys, constraints, defaults, identities or indexes), and a faithful state to write on could not be rebuilt from its journal because ${reason}; nothing was staged or published`,
      cause === undefined ? undefined : { cause },
    )
  const segments = installedManifest.logSegments
  if (segments.length !== installedManifest.sequence) {
    throw refuse(
      `the journal holds ${segments.length} of its ${installedManifest.sequence} mutations (it was compacted)`,
    )
  }
  const mutations = await installed.pinned.readMutations(segments)
  if (
    mutations.length !== segments.length ||
    mutations.some((mutation, index) => mutation.sequence !== index + 1)
  ) {
    throw refuse("the journal is not the contiguous sequence of its mutations")
  }
  const db = createDatabase()
  try {
    for (const mutation of mutations) {
      execOn(db, normalizeGitDbSql(mutation.sql), mutation.sql)
    }
  } catch (error: unknown) {
    disposeDatabase(db)
    throw refuse(
      `replaying it failed: ${error instanceof Error ? error.message : String(error)}`,
      error,
    )
  }
  try {
    const rebuilt = snapshotFromDatabase(db, installedManifest.sequence)
    const served = snapshotFromDatabase(installedDb, installedManifest.sequence)
    if (canonicalRows(rebuilt) !== canonicalRows(served)) {
      throw refuse("its journal rebuilds different rows than the visible snapshot it serves")
    }
    return db
  } catch (error: unknown) {
    disposeDatabase(db)
    throw error instanceof GitDbRevisionWriteUnavailableError
      ? error
      : refuse(`its rows cannot be compared: ${String(error)}`, error)
  }
}

/** Tables by name, with their columns and each row's values in column order. */
function canonicalRows(snapshot: VisibleDatabaseSnapshot): string {
  return JSON.stringify(
    [...snapshot.tables]
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map((table) => [
        table.name,
        table.columns,
        table.rows.map((row) => table.columns.map((column) => row[column] ?? null)),
      ]),
  )
}

/**
 * Initializes an uninitialized pinned revision: stages a complete empty
 * database on exactly that revision, validates the candidate by materializing
 * it as a cold open would, and publishes it in one conditional attempt. The
 * returned state is the validated candidate, so the published revision and
 * the state installed for it are the same. On any failure nothing is
 * published by this call except, for an unknown outcome, possibly the
 * candidate (`GitDbPublicationUncertainError`); nothing is retried.
 */
export async function initializeRevision(
  pinned: GitDbPinnedRevision,
): Promise<{ readonly published: GitDbPinnedRevision; readonly staged: StagedRevision }> {
  if (pinned.manifest !== null) {
    throw new ConfigError(`revision ${pinned.revision} already holds a database`)
  }
  if (pinned.stage === undefined) {
    throw new ConfigError(
      "initialize requires a store with conditional publication (capabilities.conditionalPublication)",
    )
  }
  const candidate = await pinned.stage({ manifest: emptyManifest(), mutations: [] })
  let staged: StagedRevision | undefined
  try {
    staged = await materializeFull(candidate)
    const published = await candidate.publish()
    return { published, staged }
  } catch (error: unknown) {
    if (staged !== undefined) {
      disposeDatabase(staged.db)
    }
    throw error
  } finally {
    await candidate.discard().catch(() => undefined)
  }
}

/**
 * Exact-base publication of a write (#10): stages `mutations` (already
 * executed, in order, on `state`, a staged copy of the installed state) as a
 * candidate whose parent is exactly the installed revision, checks that the
 * candidate holds precisely the installed journal followed by these
 * mutations, prepares the indexes of `state`, and offers the candidate in one
 * conditional attempt whose lease is the installed revision. Resolves only
 * once the remote acknowledged an actual ref update, with the published
 * revision and the state to install for it; nothing visible changes here.
 * On any failure (conflict, rejection, unknown outcome, I/O) it throws and
 * nothing is installed, confirmed or retried.
 */
export async function publishWrites(input: {
  readonly installed: InstalledRevision
  readonly installedManifest: GitDbManifest
  readonly manifest: GitDbManifest
  readonly mutations: readonly PersistedMutation[]
  readonly state: AlaSqlDatabase
}): Promise<{ readonly published: GitDbPinnedRevision; readonly staged: StagedRevision }> {
  const { installed, installedManifest, manifest, mutations, state } = input
  const stage = installed.pinned.stage
  if (stage === undefined) {
    throw new ConfigError(
      "writes require a store with conditional publication (capabilities.conditionalPublication)",
    )
  }
  const candidate = await stage({ manifest, mutations })
  try {
    await assertCandidateJournal(installed, installedManifest, candidate, manifest, mutations)
    const indexes = prepareEqualityIndex(snapshotFromDatabase(state, manifest.sequence))
    const published = await candidate.publish()
    return {
      published,
      staged: {
        db: state,
        // Staged from the faithful write basis by reproducible writes.
        faithful: true,
        indexes,
        manifest,
        materialization: { kind: "published", replayedMutations: 0 },
      },
    }
  } finally {
    await candidate.discard().catch(() => undefined)
  }
}

/** The candidate must be built on the installed revision and hold exactly the staged journal. */
async function assertCandidateJournal(
  installed: InstalledRevision,
  installedManifest: GitDbManifest,
  candidate: GitDbStagedRevision,
  manifest: GitDbManifest,
  mutations: readonly PersistedMutation[],
): Promise<void> {
  const refuse = (reason: string) =>
    new GitDbStorageError(
      `candidate ${candidate.revision} does not hold the staged write: ${reason}; nothing was published`,
    )
  if (candidate.base !== installed.revision) {
    throw refuse(
      `it is built on ${candidate.base ?? "(absent)"}, not on the installed revision ${installed.revision ?? "(absent)"}`,
    )
  }
  const written = candidate.manifest
  if (
    written === null ||
    written.sequence !== manifest.sequence ||
    written.logSegments.length !== manifest.logSegments.length ||
    written.logSegments.some((segment, index) => segment !== manifest.logSegments[index])
  ) {
    throw refuse("its manifest differs from the staged manifest")
  }
  assertDatabaseHistoryExtends(
    {
      manifest: installed.manifestPresent ? installedManifest : null,
      revision: installed.revision,
      segmentIdentity: (segment) => installed.segmentIdentities.get(segment),
    },
    candidate,
    "installed",
  )
  const added = await candidate.readMutations(
    written.logSegments.slice(installedManifest.logSegments.length),
  )
  if (
    added.length !== mutations.length ||
    added.some(
      (mutation, index) =>
        mutation.sequence !== mutations[index]?.sequence || mutation.sql !== mutations[index]?.sql,
    )
  ) {
    throw refuse("its new journal segments differ from the staged statements")
  }
}
