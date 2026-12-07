import {
  ConfigError,
  GitDbDatabaseLayoutError,
  GitDbRevisionWriteUnavailableError,
  GitDbStorageError,
  SqlExecutionError,
} from "../errors.js"
import { assertDatabaseHistoryExtends } from "../storage/revision-history.js"
import type {
  GitDbInitialization,
  GitDbPinnedRevision,
  GitDbRevisionCandidate,
  GitDbRevisionFreshness,
  GitDbRevisionView,
  GitDbStagedRevision,
  GitDbStore,
} from "../storage/store.js"
import {
  COMPACTED_SQL_MANIFEST_VERSION,
  type GitDbManifest,
  type PersistedMutation,
  type SegmentId,
  type VisibleDatabaseSnapshot,
} from "../types.js"
import {
  type AlaSqlDatabase,
  assertFaithfulDatabaseEquivalence,
  createDatabase,
  disposeDatabase,
  execOn,
  faithfulSnapshotFromDatabase,
  restoreFaithfulSnapshot,
  restoreSnapshot,
  snapshotFromDatabase,
  stageDatabase,
} from "./database.js"
import { type PreparedEqualityIndex, prepareEqualityIndex } from "./equality-index.js"
import { normalizeGitDbSql } from "./normalize.js"
import { databaseQualifier } from "./statement-kind.js"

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
  /**
   * The journal sequences replayed to build the state (inclusive), present
   * whenever `replayedMutations` is not zero.
   */
  readonly replayed?: { readonly from: number; readonly through: number }
  /**
   * The revision's visible snapshot (its checkpoint) and how far it was
   * trusted, present whenever `full` found one or `published` wrote one.
   */
  readonly checkpoint?: GitDbCheckpointDiagnostics
}

/**
 * A visible snapshot keeps only column names and rows: no column types,
 * keys, constraints, defaults, identities or indexes. It is therefore never
 * used as the basis that journal SQL is replayed on.
 *
 * - `restored`: at the manifest sequence; the state was restored from it
 *   (writes then rebuild a faithful basis from the journal).
 * - `verified`: older than the manifest sequence, with a complete journal: the
 *   journal replayed through its sequence rebuilt exactly its rows, and the
 *   remaining journal tail was replayed on that faithful state.
 * - `mismatch`: older, but the journal through its sequence rebuilds different
 *   rows; the checkpoint was ignored and the whole journal is the state.
 * - `ignored`: it cannot be placed in the journal (it records no sequence, or
 *   a sequence past the manifest); the whole journal is the state.
 * - `published`: this handle wrote it with the revision it published.
 */
export type GitDbCheckpointTrust = "restored" | "verified" | "mismatch" | "ignored" | "published"

export type GitDbCheckpointDiagnostics = {
  /** The checkpoint's sequence; `null` when it records none (a legacy unsequenced snapshot). */
  readonly sequence: number | null
  readonly trust: GitDbCheckpointTrust
  /** `mismatch` and `ignored` only: why it was not trusted. */
  readonly reason?: string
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
  /** Immutable content identity of the installed revision's visible snapshot, when available. */
  readonly visibleSnapshotIdentity: string | undefined
  readonly state: GitDbRevisionState
  /** See `StagedRevision.faithful`. */
  readonly faithful: boolean
}

