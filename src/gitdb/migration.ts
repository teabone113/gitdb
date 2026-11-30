/**
 * Explicit migration between SQL-text and structured journals (#37,
 * docs/structured-journal/SPEC.md §18, docs/structured-journal/MIGRATION.md).
 *
 * Both directions read one freshly verified source revision, build the
 * complete target database off to the side, verify it, and publish it with
 * **one** create-if-absent publication of a target ref verified absent,
 * through the target store's ordinary conditional publication and its
 * restart-safe recovery record. The source is only read. A target ref that
 * already exists is a conflict, never written, whether or not it holds a
 * database (it may hold another prefix's database, or the source's own); a
 * partially built target is never published.
 *
 * Both pins are verified (`requireVerified`): while a publication attempt of
 * the source's or the target's authority has no terminal outcome, the
 * migration fails with the store's pending error before anything is staged,
 * rather than reading the last confirmed view, which may lack a write that
 * already landed. Resolve it (`resolvePendingPublication`) or migrate from a
 * fresh cache.
 *
 * - SQL → structured (`history: "checkpoint"`): the SQL journal is replayed
 *   through the engine (the source's logical state, SPEC.md §18), its schema
 *   is read through structured capture, and the target is one checkpoint at
 *   the source sequence with no envelope, a version 3 manifest whose
 *   `journal.origin` records the source revision, sequence and state digest,
 *   and the visible snapshot at that sequence. Per-statement history stays
 *   in the source.
 * - Structured → SQL (`reconstruction`): the structured database is replayed
 *   exactly as a cold open does, and the target is a SQL journal of
 *   generated statements (DDL, rows, identity counters, indexes) that
 *   rebuilds that state; they are reconstruction, not the source's
 *   statements. The SQL manifest format is unchanged; provenance is the
 *   candidate commit's `GitDB-Migration-*` trailers.
 *
 * Verification before publication: the staged candidate's stored bytes are
 * read back through the store and replayed by the same code a cold open
 * uses (structured replay, or SQL journal replay), and its logical-state
 * digest (SPEC.md §13) must equal the source's.
 */
import {
  GitDbDatabaseExistsError,
  GitDbDatabaseLayoutError,
  GitDbJournalFormatError,
  GitDbMigrationError,
  SqlExecutionError,
} from "../errors.js"
import type { GitDbDatabaseIdentity } from "../multi-ref/conflict.js"
import { sameDatabaseIdentity } from "../multi-ref/conflict.js"
import type { AlaSqlDatabase } from "../sql/database.js"
import {
  createDatabase,
  disposeDatabase,
  execOn,
  structuredVisibleSnapshot,
} from "../sql/database.js"
import { replayStructuredRevision } from "../sql/engine.js"
import { normalizeGitDbSql } from "../sql/normalize.js"
import {
  assertCandidateSnapshot,
  materializeFull,
  materializeJournal,
} from "../sql/revision-materialization.js"
import type { CatalogTable, RowIds, StructuredCatalog } from "../sql/structured/capture.js"
import {
  CHECKPOINT_HEAD_PATH,
  canonicalJson,
  checkpointPagePath,
  FORMAT_VERSION,
  JOURNAL_FORMAT,
  type LogicalTableInput,
  logicalStateDigest,
  STRUCTURED_MANIFEST_VERSION,
  type StructuredManifest,
  sha256Digest,
} from "../sql/structured/format.js"
import { buildCheckpoint, catalogOfSqlDatabase, logicalTables } from "../sql/structured/journal.js"
import {
  RECONSTRUCTION_ROWS_PER_STATEMENT,
  ReconstructionRefusal,
  sqlReconstruction,
} from "../sql/structured/reconstruction.js"
import type {
  GitDbMigrationProvenance,
  GitDbPinnedRevision,
  GitDbStagedRevision,
  GitDbStore,
  GitDbStructuredFile,
  GitDbStructuredPublication,
} from "../storage/store.js"
import type { GitDbManifest, PersistedMutation } from "../types.js"
import { segmentId } from "../types.js"