export function isCompactedSqlManifest(manifest: GitDbManifest): boolean {
  return (
    manifest.version === COMPACTED_SQL_MANIFEST_VERSION ||
    manifest.logSegments.length < manifest.sequence
  )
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

/**
 * Builds a revision's state exactly as a cold open does, in a new database:
 * from its visible snapshot when that is at the manifest sequence, otherwise
 * by replaying its journal through AlaSQL. A journal replay requires the
 * contiguous journal from the creation of the database; an older visible
 * snapshot found on the way is verified against the replay (see
 * `GitDbCheckpointTrust`) but never replayed on, since it keeps only column
 * names and rows. A journal whose prefix was compacted away cannot be
 * rebuilt faithfully then, so it fails with `GitDbDatabaseLayoutError`
 * (`journalCompacted`) instead of replaying its tail on a schema-lossy
 * checkpoint or on an empty database.
 */
export async function materializeFull(
  pinned: GitDbRevisionView,
  fallbackReason?: string,
): Promise<StagedRevision> {
  const manifest = pinned.manifest ?? emptyManifest()
  const db = createDatabase()
  try {
    const loadedSnapshot = await pinned.readVisibleSnapshot()
    const snapshot = loadedSnapshot
    const fallback = fallbackReason === undefined ? {} : { fallbackReason }
    if (snapshotMatches(snapshot, manifest.sequence)) {
      if (
        manifest.version === COMPACTED_SQL_MANIFEST_VERSION &&
        snapshot.checkpoint === undefined
      ) {
        throw new GitDbDatabaseLayoutError(
          `revision ${pinned.revision ?? "(absent)"} cannot be materialized faithfully: its manifest version ${COMPACTED_SQL_MANIFEST_VERSION} requires a faithful SQL checkpoint at or before sequence ${manifest.sequence}, but snapshot.json carries no checkpoint metadata; nothing was installed`,
          "journalCompacted",
          pinned.revision ?? "(absent)",
        )
      }
      const check = refuseQualifiedSql(
        `materializing revision ${pinned.revision ?? "(absent)"} from its visible snapshot`,
      )
      const faithful = snapshot.checkpoint !== undefined
      if (snapshot.checkpoint !== undefined) {
        restoreFaithfulSnapshot(db, { ...snapshot, checkpoint: snapshot.checkpoint }, check)
      } else {
        restoreSnapshot(db, snapshot, check)
      }
      return {
        db,
        faithful,
        indexes: prepareEqualityIndex(snapshotFromDatabase(db, manifest.sequence)),
        manifest,
        materialization: {
          checkpoint: { sequence: snapshot.sequence ?? null, trust: "restored" },
          kind: "full",
          replayedMutations: 0,
          source: "visibleSnapshot",
          ...fallback,
        },
      }
    }
    if (
      isCompactedSqlManifest(manifest) &&
      loadedSnapshot !== null &&
      loadedSnapshot.checkpoint !== undefined &&
      loadedSnapshot.sequence !== undefined &&
      loadedSnapshot.sequence <= manifest.sequence &&
      manifest.logSegments.length >= manifest.sequence - loadedSnapshot.sequence
    ) {
      const checkpointSequence = loadedSnapshot.sequence
      const tailLength = manifest.sequence - checkpointSequence
      const tailSegments = manifest.logSegments.slice(manifest.logSegments.length - tailLength)
      const tailMutations = await pinned.readMutations(tailSegments)
      const discontinuous = tailMutations.findIndex(
        (mutation, index) => mutation.sequence !== checkpointSequence + index + 1,
      )
      if (tailMutations.length !== tailLength || discontinuous !== -1) {
        throw new GitDbDatabaseLayoutError(
          `revision ${pinned.revision ?? "(absent)"} cannot be materialized: its journal tail after checkpoint sequence ${checkpointSequence} does not hold the contiguous mutations ${checkpointSequence + 1} to ${manifest.sequence}${discontinuous === -1 ? "" : ` (segment ${tailSegments[discontinuous]} holds sequence ${tailMutations[discontinuous]?.sequence})`}; nothing was installed`,
          "journalMalformed",
          pinned.revision ?? "(absent)",
        )
      }
      const qualified = qualifiedMutation(tailMutations)
      if (qualified !== null) {
        throw new SqlExecutionError(
          qualified.sql,
          `revision ${pinned.revision ?? "(absent)"} cannot be materialized: ${qualified.reason}; nothing was replayed or installed`,
        )
      }
      restoreFaithfulSnapshot(
        db,
        { ...loadedSnapshot, checkpoint: loadedSnapshot.checkpoint },
        refuseQualifiedSql(
          `materializing revision ${pinned.revision ?? "(absent)"} from its faithful checkpoint`,
        ),
      )
      for (const mutation of tailMutations) {
        execOn(db, normalizeGitDbSql(mutation.sql), mutation.sql)
      }
      return {
        db,
        faithful: true,
        indexes: prepareEqualityIndex(snapshotFromDatabase(db, manifest.sequence)),
        manifest,
        materialization: {
          checkpoint: { sequence: checkpointSequence, trust: "restored" },
          kind: "full",
          replayedMutations: tailMutations.length,
          source: "visibleSnapshot",
          ...(tailMutations.length === 0
            ? {}
            : { replayed: { from: checkpointSequence + 1, through: manifest.sequence } }),
          ...fallback,
        },
      }
    }
    if (manifest.version === COMPACTED_SQL_MANIFEST_VERSION) {
      throw new GitDbDatabaseLayoutError(
        `revision ${pinned.revision ?? "(absent)"} cannot be materialized faithfully: its manifest version ${COMPACTED_SQL_MANIFEST_VERSION} requires a faithful SQL checkpoint at or before sequence ${manifest.sequence} with a contiguous journal tail; nothing was installed`,
        "journalCompacted",
        pinned.revision ?? "(absent)",
      )
    }
    const mutations = await readWholeJournal(pinned, manifest, loadedSnapshot)
    const qualified = qualifiedMutation(mutations)
    if (qualified !== null) {
      throw new SqlExecutionError(
        qualified.sql,
        `revision ${pinned.revision ?? "(absent)"} cannot be materialized: ${qualified.reason}; nothing was replayed or installed`,
      )
    }
    const placed = placeCheckpoint(loadedSnapshot, manifest.sequence)
    let checkpoint = placed?.kind === "ignored" ? placed.diagnostics : undefined
    const verifyAt = placed?.kind === "verify" ? placed.sequence : null
    const verify = (checkpointRows: VisibleDatabaseSnapshot, at: number) => {
      const rebuilt = canonicalRows(snapshotFromDatabase(db, at))
      checkpoint =
        rebuilt === canonicalRows(checkpointRows)
          ? { sequence: at, trust: "verified" }
          : {
              reason: `the journal through sequence ${at} rebuilds different rows than the checkpoint holds`,
              sequence: at,
              trust: "mismatch",
            }
    }
    if (verifyAt === 0 && loadedSnapshot !== null) verify(loadedSnapshot, 0)
    for (const mutation of mutations) {
      execOn(db, normalizeGitDbSql(mutation.sql), mutation.sql)
      if (mutation.sequence === verifyAt && loadedSnapshot !== null) {
        verify(loadedSnapshot, verifyAt)
      }
    }
    return {
      db,
      faithful: true,
      indexes: prepareEqualityIndex(snapshotFromDatabase(db, manifest.sequence)),
      manifest,
      materialization: {
        kind: "full",
        replayedMutations: mutations.length,
        source: "journal",
        ...(mutations.length === 0 ? {} : { replayed: { from: 1, through: manifest.sequence } }),
        ...(checkpoint === undefined ? {} : { checkpoint }),
        ...fallback,
      },
    }
  } catch (error: unknown) {
    disposeDatabase(db)
    throw error
  }
}

/**
 * The revision's state rebuilt from its whole SQL journal through AlaSQL in a
 * new database, as a cold open without a matching visible snapshot does,
 * whether or not a visible snapshot exists: a faithful state (see
 * `StagedRevision.faithful`), with the journal's column types, keys,
 * constraints, defaults, identities and indexes. Migration (#37) reads a SQL
 * database's logical state from it (SPEC.md §18: the source's logical state
 * is what SQL replay produces). A compacted, discontinuous or qualified
 * journal is refused as by `materializeFull`. So is every version 4 manifest
 * (#61), whatever it lists: its state is defined by its checkpoint and the
 * journal after it, never by a journal replayed without that checkpoint.
 */
export async function materializeJournal(pinned: GitDbRevisionView): Promise<AlaSqlDatabase> {
  const manifest = pinned.manifest ?? emptyManifest()
  if (manifest.version === COMPACTED_SQL_MANIFEST_VERSION) {
    throw new GitDbDatabaseLayoutError(
      `revision ${pinned.revision ?? "(absent)"} cannot be rebuilt from its SQL journal alone: it is a compacted SQL database (manifest version ${COMPACTED_SQL_MANIFEST_VERSION}), whose state starts at its checkpoint; nothing was replayed`,
      "journalCompacted",
      pinned.revision ?? "(absent)",
    )
  }
  const mutations = await readWholeJournal(pinned, manifest, await pinned.readVisibleSnapshot())
  const qualified = qualifiedMutation(mutations)
  if (qualified !== null) {
    throw new SqlExecutionError(
      qualified.sql,
      `revision ${pinned.revision ?? "(absent)"} cannot be materialized: ${qualified.reason}; nothing was replayed`,
    )
  }
  const db = createDatabase()
  try {
    for (const mutation of mutations) {
      execOn(db, normalizeGitDbSql(mutation.sql), mutation.sql)
    }
    return db
  } catch (error: unknown) {
    disposeDatabase(db)
    throw error
  }
}

/**
 * The first journal entry that names a database explicitly (see
 * `databaseQualifier`), checked before any entry is replayed: AlaSQL keeps
 * every database of the process in one registry, so replaying it would read
 * or write state outside the pinned revision. Only that structural check
 * applies, not the write policy of `classifyStatement`, so legacy entries
 * that are not reproducible writes still replay as before.
 */
function qualifiedMutation(
  mutations: readonly PersistedMutation[],
): { readonly reason: string; readonly sql: string } | null {
  for (const mutation of mutations) {
    const qualifier = databaseQualifier(normalizeGitDbSql(mutation.sql))
    if (qualifier !== null) {
      return { reason: `its journal sequence ${mutation.sequence} ${qualifier}`, sql: mutation.sql }
    }
  }
  return null
}

/**
 * A `stageDatabase` / `restoreSnapshot` check for revision-aware states:
 * refuses SQL that names a database explicitly (see `databaseQualifier`)
 * before it runs, with `doing` saying what would have run it.
 */
export function refuseQualifiedSql(doing: string): (sql: string) => void {
  return (sql) => {
    const qualifier = databaseQualifier(sql)
    if (qualifier !== null) {
      throw new SqlExecutionError(
        sql,
        `${doing} would run SQL that ${qualifier}, outside the pinned state; nothing was executed`,
      )
    }
  }
}

/**
 * The revision's whole journal, sequences 1 through the manifest sequence.
 * Fails with `GitDbDatabaseLayoutError` when the manifest lists fewer
 * segments than its sequence (a compacted prefix) or the segments do not hold
 * the contiguous sequence of mutations.
 */
async function readWholeJournal(
  pinned: GitDbRevisionView,
  manifest: GitDbManifest,
  snapshot: VisibleDatabaseSnapshot | null,
): Promise<readonly PersistedMutation[]> {
  const revision = pinned.revision ?? "(absent)"
  const segments = manifest.logSegments
  if (segments.length < manifest.sequence) {
    const through = manifest.sequence - segments.length
    const held =
      snapshot === null
        ? "it holds no visible snapshot"
        : snapshot.sequence === undefined
          ? "its visible snapshot records no sequence"
          : `its visible snapshot is at sequence ${snapshot.sequence}`
    throw new GitDbDatabaseLayoutError(
      `revision ${revision} cannot be materialized faithfully: its journal was compacted through sequence ${through} and holds only the ${segments.length} segments after it (sequence ${manifest.sequence}); ${held}, and a visible snapshot keeps only column names and rows (no column types, keys, constraints, defaults or identities), so its ${segments.length} journal segments are not replayed on it or on an empty database; nothing was installed`,
      "journalCompacted",
      revision,
    )
  }
  const mutations = await pinned.readMutations(segments)
  const discontinuous = mutations.findIndex((mutation, index) => mutation.sequence !== index + 1)
  if (mutations.length !== manifest.sequence || discontinuous !== -1) {
    throw new GitDbDatabaseLayoutError(
      `revision ${revision} cannot be materialized: its journal does not hold the contiguous mutations 1 to ${manifest.sequence}${discontinuous === -1 ? "" : ` (segment ${segments[discontinuous]} holds sequence ${mutations[discontinuous]?.sequence})`}; nothing was installed`,
      "journalMalformed",
      revision,
    )
  }
  return mutations
}

/**
 * Where an older visible snapshot sits in the journal: the sequence to verify
 * it at after replaying that far, a diagnostic when it cannot be placed, or
 * `null` when the revision holds none.
 */
function placeCheckpoint(
  snapshot: VisibleDatabaseSnapshot | null,
  sequence: number,
):
  | { readonly kind: "verify"; readonly sequence: number }
  | { readonly kind: "ignored"; readonly diagnostics: GitDbCheckpointDiagnostics }
  | null {
  if (snapshot === null) {
    return null
  }
  if (snapshot.sequence === undefined) {
    return {
      diagnostics: {
        reason: `it records no sequence, so it cannot be placed in the journal of sequence ${sequence}`,
        sequence: null,
        trust: "ignored",
      },
      kind: "ignored",
    }
  }
  if (snapshot.sequence > sequence) {
    return {
      diagnostics: {
        reason: `it is past the manifest sequence ${sequence}`,
        sequence: snapshot.sequence,
        trust: "ignored",
      },
      kind: "ignored",
    }
  }
  return { kind: "verify", sequence: snapshot.sequence }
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
  if (isCompactedSqlManifest(installedManifest) || isCompactedSqlManifest(next)) {
    const before = installed.visibleSnapshotIdentity
    const after = pinned.visibleSnapshotIdentity?.()
    if (before === undefined || after === undefined || before !== after) {
      return "the identity of the installed compacted checkpoint cannot be verified"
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
  const qualified = qualifiedMutation(mutations)
  if (qualified !== null) {
    return `${qualified.reason}, so it is not replayed`
  }
  const db = stageDatabase(basis.db, refuseQualifiedSql("staging the installed state"))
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
        ...(mutations.length === 0
          ? {}
          : { replayed: { from: installedManifest.sequence + 1, through: next.sequence } }),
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
  const qualified = qualifiedMutation(mutations)
  if (qualified !== null) {
    throw refuse(`${qualified.reason}, outside the pinned state, so it is not replayed`)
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
 *
 * With `snapshotDue` (#11), the visible snapshot of `state` at the new
 * manifest sequence is generated before anything is staged and becomes part
 * of the same candidate, so the journal, manifest and snapshot are published
 * by that one ref update; the candidate is offered only after its snapshot
 * reads back as exactly the generated one. A failure to generate, encode,
 * stage or validate it fails the write the same way, before any push.
 */
export async function publishWrites(input: PrepareWritesInput): Promise<{
  readonly published: GitDbPinnedRevision
  readonly staged: StagedRevision
}> {
  const prepared = await prepareWrites(input)
  try {
    const published = await prepared.candidate.publish()
    return { published, staged: prepared.staged }
  } finally {
    await prepared.candidate.discard().catch(() => undefined)
  }
}

export type PrepareWritesInput = {
  readonly installed: InstalledRevision
  readonly installedManifest: GitDbManifest
  readonly manifest: GitDbManifest
  readonly mutations: readonly PersistedMutation[]
  readonly snapshotDue: boolean
  readonly state: AlaSqlDatabase
  /**
   * Stages the candidate as a participant of a cross-database transaction
   * (#30): see `GitDbRevisionCandidate.transaction`. Its single-ref
   * `publish()` is then refused by the store.
   */
  readonly transaction?: { readonly id: string }
}

/** A candidate built, read back and checked, with the state to install once it is acknowledged. */
export type PreparedWrites = {
  /** Offered at most once; the caller must `discard()` it when done. */
  readonly candidate: GitDbStagedRevision
  readonly staged: StagedRevision
}

/**
 * Exact-base preparation of a write, the part of `publishWrites` before the
 * push: stages the candidate (with its due visible snapshot), checks that it
 * holds exactly the installed journal followed by `mutations` and that the
 * snapshot reads back as generated, and prepares the indexes of `state`.
 * Nothing is published and nothing visible changes. On failure the
 * candidate is discarded and the error is thrown; `state` stays the caller's.
 */
export async function prepareWrites(input: PrepareWritesInput): Promise<PreparedWrites> {
  const { installed, installedManifest, manifest, mutations, snapshotDue, state } = input
  const stage = installed.pinned.stage
  if (stage === undefined) {
    throw new ConfigError(
      "writes require a store with conditional publication (capabilities.conditionalPublication)",
    )
  }
  // One snapshot of the staged state serves the indexes and, when due, the candidate.
  // On a compacted SQL database, a due visible snapshot must carry the faithful
  // checkpoint metadata so replacing snapshot.json never loses schema fidelity.
  const snapshot =
    snapshotDue && isCompactedSqlManifest(manifest)
      ? faithfulSnapshotFromDatabase(state, manifest.sequence)
      : snapshotFromDatabase(state, manifest.sequence)
  const visibleSnapshot = snapshotDue ? snapshot : undefined
  const request: GitDbRevisionCandidate = {
    manifest,
    mutations,
    ...(visibleSnapshot === undefined ? {} : { visibleSnapshot }),
    ...(input.transaction === undefined ? {} : { transaction: input.transaction }),
  }
  if (visibleSnapshot?.checkpoint !== undefined) {
    expectedStates.set(request, { base: installed.revision, state })
  }
  const candidate = await stage(request)
  try {
    await assertCandidateJournal(installed, installedManifest, candidate, manifest, mutations)
    if (visibleSnapshot !== undefined) {
      if (visibleSnapshot.checkpoint !== undefined) {
        if (!provenCandidates.has(candidate)) {
          await assertFaithfulCandidate(candidate, state, visibleSnapshot)
        }
      } else {
        await assertCandidateSnapshot(candidate, visibleSnapshot)
      }
    }
    const indexes = prepareEqualityIndex(snapshot)
    return {
      candidate,
      staged: {
        db: state,
        // Staged from the faithful write basis by reproducible writes.
        faithful: true,
        indexes,
        manifest,
        materialization: {
          kind: "published",
          replayedMutations: 0,
          ...(visibleSnapshot === undefined
            ? {}
            : { checkpoint: { sequence: manifest.sequence, trust: "published" as const } }),
        },
      },
    }
  } catch (error: unknown) {
    await candidate.discard().catch(() => undefined)
    throw error
  }
}

export type PrepareCompactionInput = {
  readonly installed: InstalledRevision
  readonly installedManifest: GitDbManifest
  readonly manifest: GitDbManifest
  readonly state: AlaSqlDatabase
}

/**
 * Exact-base publication of SQL-journal compaction (#61): stages a single
 * descendant candidate on the installed revision that writes the faithful
 * checkpoint at `manifest.sequence`, updates the manifest to an empty
 * `logSegments` list, and removes all obsolete segment files from the active
 * tree, verifies the staged candidate before any push, and publishes it in one
 * conditional leased attempt.
 */
export async function publishCompaction(input: PrepareCompactionInput): Promise<{
  readonly published: GitDbPinnedRevision
  readonly staged: StagedRevision
}> {
  const prepared = await prepareCompaction(input)
  try {
    const published = await prepared.candidate.publish()
    return { published, staged: prepared.staged }
  } finally {
    await prepared.candidate.discard().catch(() => undefined)
  }
}

export async function prepareCompaction(input: PrepareCompactionInput): Promise<PreparedWrites> {
  const { installed, installedManifest, manifest, state } = input
  const stage = installed.pinned.stage
  if (stage === undefined) {
    throw new ConfigError(
      "compaction requires a store with conditional publication (capabilities.conditionalPublication)",
    )
  }
  const snapshot = faithfulSnapshotFromDatabase(state, manifest.sequence)
  const request: GitDbRevisionCandidate = {
    compaction: { obsoleteSegments: installedManifest.logSegments },
    manifest,
    mutations: [],
    visibleSnapshot: snapshot,
  }
  expectedStates.set(request, { base: installed.revision, state })
  const candidate = await stage(request)
  try {
    assertCandidateCompaction(installed, installedManifest, candidate, manifest)
    if (!provenCandidates.has(candidate)) {
      await assertFaithfulCandidate(candidate, state, snapshot)
    }
    const indexes = prepareEqualityIndex(snapshot)
    return {
      candidate,
      staged: {
        db: state,
        faithful: true,
        indexes,
        manifest,
        materialization: {
          checkpoint: { sequence: manifest.sequence, trust: "published" as const },
          kind: "published",
          replayedMutations: 0,
        },
      },
    }
  } catch (error: unknown) {
    await candidate.discard().catch(() => undefined)
    throw error
  }
}

function assertCandidateCompaction(
  installed: InstalledRevision,
  installedManifest: GitDbManifest,
  candidate: GitDbStagedRevision,
  manifest: GitDbManifest,
): void {
  const refuse = (reason: string) =>
    new GitDbStorageError(
      `candidate ${candidate.revision} does not hold the staged compaction: ${reason}; nothing was published`,
    )
  if (candidate.base !== installed.revision) {
    throw refuse(
      `it is built on ${candidate.base ?? "(absent)"}, not on the installed revision ${installed.revision ?? "(absent)"}`,
    )
  }
  const written = candidate.manifest
  if (
    written === null ||
    written.version !== COMPACTED_SQL_MANIFEST_VERSION ||
    written.sequence !== manifest.sequence ||
    written.logSegments.length !== 0
  ) {
    throw refuse("its manifest differs from the staged compacted manifest")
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
  const remaining = installedManifest.logSegments.find(
    (segment) => candidate.segmentIdentity(segment) !== undefined,
  )
  if (remaining !== undefined) {
    throw refuse(`obsolete journal segment ${remaining} is still present in the candidate tree`)
  }
}

/**
 * The candidate's visible snapshot must read back as exactly the generated
 * snapshot: its checkpoint at the generated sequence, with the same tables,
 * columns and rows. A snapshot without tables is verified the same way, by
 * its checkpoint (a staged candidate reads an empty checkpoint back, see
 * `GitDbStagedRevision.readVisibleSnapshot`), so a due checkpoint that is
 * missing, unreadable or at another sequence is refused before the push.
 */
export async function assertCandidateSnapshot(
  candidate: GitDbStagedRevision,
  expected: VisibleDatabaseSnapshot,
): Promise<void> {
  const written = await candidate.readVisibleSnapshot()
  const problem =
    written === null
      ? "it holds no readable visible snapshot or checkpoint"
      : written.sequence === undefined
        ? "its checkpoint records no sequence"
        : written.sequence !== expected.sequence
          ? `its checkpoint is at sequence ${written.sequence}`
          : canonicalRows(written) !== canonicalRows(expected)
            ? "its tables, columns or rows differ"
            : expected.checkpoint !== undefined &&
                JSON.stringify(written.checkpoint) !== JSON.stringify(expected.checkpoint)
              ? "its faithful SQL checkpoint metadata differs"
              : null
  if (problem !== null) {
    throw new GitDbStorageError(
      `candidate ${candidate.revision} does not hold the staged write: ${problem}, so its visible snapshot does not read back as the snapshot generated at sequence ${expected.sequence ?? "(none)"}; nothing was published`,
    )
  }
}

/**
 * Verifies a candidate carrying a faithful SQL checkpoint (#61) whose store
 * did not (`provenCandidates`): checks the
 * persisted snapshot metadata/rows AND materializes the candidate as a cold
 * open would, proving the restored database reproduces `state` faithfully
 * (values, types, keys, constraints, defaults, identities, indexes and row
 * order) before anything is published.
 */
async function assertFaithfulCandidate(
  candidate: GitDbStagedRevision,
  state: AlaSqlDatabase,
  expected: VisibleDatabaseSnapshot,
): Promise<void> {
  await assertCandidateSnapshot(candidate, expected)
  const restored = await materializeFull(candidate)
  try {
    assertRestoredFromCheckpoint(candidate, restored)
    assertFaithfulDatabaseEquivalence(state, restored.db)
  } finally {
    disposeDatabase(restored.db)
  }
}

/**
 * The state each engine-built checkpoint candidate must hold, with the revision
 * it was staged on: the engine's own faithful state of exactly that revision,
 * plus the candidate's writes. It only saves a store that proves checkpoints
 * (`assertCheckpointEquivalence`) from rebuilding its base; the candidate
 * itself is always restored and compared. Keyed by object identity inside this
 * module, so a candidate built by any other caller has none.
 */
const expectedStates = new WeakMap<
  GitDbRevisionCandidate,
  { readonly base: string | null; readonly state: AlaSqlDatabase }
>()

/** Staged candidates whose checkpoint their store proved, so the engine does not restore them again. */
const provenCandidates = new WeakSet<GitDbStagedRevision>()

/** Records that the store of `staged` ran `assertCheckpointEquivalence` on it. */
export function markCheckpointProven(staged: GitDbStagedRevision): void {
  provenCandidates.add(staged)
}

/**
 * Proves, before a store offers it, that a candidate carrying a SQL checkpoint
 * (#61) holds exactly the state of its base followed by its own mutations,
 * whoever built it: the stored candidate is materialized as a cold open does,
 * from the checkpoint it wrote, and compared by
 * `assertFaithfulDatabaseEquivalence` (catalog, rows, keys, indexes, counter
 * and identity states). Once the journal before a checkpoint is gone nothing
 * else could reveal a wrong one, so it is never taken on trust. The base state
 * is the engine's when the engine built the request on exactly this base;
 * otherwise it is rebuilt from `base`.
 */
export async function assertCheckpointEquivalence(
  request: GitDbRevisionCandidate,
  base: GitDbRevisionView,
  candidate: GitDbRevisionView,
): Promise<void> {
  const refuse = (detail: string, cause: unknown) =>
    new GitDbStorageError(
      `candidate ${candidate.revision} on ${base.revision ?? "(absent)"} cannot be published: ${detail}: ${cause instanceof Error ? cause.message : String(cause)}; nothing was published`,
      { cause },
    )
  const expected = expectedStates.get(request)
  const known = expected !== undefined && expected.base === base.revision ? expected.state : null
  let source: AlaSqlDatabase
  try {
    source = known ?? (await rebuildExpectedState(base, candidate))
  } catch (error: unknown) {
    throw refuse("the state its SQL checkpoint must hold could not be rebuilt from its base", error)
  }
  try {
    let restored: StagedRevision
    try {
      restored = await materializeFull(candidate)
    } catch (error: unknown) {
      throw refuse("its SQL checkpoint cannot be restored", error)
    }
    try {
      assertRestoredFromCheckpoint(candidate, restored)
      assertFaithfulDatabaseEquivalence(source, restored.db)
    } finally {
      disposeDatabase(restored.db)
    }
  } finally {
    if (known === null) disposeDatabase(source)
  }
}

/** The faithful state of `base` with the journal segments `candidate` adds replayed on it. */
async function rebuildExpectedState(
  base: GitDbRevisionView,
  candidate: GitDbRevisionView,
): Promise<AlaSqlDatabase> {
  const baseSequence = base.manifest?.sequence ?? 0
  const added = (candidate.manifest?.sequence ?? 0) - baseSequence
  const segments = candidate.manifest?.logSegments ?? []
  const mutations =
    added === 0 ? [] : await candidate.readMutations(segments.slice(segments.length - added))
  if (
    mutations.length !== added ||
    mutations.some((mutation, index) => mutation.sequence !== baseSequence + index + 1)
  ) {
    throw new GitDbStorageError("its new journal segments do not continue the base sequence")
  }
  const qualified = qualifiedMutation(mutations)
  if (qualified !== null) {
    throw new SqlExecutionError(qualified.sql, `${qualified.reason}, so it is not replayed`)
  }
  const db = await materializeFaithful(base)
  try {
    for (const mutation of mutations) {
      execOn(db, normalizeGitDbSql(mutation.sql), mutation.sql)
    }
    return db
  } catch (error: unknown) {
    disposeDatabase(db)
    throw error
  }
}

/** A faithful state of a revision: its whole journal, or the checkpoint a compacted one starts at. */
async function materializeFaithful(view: GitDbRevisionView): Promise<AlaSqlDatabase> {
  if (view.manifest === null || !isCompactedSqlManifest(view.manifest)) {
    return await materializeJournal(view)
  }
  const staged = await materializeFull(view)
  if (!staged.faithful) {
    disposeDatabase(staged.db)
    throw new GitDbStorageError(
      `revision ${view.revision ?? "(absent)"} was compacted without a faithful SQL checkpoint`,
    )
  }
  return staged.db
}

/** The candidate's state must come from the checkpoint it wrote at its own sequence, nothing else. */
function assertRestoredFromCheckpoint(
  candidate: GitDbRevisionView,
  restored: StagedRevision,
): void {
  if (
    !restored.faithful ||
    restored.materialization.source !== "visibleSnapshot" ||
    restored.materialization.replayedMutations !== 0
  ) {
    throw new GitDbStorageError(
      `candidate ${candidate.revision} did not materialize from a faithful SQL checkpoint at its manifest sequence; nothing was published`,
    )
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