export type GitDbMigrationOptions = {
  /** The source database: a revision-aware store (`remoteAuthoritative` on the native store). */
  readonly source: GitDbStore
  /**
   * The target: a revision-aware store with conditional and migration
   * publication (`remoteAuthoritative`), on a ref that does not exist yet:
   * another ref than the source's in the same repository (another prefix on
   * the source's ref is refused), or another repository.
   */
  readonly target: GitDbStore
}

export type GitDbStructuredToSqlOptions = GitDbMigrationOptions & {
  /** Rows per reconstruction `INSERT` (one SQL journal segment each); default 1,000. */
  readonly rowsPerStatement?: number
}

/** What a migration published. */
export type GitDbMigrationResult = {
  readonly direction: "sqlToStructured" | "structuredToSql"
  readonly history: GitDbMigrationProvenance["history"]
  /** The source revision that was read; the source is never written. */
  readonly source: {
    readonly format: GitDbMigrationProvenance["sourceFormat"]
    readonly revision: string
    readonly sequence: number
  }
  /** The published target revision. */
  readonly target: {
    readonly revision: string
    /** The revision it was built on: always `null`, the migration created the ref. */
    readonly base: null
    readonly sequence: number
  }
  /** The logical-state digest of the source, verified equal for the staged target. */
  readonly stateDigest: string
  readonly provenance: GitDbMigrationProvenance
  readonly tables: number
  readonly rows: number
  /** Database documents written: checkpoint documents and manifest, or SQL journal segments. */
  readonly documents: number
  /** UTF-8 bytes of the generated documents (structured) or statements (SQL). */
  readonly bytes: number
  /** Where the time went, in milliseconds. */
  readonly timings: {
    /** Pinning and materializing the source revision. */
    readonly sourceMs: number
    /** Building the target documents (and, for SQL, a local replay of them). */
    readonly buildMs: number
    /** Staging the candidate. */
    readonly stageMs: number
    /** Reading the staged candidate back and replaying it. */
    readonly verifyMs: number
    /** The one conditional publication and its confirmation. */
    readonly publishMs: number
  }
}

type Timer = { lap(): number }

function timer(): Timer {
  let last = performance.now()
  return {
    lap: () => {
      const now = performance.now()
      const elapsed = now - last
      last = now
      return elapsed
    },
  }
}

/**
 * Migrates a SQL-journal database to a new structured database (SPEC.md §18,
 * `history: "checkpoint"`). See the module documentation.
 */
export async function migrateSqlToStructured(
  options: GitDbMigrationOptions,
): Promise<GitDbMigrationResult> {
  const { source, target } = options
  assertStores(source, target, "sqlToStructured")
  await assertDistinct(source, target)
  const clock = timer()
  const pinned = await pinSource(source)
  try {
    const revision = sourceRevision(pinned)
    let db: AlaSqlDatabase
    try {
      db = await materializeJournal(pinned)
    } catch (error: unknown) {
      throw unsupported(`its SQL journal cannot be replayed faithfully (${message(error)})`, error)
    }
    try {
      const sequence = (pinned.manifest as GitDbManifest).sequence
      const sourceMs = clock.lap()
      const prepared = await structuredTarget(db, revision, sequence)
      const buildMs = clock.lap()
      const outcome = await publishOnTarget(
        target,
        async (base) => {
          if (base.stageStructured === undefined) {
            throw new GitDbMigrationError(
              "the target store's pinned revision cannot stage a structured publication; nothing was published",
              "unsupportedStore",
            )
          }
          return await base.stageStructured(prepared.publication)
        },
        async (candidate) => await verifyStructuredCandidate(candidate, prepared),
      )
      return {
        bytes: prepared.bytes,
        direction: "sqlToStructured",
        documents: prepared.publication.files.length + 1,
        history: "checkpoint",
        provenance: prepared.provenance,
        rows: prepared.rows,
        source: { format: "sql", revision, sequence },
        stateDigest: prepared.provenance.stateDigest,
        tables: prepared.tables,
        target: { base: null, revision: outcome.revision, sequence },
        timings: { buildMs, sourceMs, ...outcome.timings },
      }
    } finally {
      disposeDatabase(db)
    }
  } finally {
    await pinned.release().catch(() => undefined)
  }
}

/**
 * Migrates a structured-journal database to a new SQL-journal database that
 * reconstructs its logical state (SPEC.md §18). See the module documentation.
 */
export async function migrateStructuredToSql(
  options: GitDbStructuredToSqlOptions,
): Promise<GitDbMigrationResult> {
  const { source, target } = options
  assertStores(source, target, "structuredToSql")
  await assertDistinct(source, target)
  const clock = timer()
  const pinned = await pinSource(source)
  try {
    const revision = sourceRevision(pinned)
    const where = `source revision ${revision}`
    const view = pinned.structured
    if (view === undefined) {
      throw new GitDbMigrationError(
        `${where} has no structured documents; nothing was published`,
        "unsupportedStore",
      )
    }
    const replayed = await replayStructuredRevision(view, where)
    try {
      const sequence = replayed.state.manifest.sequence
      const logical = logicalTables(replayed.db, replayed.state.catalog)
      const stateDigest = await logicalStateDigest(logical)
      const sourceMs = clock.lap()
      let reconstruction: ReturnType<typeof sqlReconstruction>
      try {
        reconstruction = sqlReconstruction(
          logical,
          options.rowsPerStatement ?? RECONSTRUCTION_ROWS_PER_STATEMENT,
        )
      } catch (error: unknown) {
        if (error instanceof ReconstructionRefusal) {
          throw unsupported(
            `its state cannot be rebuilt exactly by SQL statements: ${error.message}`,
            error,
          )
        }
        throw error
      }
      // Replay the statements locally first: a mismatch is refused before
      // anything is staged.
      const local = await sqlStateDigest(reconstruction.statements, "the reconstruction")
      if (local !== stateDigest) {
        throw new GitDbMigrationError(
          `the SQL reconstruction of ${where} replays to ${local}, not to the source state ${stateDigest}; nothing was published`,
          "verificationFailed",
        )
      }
      const provenance: GitDbMigrationProvenance = {
        history: "reconstruction",
        sourceFormat: JOURNAL_FORMAT,
        sourceRevision: revision,
        sourceSequence: sequence,
        stateDigest,
      }
      const now = new Date().toISOString()
      const mutations: PersistedMutation[] = reconstruction.statements.map((sql, index) => ({
        at: now,
        sequence: index + 1,
        sql,
      }))
      const manifest: GitDbManifest = {
        createdAt: now,
        logSegments: mutations.map((mutation) =>
          segmentId(mutation.sequence.toString().padStart(20, "0")),
        ),
        metadata: { storageEngine: "gitdb" },
        sequence: mutations.length,
        updatedAt: now,
        version: 2,
      }
      const buildMs = clock.lap()
      const outcome = await publishOnTarget(
        target,
        async (base) => {
          if (base.stage === undefined) {
            throw new GitDbMigrationError(
              "the target store's pinned revision cannot stage a candidate; nothing was published",
              "unsupportedStore",
            )
          }
          return await base.stage({ manifest, migration: provenance, mutations })
        },
        async (candidate) => await verifySqlCandidate(candidate, manifest, mutations, stateDigest),
      )
      return {
        bytes: reconstruction.statements.reduce((sum, sql) => sum + utf8Length(sql), 0),
        direction: "structuredToSql",
        documents: mutations.length + 1,
        history: "reconstruction",
        provenance,
        rows: reconstruction.rows,
        source: { format: JOURNAL_FORMAT, revision, sequence },
        stateDigest,
        tables: reconstruction.tables,
        target: { base: null, revision: outcome.revision, sequence: manifest.sequence },
        timings: { buildMs, sourceMs, ...outcome.timings },
      }
    } finally {
      disposeDatabase(replayed.db)
    }
  } finally {
    await pinned.release().catch(() => undefined)
  }
}

function assertStores(
  source: GitDbStore,
  target: GitDbStore,
  direction: GitDbMigrationResult["direction"],
): void {
  const refuse = (reason: string) =>
    new GitDbMigrationError(`${reason}; nothing was read or published`, "unsupportedStore")
  const structuredSource = direction === "structuredToSql"
  const sourceCapabilities = source.capabilities
  if (sourceCapabilities?.pinnedRevisions !== true || source.pinRevision === undefined) {
    throw refuse(
      'the source store does not serve pinned revisions (open the native Git store with publication: "remoteAuthoritative")',
    )
  }
  if ((sourceCapabilities.structuredJournal === true) !== structuredSource) {
    throw refuse(
      `the source store must read ${structuredSource ? "structured" : "SQL-text"} journals (journal: "${structuredSource ? "structured" : "sql"}")`,
    )
  }
  const capabilities = target.capabilities
  if (
    capabilities?.pinnedRevisions !== true ||
    capabilities.conditionalPublication !== true ||
    capabilities.migrationPublication !== true ||
    target.pinRevision === undefined
  ) {
    throw refuse(
      'the target store must serve pinned revisions with conditional and migration publication (open the native Git store with publication: "remoteAuthoritative")',
    )
  }
  if ((capabilities.structuredJournal === true) === structuredSource) {
    throw refuse(
      `the target store must write ${structuredSource ? "SQL-text" : "structured"} journals (journal: "${structuredSource ? "sql" : "structured"}")`,
    )
  }
}

async function assertDistinct(source: GitDbStore, target: GitDbStore): Promise<void> {
  if (source === target) {
    throw new GitDbMigrationError(
      "source and target are the same store; in-place conversion is never done; nothing was read or published",
      "sameDatabase",
    )
  }
  const [from, to] = await Promise.all([identityOf(source), identityOf(target)])
  if (from !== undefined && to !== undefined && sameDatabaseIdentity(from, to)) {
    throw new GitDbMigrationError(
      `source and target are the same database (${to.ref}, prefix ${to.prefix}); in-place conversion is never done; nothing was read or published`,
      "sameDatabase",
    )
  }
  // A migration creates its target ref, so it never shares the source's ref,
  // whatever the prefix: publishing there would advance the source ref.
  if (
    from !== undefined &&
    to !== undefined &&
    from.repository === to.repository &&
    from.ref === to.ref
  ) {
    throw new GitDbMigrationError(
      `the target ${to.ref} (prefix ${to.prefix}) is the source's own ref (prefix ${from.prefix}); a migration creates a new ref and never writes the source's; nothing was read or published`,
      "sameDatabase",
    )
  }
}

async function identityOf(store: GitDbStore): Promise<GitDbDatabaseIdentity | undefined> {
  return store.resolveDatabaseIdentity === undefined
    ? undefined
    : await store.resolveDatabaseIdentity()
}

async function pinSource(store: GitDbStore): Promise<GitDbPinnedRevision> {
  const pinned = await (store.pinRevision as NonNullable<GitDbStore["pinRevision"]>)({
    freshness: "validate",
    requireVerified: true,
  })
  if (pinned.revision === null || pinned.manifest === null) {
    await pinned.release().catch(() => undefined)
    throw new GitDbMigrationError(
      `the source ${pinned.revision === null ? "ref does not exist" : `revision ${pinned.revision} holds no database`}; nothing was published`,
      "sourceMissing",
    )
  }
  return pinned
}

function sourceRevision(pinned: GitDbPinnedRevision): string {
  return pinned.revision as string
}

function unsupported(reason: string, cause?: unknown): GitDbMigrationError {
  return new GitDbMigrationError(
    `the source database cannot be migrated: ${reason}; nothing was published`,
    "unsupportedState",
    cause === undefined ? undefined : { cause },
  )
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length
}

type StructuredTarget = {
  readonly publication: GitDbStructuredPublication
  readonly provenance: GitDbMigrationProvenance
  readonly manifest: StructuredManifest
  readonly tables: number
  readonly rows: number
  readonly bytes: number
}

/**
 * The structured target of a SQL state: its catalog read through structured
 * capture, row ids assigned in physical order, one checkpoint at `sequence`
 * (none at sequence 0), the migrated manifest and the visible snapshot.
 */
async function structuredTarget(
  db: AlaSqlDatabase,
  revision: string,
  sequence: number,
): Promise<StructuredTarget> {
  let catalog: StructuredCatalog
  try {
    catalog = catalogOfSqlDatabase(db)
  } catch (error: unknown) {
    throw unsupported(`its schema is outside the structured subset (${message(error)})`, error)
  }
  assertSqlStateMigratable(db, catalog)
  const rowIds: RowIds = new WeakMap()
  const engine = db.tables as unknown as Record<string, { data: Record<string, unknown>[] }>
  const numbered = new Map<string, CatalogTable>()
  let rows = 0
  for (const [name, entry] of catalog) {
    const data = engine[name]?.data ?? []
    rows += data.length
    if (entry.schema.primaryKey.length === 0) {
      data.forEach((row, index) => {
        rowIds.set(row, index + 1)
      })
      numbered.set(name, { ...entry, nextRid: data.length + 1 })
    } else {
      numbered.set(name, entry)
    }
  }
  let logical: LogicalTableInput[]
  try {
    logical = logicalTables(db, numbered)
  } catch (error: unknown) {
    throw unsupported(
      `it holds a value outside structured format version 1 (${message(error)})`,
      error,
    )
  }
  const stateDigest = await logicalStateDigest(logical)
  const provenance: GitDbMigrationProvenance = {
    history: "checkpoint",
    sourceFormat: "sql",
    sourceRevision: revision,
    sourceSequence: sequence,
    stateDigest,
  }
  const files: GitDbStructuredFile[] = []
  let checkpoint: StructuredManifest["journal"]["checkpoint"] = null
  if (sequence > 0) {
    const built = await buildCheckpoint(db, numbered, rowIds, sequence)
    if (built.stateDigest !== stateDigest) {
      throw new GitDbMigrationError(
        `the checkpoint of source revision ${revision} has state digest ${built.stateDigest}, not ${stateDigest}; nothing was published`,
        "verificationFailed",
      )
    }
    files.push({ content: built.headBytes, path: CHECKPOINT_HEAD_PATH })
    for (const [hex, content] of built.pages) {
      files.push({ content, path: checkpointPagePath(hex) })
    }
    checkpoint = { digest: await sha256Digest(built.headBytes), sequence, stateDigest }
  }
  const now = new Date().toISOString()
  const manifest: StructuredManifest = {
    createdAt: now,
    journal: {
      checkpoint,
      format: JOURNAL_FORMAT,
      formatVersion: FORMAT_VERSION,
      origin: {
        history: "checkpoint",
        kind: "migrated",
        source: { format: "sql", revision, sequence, stateDigest },
      },
    },
    logSegments: [],
    metadata: { storageEngine: "gitdb" },
    sequence,
    updatedAt: now,
    version: STRUCTURED_MANIFEST_VERSION,
  }
  const manifestBytes = canonicalJson(manifest)
  const publication: GitDbStructuredPublication = {
    expectedSequence: null,
    files,
    manifest: manifestBytes,
    migration: provenance,
    ...(sequence > 0 ? { visibleSnapshot: structuredVisibleSnapshot(db, sequence) } : {}),
  }
  return {
    bytes:
      files.reduce((sum, file) => sum + utf8Length(file.content), 0) + utf8Length(manifestBytes),
    manifest,
    provenance,
    publication,
    rows,
    tables: catalog.size,
  }
}

/**
 * SQL-state properties structured journals cannot carry or would change:
 * a NULL primary-key component (SPEC.md §7; AlaSQL accepts one), and a
 * column added by `ALTER TABLE … ADD COLUMN` with a lower-case coercing type,
 * which AlaSQL keeps as written in SQL mode but structured replay
 * materializes upper-cased, so later inserts would coerce differently
 * (REPLAY.md, "Added column types").
 */
function assertSqlStateMigratable(db: AlaSqlDatabase, catalog: StructuredCatalog): void {
  const engine = db.tables as unknown as Record<
    string,
    { columns: { columnid: string; dbtypeid?: string }[]; data: Record<string, unknown>[] }
  >
  for (const [name, entry] of catalog) {
    const table = engine[name]
    if (table === undefined) continue
    for (const column of table.columns) {
      const type = column.dbtypeid
      if (
        typeof type === "string" &&
        type !== type.toUpperCase() &&
        ["INT", "FLOAT", "NUMBER", "MONEY"].includes(type.toUpperCase())
      ) {
        throw unsupported(
          `table ${name} column ${column.columnid} has the engine type ${type}, which SQL mode does not coerce but a structured database would (${type.toUpperCase()})`,
        )
      }
    }
    for (const column of entry.schema.primaryKey) {
      if (table.data.some((row) => row[column] === null || row[column] === undefined)) {
        throw unsupported(`table ${name} holds a NULL primary-key value in ${column}`)
      }
    }
  }
}

/** The staged structured candidate holds exactly the prepared documents and replays to the source state. */
async function verifyStructuredCandidate(
  candidate: GitDbStagedRevision,
  prepared: StructuredTarget,
): Promise<void> {
  const refuse = (reason: string, cause?: unknown) =>
    new GitDbMigrationError(
      `staged candidate ${candidate.revision} does not hold the migrated database: ${reason}; nothing was published`,
      "verificationFailed",
      cause === undefined ? undefined : { cause },
    )
  const view = candidate.structured
  if (view === undefined) throw refuse("its store reports no structured documents")
  if (view.manifest !== prepared.publication.manifest) throw refuse("its manifest differs")
  const paths = prepared.publication.files.map((file) => file.path)
  const stored = paths.length === 0 ? [] : await readAll(view, paths)
  prepared.publication.files.forEach((file, index) => {
    if (stored[index] !== file.content) throw refuse(`${file.path} differs`)
  })
  if (prepared.publication.visibleSnapshot !== undefined) {
    try {
      await assertCandidateSnapshot(candidate, prepared.publication.visibleSnapshot)
    } catch (error: unknown) {
      throw refuse(message(error), error)
    }
  }
  let replayed: Awaited<ReturnType<typeof replayStructuredRevision>>
  try {
    replayed = await replayStructuredRevision(view, `staged candidate ${candidate.revision}`)
  } catch (error: unknown) {
    throw refuse(`it does not replay (${message(error)})`, error)
  }
  try {
    const digest = await logicalStateDigest(logicalTables(replayed.db, replayed.state.catalog))
    if (digest !== prepared.provenance.stateDigest) {
      throw refuse(
        `it replays to ${digest}, not to the source state ${prepared.provenance.stateDigest}`,
      )
    }
  } finally {
    disposeDatabase(replayed.db)
  }
}

async function readAll(
  view: NonNullable<GitDbStagedRevision["structured"]>,
  paths: readonly string[],
): Promise<readonly (string | null)[]> {
  if (view.readFiles !== undefined) return await view.readFiles(paths)
  return await Promise.all(paths.map(async (path) => await view.readFile(path)))
}

/** The staged SQL candidate holds exactly the reconstruction and replays to the source state. */
async function verifySqlCandidate(
  candidate: GitDbStagedRevision,
  manifest: GitDbManifest,
  mutations: readonly PersistedMutation[],
  stateDigest: string,
): Promise<void> {
  const refuse = (reason: string, cause?: unknown) =>
    new GitDbMigrationError(
      `staged candidate ${candidate.revision} does not hold the migrated database: ${reason}; nothing was published`,
      "verificationFailed",
      cause === undefined ? undefined : { cause },
    )
  const written = candidate.manifest
  if (
    written === null ||
    written.sequence !== manifest.sequence ||
    written.logSegments.join(",") !== manifest.logSegments.join(",")
  ) {
    throw refuse("its manifest differs")
  }
  const stored = await candidate.readMutations(written.logSegments)
  if (
    stored.length !== mutations.length ||
    stored.some(
      (mutation, index) =>
        mutation.sequence !== mutations[index]?.sequence || mutation.sql !== mutations[index]?.sql,
    )
  ) {
    throw refuse("its journal differs from the reconstruction")
  }
  let staged: Awaited<ReturnType<typeof materializeFull>>
  try {
    // A cold open's materialization: no visible snapshot, so journal replay.
    staged = await materializeFull(candidate)
  } catch (error: unknown) {
    throw refuse(`it does not replay (${message(error)})`, error)
  }
  try {
    if (staged.materialization.source !== "journal") {
      throw refuse("it was not materialized from its journal")
    }
    const digest = await sqlDigestOf(staged.db)
    if (digest !== stateDigest) {
      throw refuse(`it replays to ${digest}, not to the source state ${stateDigest}`)
    }
  } finally {
    disposeDatabase(staged.db)
  }
}

/** The logical-state digest a SQL journal of `statements` replays to (a scratch database). */
async function sqlStateDigest(statements: readonly string[], what: string): Promise<string> {
  const db = createDatabase()
  try {
    for (const sql of statements) execOn(db, normalizeGitDbSql(sql), sql)
    return await sqlDigestOf(db)
  } catch (error: unknown) {
    if (error instanceof GitDbMigrationError) throw error
    throw new GitDbMigrationError(
      `${what} does not replay through the SQL engine (${message(error)}); nothing was published`,
      error instanceof SqlExecutionError ? "unsupportedState" : "verificationFailed",
      { cause: error },
    )
  } finally {
    disposeDatabase(db)
  }
}

async function sqlDigestOf(db: AlaSqlDatabase): Promise<string> {
  return await logicalStateDigest(logicalTables(db, catalogOfSqlDatabase(db)))
}

/**
 * Pins the target (verified: a pending attempt of its authority is its
 * pending error), requires the ref to be absent, stages the candidate,
 * verifies it, and offers it in one create-if-absent publication; the
 * published revision is then confirmed in the target cache. An existing
 * target ref (a database of either format, files that do not form one, or no
 * file under the prefix at all) is `GitDbDatabaseExistsError`; a target
 * created concurrently fails the publication with
 * `GitDbRevisionConflictError`; an unknown outcome is
 * `GitDbPublicationUncertainError`, recorded as pending by the store.
 */
async function publishOnTarget(
  store: GitDbStore,
  stage: (base: GitDbPinnedRevision) => Promise<GitDbStagedRevision>,
  verify: (candidate: GitDbStagedRevision) => Promise<void>,
): Promise<{
  readonly revision: string
  readonly timings: {
    readonly stageMs: number
    readonly verifyMs: number
    readonly publishMs: number
  }
}> {
  const ref = (await identityOf(store))?.ref ?? "the target database ref"
  let base: GitDbPinnedRevision
  try {
    base = await (store.pinRevision as NonNullable<GitDbStore["pinRevision"]>)({
      freshness: "validate",
      requireVerified: true,
    })
  } catch (error: unknown) {
    if (
      (error instanceof GitDbJournalFormatError &&
        (error.reason === "sqlJournal" || error.reason === "invalidJournal")) ||
      error instanceof GitDbDatabaseLayoutError
    ) {
      throw new GitDbDatabaseExistsError(
        `the migration target ${ref} already holds database files (${message(error)}); nothing was written`,
        ref,
        error instanceof GitDbDatabaseLayoutError ? error.revision : null,
        { cause: error },
      )
    }
    throw error
  }
  try {
    if (base.manifest !== null) {
      throw new GitDbDatabaseExistsError(
        `the migration target ${ref} already holds a database at ${base.revision ?? "(absent)"}; it is never overwritten; nothing was written`,
        ref,
        base.revision,
      )
    }
    if (base.revision !== null) {
      throw new GitDbDatabaseExistsError(
        `the migration target ${ref} already exists at ${base.revision} (with no database under its prefix); a migration only creates an absent ref and never writes an existing one; nothing was written`,
        ref,
        base.revision,
      )
    }
    const clock = timer()
    const candidate = await stage(base)
    try {
      const stageMs = clock.lap()
      if (candidate.base !== null) {
        throw new GitDbMigrationError(
          `staged candidate ${candidate.revision} is built on ${candidate.base}, not on the absent ref; nothing was published`,
          "verificationFailed",
        )
      }
      await verify(candidate)
      const verifyMs = clock.lap()
      const published = await candidate.publish()
      // The remote acknowledged the creation; recording it as confirmed in the
      // cache is bookkeeping a later validating open repeats if this fails.
      await published.confirm().catch(async () => await published.release().catch(() => undefined))
      return {
        revision: candidate.revision,
        timings: { publishMs: clock.lap(), stageMs, verifyMs },
      }
    } finally {
      await candidate.discard().catch(() => undefined)
    }
  } finally {
    await base.release().catch(() => undefined)
  }
}
