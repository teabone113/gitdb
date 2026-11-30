/**
 * Structured journal replay (#36, docs/structured-journal/SPEC.md §11–§12):
 * builds the engine state of a stored structured database by applying its
 * recorded effects, never by parsing or executing journal SQL.
 *
 * - Row operations (`insert`, `update`, `delete`) and checkpoint rows are
 *   applied directly to the engine's tables: rows are appended, changed in
 *   place or removed in physical order, and the engine's own key and unique
 *   indexes (`uniqs`, built by AlaSQL from the materialized schema) are
 *   maintained alongside. A row whose identity would collide in those
 *   indexes without being equal under value equality (PG-9) is rejected.
 *   Defaults, identities, `CHECK` expressions and foreign keys are never
 *   evaluated: rows carry resolved values, counters move only by
 *   `setIdentity`, and the engine's insert path is bypassed.
 * - Schema operations are materialized through the trusted schema path:
 *   GitDB generates the DDL for the recorded definition, the DDL must
 *   classify as a reproducible single schema write (`classifyStatement`,
 *   no database qualifier), and it runs through the structured capture
 *   planner, whose recorded effect must equal the journal's operation
 *   exactly. So a definition the engine would read differently, including
 *   any `CHECK` text that does not round-trip, is refused instead of being
 *   approximated. The DDL is also what staged copies replay (`stageDatabase`).
 *
 * Replay works on a database nobody else sees (a new one, or a staged copy
 * of the installed state for an incremental tail) and returns it only when
 * every document and operation was accepted; any failure throws
 * `StructuredFormatError` with its SPEC.md §12 category and the partial state
 * is discarded by the caller.
 */
import alasql from "alasql"
import type { AlaSqlDatabase } from "../database.js"
import { createDatabase, disposeDatabase, stageDatabase } from "../database.js"
import { classifyStatement, databaseQualifier } from "../statement-kind.js"
import { type RowIds, StructuredCapture, type StructuredCatalog } from "./capture.js"
import { parseCheckpointHead, parseCheckpointPage, parseEnvelope } from "./documents.js"
import {
  CHECKPOINT_HEAD_PATH,
  type CheckpointHead,
  type CheckpointPage,
  canonicalJson,
  checkpointPagePath,
  classifyManifest,
  type EncodedRow,
  type EncodedValue,
  encodeValue,
  type IndexDefinition,
  logicalStateDigest,
  RESERVED_TABLE_NAMES,
  type StructuredErrorCategory,
  StructuredFormatError,
  type StructuredManifest,
  type StructuredOperation,
  sameValue,
  segmentName,
  segmentPath,
  sha256Digest,
  type TableSchema,
} from "./format.js"
import { logicalTables, type StructuredJournalState } from "./journal.js"

/** The stored documents of one structured database (one revision or one local state). */
export type StructuredSource = {
  /** Stored manifest bytes. */
  readonly manifest: string
  /**
   * Stored bytes of database files by path relative to the prefix, in
   * request order; `null` for an absent file. Invalid UTF-8 must be refused.
   */
  readFiles(paths: readonly string[]): Promise<readonly (string | null)[]>
}

/** Where the time of one replay went (all milliseconds). */
export type StructuredReplayStats = {
  readonly mode: "full" | "incremental"
  /** Reading stored documents from the store (Git object retrieval). */
  readonly retrievalMs: number
  /** JSON parsing, canonical-byte and shape checks of every document read. */
  readonly decodeMs: number
  /** Checkpoint hydration and envelope operations, including schema materialization. */
  readonly replayMs: number
  /** Physical compaction and the engine's non-unique index build. */
  readonly indexMs: number
  /** Checkpoint digests (head bytes and logical state). */
  readonly digestMs: number
  /** Bytes of the documents read (UTF-16 code units of their text). */
  readonly bytes: number
  readonly envelopes: number
  readonly operations: number
  readonly checkpointRows: number
}

export type StructuredReplay = {
  readonly db: AlaSqlDatabase
  readonly state: StructuredJournalState
  /** Envelopes applied after the base (the checkpoint, the empty state, or the installed state). */
  readonly envelopes: number
  /** Sequences the applied envelopes cover, when any were applied. */
  readonly replayed: { readonly from: number; readonly through: number } | null
  /** The verified checkpoint the state was built on (full replay only). */
  readonly checkpoint: { readonly sequence: number } | null
  readonly stats: StructuredReplayStats
}

function fail(category: StructuredErrorCategory, message: string): never {
  throw new StructuredFormatError(message, category)
}

/** The structured manifest of stored bytes, or a SPEC.md §12 rejection. */
export function structuredManifestOf(bytes: string): StructuredManifest {
  const classified = classifyManifest(bytes)
  if (classified.kind === "sql") {
    fail(
      "unsupportedVersion",
      `manifest version ${classified.version} is a SQL-journal manifest, not a structured one`,
    )
  }
  return classified.manifest
}

/**
 * Why `manifest` cannot be replayed incrementally on `installed` (same
 * checkpoint, listed journal extending the installed one), or `null`.
 * Segment identities are the caller's to verify.
 */
export function incrementalRefusal(
  installed: StructuredManifest,
  manifest: StructuredManifest,
): string | null {
  const before = installed.journal.checkpoint
  const after = manifest.journal.checkpoint
  if ((before === null) !== (after === null) || canonicalJson(before) !== canonicalJson(after)) {
    return "the revision has a different checkpoint than the installed state"
  }
  const previous = installed.logSegments
  if (
    manifest.logSegments.length < previous.length ||
    previous.some((segment, index) => manifest.logSegments[index] !== segment)
  ) {
    return "the journal does not extend the installed journal"
  }
  if (manifest.sequence < installed.sequence) return "the revision is behind the installed state"
  return null
}

/**
 * Full replay of `source` into a new database: the verified checkpoint
 * (if any), then every listed envelope. Row ids of keyless tables are
 * registered in `rowIds`.
 */
export async function replayStructured(
  source: StructuredSource,
  rowIds: RowIds,
): Promise<StructuredReplay> {
  const manifest = structuredManifestOf(source.manifest)
  const clock = new Clock()
  const db = createDatabase()
  try {
    const session = new ReplaySession(db, new Map(), rowIds, clock)
    let through = 0
    let checkpointPages: ReadonlySet<string> = new Set()
    let checkpoint: { readonly sequence: number } | null = null
    const reference = manifest.journal.checkpoint
    if (reference !== null) {
      if (reference.sequence > manifest.sequence || reference.sequence < 1) {
        fail(
          "sequence",
          `the checkpoint at sequence ${reference.sequence} does not fit the manifest sequence ${manifest.sequence}`,
        )
      }
      checkpointPages = await loadCheckpoint(source, reference, session, clock)
      through = reference.sequence
      checkpoint = { sequence: through }
    }
    const applied = await applySegments(source, manifest, manifest.logSegments, through, session)
    session.finish()
    return {
      checkpoint,
      db,
      envelopes: applied,
      replayed: applied === 0 ? null : { from: through + 1, through: manifest.sequence },
      state: {
        catalog: session.catalog(),
        checkpointPages,
        manifest,
        manifestBytes: source.manifest,
      },
      stats: clock.stats("full", session),
    }
  } catch (error: unknown) {
    disposeDatabase(db)
    throw error
  }
}

/**
 * Incremental replay: a staged copy of `basis` (the installed state) plus
 * only the envelopes `source` lists after the installed journal. The caller
 * established `incrementalRefusal(...) === null` and the identity of every
 * installed segment.
 */
export async function replayStructuredTail(
  source: StructuredSource,
  basis: { readonly db: AlaSqlDatabase; readonly state: StructuredJournalState },
  rowIds: RowIds,
): Promise<StructuredReplay> {
  const manifest = structuredManifestOf(source.manifest)
  const refusal = incrementalRefusal(basis.state.manifest, manifest)
  if (refusal !== null) fail("sequence", refusal)
  const clock = new Clock()
  const db = stageDatabase(basis.db, undefined, (from, to) => {
    const rid = rowIds.get(from)
    if (rid !== undefined) rowIds.set(to, rid)
  })
  try {
    const session = new ReplaySession(db, basis.state.catalog, rowIds, clock)
    const added = manifest.logSegments.slice(basis.state.manifest.logSegments.length)
    const from = basis.state.manifest.sequence
    const applied = await applySegments(source, manifest, added, from, session)
    session.finish()
    return {
      checkpoint: null,
      db,
      envelopes: applied,
      replayed: applied === 0 ? null : { from: from + 1, through: manifest.sequence },
      state: {
        catalog: session.catalog(),
        checkpointPages: basis.state.checkpointPages,
        manifest,
        manifestBytes: source.manifest,
      },
      stats: clock.stats("incremental", session),
    }
  } catch (error: unknown) {
    disposeDatabase(db)
    throw error
  }
}

/** Reads, verifies and applies `segments` in order after sequence `through`. */
async function applySegments(
  source: StructuredSource,
  manifest: StructuredManifest,
  segments: readonly string[],
  start: number,
  session: ReplaySession,
): Promise<number> {
  const clock = session.clock
  let through = start
  const texts = await clock.retrieve(source, segments.map(segmentPath))
  for (const [position, segment] of segments.entries()) {
    const text = texts[position]
    if (text === null || text === undefined) fail("sequence", `segment ${segment} is missing`)
    const envelope = clock.decode(() => parseEnvelope(text, `segment ${segment}`))
    if (segmentName(envelope.lastSequence) !== segment) {
      fail("sequence", `segment ${segment} holds lastSequence ${envelope.lastSequence}`)
    }
    if (envelope.firstSequence !== through + 1 || envelope.lastSequence < envelope.firstSequence) {
      fail(
        "sequence",
        `segment ${segment} covers ${envelope.firstSequence}..${envelope.lastSequence} after sequence ${through}`,
      )
    }
    clock.replay(() => {
      envelope.operations.forEach((operation, index) => {
        try {
          session.apply(operation)
        } catch (error: unknown) {
          if (error instanceof StructuredFormatError) {
            fail(error.category, `segment ${segment} operation ${index}: ${error.message}`)
          }
          throw error
        }
      })
    })
    session.operations += envelope.operations.length
    clock.envelopes += 1
    through = envelope.lastSequence
  }
  if (through !== manifest.sequence) {
    fail(
      "sequence",
      `the journal ends at sequence ${through}, the manifest at ${manifest.sequence}`,
    )
  }
  return segments.length
}

/** Loads and verifies the checkpoint `reference` names (SPEC.md §11); returns its pages. */
async function loadCheckpoint(
  source: StructuredSource,
  reference: NonNullable<StructuredManifest["journal"]["checkpoint"]>,
  session: ReplaySession,
  clock: Clock,
): Promise<ReadonlySet<string>> {
  const [headText] = await clock.retrieve(source, [CHECKPOINT_HEAD_PATH])
  if (headText === null || headText === undefined) {
    fail("sequence", "the manifest names a checkpoint that is missing")
  }
  if ((await clock.digest(() => sha256Digest(headText))) !== reference.digest) {
    fail("digest", "the checkpoint head bytes do not match the manifest digest")
  }
  const head = clock.decode(() => parseCheckpointHead(headText, "checkpoint head"))
  if (head.sequence !== reference.sequence || head.stateDigest !== reference.stateDigest) {
    fail("integrity", "the checkpoint head does not match its manifest entry")
  }
  const pageNames = head.tables.flatMap((table) => table.pages)
  const unique = [...new Set(pageNames)]
  const texts = await clock.retrieve(source, unique.map(checkpointPagePath))
  const pages = new Map<string, CheckpointPage>()
  for (const [position, hex] of unique.entries()) {
    const text = texts[position]
    if (text === null || text === undefined) fail("sequence", `checkpoint page ${hex} is missing`)
    if ((await clock.digest(() => sha256Digest(text))) !== `sha256:${hex}`) {
      fail("digest", `checkpoint page ${hex} bytes do not match its name`)
    }
    pages.set(
      hex,
      clock.decode(() => parseCheckpointPage(text, `checkpoint page ${hex}`)),
    )
  }
  clock.replay(() => session.hydrateCheckpoint(head, pages))
  const digest = await clock.digest(
    async () => await logicalStateDigest(logicalTables(session.db, session.catalog())),
  )
  if (digest !== head.stateDigest) {
    fail("digest", "the checkpoint state does not match its stateDigest")
  }
  return new Set(unique)
}

// ------------------------------------------------------------ engine state

type EngineColumn = { columnid: string }
type UniqueKey = { readonly hh: string | number; readonly onrightfn: (row: object) => unknown }
type EngineTable = {
  columns: EngineColumn[]
  data: Record<string, unknown>[]
  identities: Record<string, { value: number; step: number }>
  inddefs?: Record<string, { readonly rightfns: string; readonly hh: string | number }>
  indices: Record<string | number, Record<string, unknown[]>>
  uniqs: Record<string | number, Record<string, unknown>>
  pk?: UniqueKey & { readonly columns: readonly string[] }
  uk?: readonly UniqueKey[]
  dirty?: boolean
}

type MutableEntry = {
  schema: TableSchema
  indexes: IndexDefinition[]
  nextRid: number | null
}

type Row = Record<string, unknown>

class Clock {
  retrievalMs = 0
  decodeMs = 0
  replayMs = 0
  indexMs = 0
  digestMs = 0
  bytes = 0
  envelopes = 0
  checkpointRows = 0

  async retrieve(
    source: StructuredSource,
    paths: readonly string[],
  ): Promise<readonly (string | null)[]> {
    if (paths.length === 0) return []
    const started = performance.now()
    const texts = await source.readFiles(paths)
    this.retrievalMs += performance.now() - started
    if (texts.length !== paths.length) {
      throw new Error(`the store returned ${texts.length} files for ${paths.length} paths`)
    }
    for (const text of texts) this.bytes += text?.length ?? 0
    return texts
  }

  decode<T>(work: () => T): T {
    const started = performance.now()
    try {
      return work()
    } finally {
      this.decodeMs += performance.now() - started
    }
  }

  replay(work: () => void): void {
    const started = performance.now()
    try {
      work()
    } finally {
      this.replayMs += performance.now() - started
    }
  }

  index(work: () => void): void {
    const started = performance.now()
    try {
      work()
    } finally {
      this.indexMs += performance.now() - started
    }
  }

  async digest<T>(work: () => Promise<T>): Promise<T> {
    const started = performance.now()
    try {
      return await work()
    } finally {
      this.digestMs += performance.now() - started
    }
  }

  stats(mode: "full" | "incremental", session: ReplaySession): StructuredReplayStats {
    return {
      bytes: this.bytes,
      checkpointRows: session.checkpointRows,
      decodeMs: this.decodeMs,
      digestMs: this.digestMs,
      envelopes: session.envelopes,
      indexMs: this.indexMs,
      mode,
      operations: session.operations,
      replayMs: this.replayMs,
      retrievalMs: this.retrievalMs,
    }
  }
}

/**
 * The state being built: the engine database, its structured catalog and,
 * per table, lazily built row-id lookups, rows removed since the last
 * compaction, and whether rows changed (so the non-unique indexes are
 * rebuilt at the end).
 */
class ReplaySession {
  readonly db: AlaSqlDatabase
  readonly clock: Clock
  readonly #catalog: Map<string, MutableEntry>
  readonly #rowIds: RowIds
  readonly #byRid = new Map<string, Map<number, Row>>()
  readonly #removed = new Map<string, Set<Row>>()
  readonly #touched = new Set<string>()
  operations = 0
  checkpointRows = 0

  constructor(db: AlaSqlDatabase, catalog: StructuredCatalog, rowIds: RowIds, clock: Clock) {
    this.db = db
    this.clock = clock
    this.#rowIds = rowIds
    this.#catalog = new Map(
      [...catalog].map(([name, entry]) => [
        name,
        { indexes: [...entry.indexes], nextRid: entry.nextRid, schema: entry.schema },
      ]),
    )
  }

  get envelopes(): number {
    return this.clock.envelopes
  }

  catalog(): StructuredCatalog {
    return new Map(
      [...this.#catalog].map(([name, entry]) => [
        name,
        { indexes: [...entry.indexes], nextRid: entry.nextRid, schema: entry.schema },
      ]),
    )
  }

  #tables(): Record<string, EngineTable> {
    return this.db.tables as unknown as Record<string, EngineTable>
  }

  #entry(name: string): MutableEntry {
    const entry = this.#catalog.get(name)
    if (entry === undefined || !Object.hasOwn(this.db.tables, name)) {
      fail("integrity", `table ${name} does not exist`)
    }
    return entry
  }

  #engine(name: string): EngineTable {
    return this.#tables()[name] as EngineTable
  }

  apply(operation: StructuredOperation): void {
    switch (operation.op) {
      case "insert":
        this.#insert(operation.table, operation.row, operation.rid ?? null)
        return
      case "update":
        this.#update(operation)
        return
      case "delete":
        this.#delete(operation)
        return
      case "createTable":
        this.#createTable(operation.table, operation.schema)
        return
      case "dropTable":
        this.#dropTable(operation.table, operation.rowCount)
        return
      case "addColumn":
        this.#addColumn(operation.table, operation.column)
        return
      case "createIndex":
        this.#createIndex(operation.table, operation.index)
        return
      case "setIdentity": {
        const entry = this.#entry(operation.table)
        const identity = entry.schema.identity
        const counter = this.#engine(operation.table).identities[operation.column]
        if (identity === null || identity.column !== operation.column || counter === undefined) {
          fail("integrity", `table ${operation.table} has no identity ${operation.column}`)
        }
        counter.value = operation.next
        return
      }
      default:
        fail(
          "unknownOperation",
          `operation ${JSON.stringify((operation as { op?: unknown }).op)} is not implemented`,
        )
    }
  }

  // ------------------------------------------------------------ rows

  #newRow(name: string, entry: MutableEntry, values: EncodedRow): Row {
    const columns = entry.schema.columns
    const names = Object.keys(values)
    if (
      names.length !== columns.length ||
      !columns.every((column) => Object.hasOwn(values, column.name))
    ) {
      fail("integrity", `a row of ${name} does not hold exactly its columns`)
    }
    const row: Row = {}
    for (const column of columns) {
      const value = values[column.name] as EncodedValue
      if (value === null) {
        if (column.notNull || entry.schema.primaryKey.includes(column.name)) {
          fail("integrity", `${name}.${column.name} is NULL`)
        }
        continue
      }
      row[column.name] = decodeValue(value)
    }
    return row
  }

  #insert(name: string, values: EncodedRow, rid: number | null): void {
    const entry = this.#entry(name)
    const table = this.#engine(name)
    const keyless = entry.schema.primaryKey.length === 0
    if (keyless !== (rid !== null)) {
      fail("integrity", `rows of ${name} are addressed by ${keyless ? "rid" : "key"}`)
    }
    const row = this.#newRow(name, entry, values)
    this.#claimAddresses(name, table, row)
    if (rid !== null) {
      const rids = this.#rids(name)
      if (rids.has(rid) || rid < (entry.nextRid ?? 1)) fail("integrity", `rid ${rid} is not new`)
      entry.nextRid = rid + 1
      rids.set(rid, row)
      this.#rowIds.set(row, rid)
    }
    table.data.push(row)
    this.#touched.add(name)
  }

  /** Rows checkpoint pages hold, in physical order (SPEC.md §11). */
  #hydrate(name: string, items: CheckpointRowItem[]): void {
    const entry = this.#entry(name)
    const table = this.#engine(name)
    const keyless = entry.schema.primaryKey.length === 0
    const rids = keyless ? this.#rids(name) : null
    for (const item of items) {
      const rid = item.rid ?? null
      if (keyless !== (rid !== null)) {
        fail("integrity", `checkpoint rows of ${name} are addressed by ${keyless ? "rid" : "key"}`)
      }
      const row = this.#newRow(name, entry, item.row)
      this.#claimAddresses(name, table, row)
      if (rids !== null && rid !== null) {
        if (rids.has(rid)) fail("integrity", `checkpoint rid ${rid} of ${name} is not unique`)
        rids.set(rid, row)
        this.#rowIds.set(row, rid)
      }
      table.data.push(row)
    }
    this.checkpointRows += items.length
    this.#touched.add(name)
  }

  /**
   * Registers `row` in the engine's key and unique indexes. An occupied
   * address is a duplicate identity when the occupant has the same key
   * under value equality, and otherwise a collision of distinct values in
   * the engine's string-joined index keys (PG-9); both are refused.
   */
  #claimAddresses(name: string, table: EngineTable, row: Row): void {
    const keys = uniqueKeys(table)
    const addresses = keys.map((key) => String(key.onrightfn(row)))
    keys.forEach((key, position) => {
      const address = addresses[position] as string
      const slot = table.uniqs[key.hh] as Record<string, unknown>
      const occupant = slot[address]
      if (occupant !== undefined) {
        const primary = key === table.pk
        if (primary && sameKey(table, occupant as Row, row)) {
          fail("integrity", `${name} already holds key ${describeKey(table, row)}`)
        }
        fail(
          "integrity",
          `${name} ${primary ? `key ${describeKey(table, row)}` : "unique value"} collides in the engine's index with an existing row (PG-9)`,
        )
      }
    })
    keys.forEach((key, position) => {
      ;(table.uniqs[key.hh] as Record<string, unknown>)[addresses[position] as string] = row
    })
  }

  #releaseAddresses(table: EngineTable, row: Row): void {
    for (const key of uniqueKeys(table)) {
      const slot = table.uniqs[key.hh] as Record<string, unknown>
      const address = String(key.onrightfn(row))
      if (slot[address] === row) delete slot[address]
    }
  }

  #rids(name: string): Map<number, Row> {
    let rids = this.#byRid.get(name)
    if (rids === undefined) {
      rids = new Map()
      const removed = this.#removed.get(name)
      for (const row of this.#engine(name).data) {
        if (removed?.has(row) === true) continue
        const rid = this.#rowIds.get(row)
        if (rid === undefined) fail("integrity", `a row of ${name} has no row id`)
        rids.set(rid, row)
      }
      this.#byRid.set(name, rids)
    }
    return rids
  }

  #locate(
    name: string,
    entry: MutableEntry,
    table: EngineTable,
    address: { readonly key?: readonly EncodedValue[]; readonly rid?: number },
  ): Row {
    const primaryKey = entry.schema.primaryKey
    if (primaryKey.length === 0) {
      if (address.rid === undefined) fail("integrity", `rows of ${name} are addressed by rid`)
      const row = this.#rids(name).get(address.rid)
      if (row === undefined) fail("integrity", `${name} has no row with rid ${address.rid}`)
      return row
    }
    const key = address.key
    if (key === undefined || key.length !== primaryKey.length) {
      fail("integrity", `rows of ${name} are addressed by a key of ${primaryKey.length} values`)
    }
    const probe: Row = {}
    primaryKey.forEach((column, position) => {
      probe[column] = decodeValue(key[position] as EncodedValue)
    })
    const pk = table.pk as NonNullable<EngineTable["pk"]>
    const row = (table.uniqs[pk.hh] as Record<string, unknown>)[String(pk.onrightfn(probe))] as
      | Row
      | undefined
    if (
      row === undefined ||
      !primaryKey.every((column, position) =>
        sameValue(encodeValue(row[column]), key[position] as EncodedValue),
      )
    ) {
      fail("integrity", `${name} has no row with key ${canonicalJson(key)}`)
    }
    return row
  }

  #assertMatches(name: string, entry: MutableEntry, row: Row, before: EncodedRow): void {
    for (const [column, value] of Object.entries(before)) {
      if (!entry.schema.columns.some((known) => known.name === column)) {
        fail("integrity", `${name} has no column ${column}`)
      }
      if (!sameValue(encodeValue(row[column]), value)) {
        fail(
          "integrity",
          `${name}.${column} is ${canonicalJson(encodeValue(row[column]))}, not ${canonicalJson(value)} (before-image)`,
        )
      }
    }
  }

  #update(operation: Extract<StructuredOperation, { op: "update" }>): void {
    const name = operation.table
    const entry = this.#entry(name)
    const table = this.#engine(name)
    const row = this.#locate(name, entry, table, operation)
    const changed = Object.keys(operation.after)
    if (
      canonicalJson(Object.keys(operation.before).sort()) !== canonicalJson([...changed].sort())
    ) {
      fail("integrity", "update before and after name different columns")
    }
    this.#assertMatches(name, entry, row, operation.before)
    if (
      changed.every((column) =>
        sameValue(
          operation.before[column] as EncodedValue,
          operation.after[column] as EncodedValue,
        ),
      )
    ) {
      fail("integrity", "update changes nothing")
    }
    const next: Row = { ...row }
    for (const column of changed) {
      const value = operation.after[column] as EncodedValue
      const definition = entry.schema.columns.find((known) => known.name === column)
      if (
        value === null &&
        (definition?.notNull === true || entry.schema.primaryKey.includes(column))
      ) {
        fail("integrity", `${name}.${column} would be NULL`)
      }
      next[column] = value === null ? undefined : decodeValue(value)
    }
    // Move the row's index addresses: a new key or unique value held by
    // another row is refused (the whole replay is then discarded). The row
    // changes in place, so its identity (row id, index entries) is kept.
    this.#releaseAddresses(table, row)
    this.#claimAddresses(name, table, next)
    this.#releaseAddresses(table, next)
    for (const column of changed) row[column] = next[column]
    this.#claimAddresses(name, table, row)
    this.#touched.add(name)
  }

  #delete(operation: Extract<StructuredOperation, { op: "delete" }>): void {
    const name = operation.table
    const entry = this.#entry(name)
    const table = this.#engine(name)
    const row = this.#locate(name, entry, table, operation)
    if (
      Object.keys(operation.before).length !== entry.schema.columns.length ||
      !entry.schema.columns.every((column) => Object.hasOwn(operation.before, column.name))
    ) {
      fail("integrity", "a delete before-image is not the full row")
    }
    this.#assertMatches(name, entry, row, operation.before)
    this.#releaseAddresses(table, row)
    let removed = this.#removed.get(name)
    if (removed === undefined) {
      removed = new Set()
      this.#removed.set(name, removed)
    }
    removed.add(row)
    if (entry.schema.primaryKey.length === 0) {
      this.#rids(name).delete(this.#rowIds.get(row) as number)
    }
    this.#touched.add(name)
  }

  /** Removes deleted rows from the engine's row arrays, keeping physical order. */
  #compact(): void {
    for (const [name, removed] of this.#removed) {
      const table = this.#tables()[name]
      if (table !== undefined && removed.size > 0) {
        const data = table.data
        let kept = 0
        for (const row of data) {
          if (!removed.has(row)) data[kept++] = row
        }
        data.length = kept
      }
    }
    this.#removed.clear()
  }

  // ---------------------------------------------------------- schema

  /**
   * Runs one generated schema statement through the trusted schema path and
   * requires the capture planner to record exactly `expected`.
   */
  #schemaStatement(sql: string, expected: StructuredOperation): void {
    this.#compact()
    const refuse = (reason: string): never =>
      fail(
        "integrity",
        `the recorded ${expected.op} of ${expected.table} cannot be materialized exactly: ${reason}`,
      )
    const kind = classifyStatement(sql)
    if (kind.kind !== "write" || !kind.schema) {
      refuse(kind.kind === "unsupported" ? kind.reason : "it is not a schema write")
    }
    if (databaseQualifier(sql) !== null) refuse("it names another database")
    const capture = new StructuredCapture(this.db, this.catalog(), this.#rowIds)
    try {
      capture.execute(sql, sql)
    } catch (error: unknown) {
      refuse(error instanceof Error ? error.message : String(error))
    } finally {
      capture.release()
    }
    const recorded = capture.operations
    if (recorded.length !== 1 || canonicalJson(recorded[0]) !== canonicalJson(expected)) {
      refuse(`the engine read it as ${recorded.map((operation) => operation.op).join(", ")}`)
    }
  }

  #assertNewTableName(name: string): void {
    const folded = name.toLowerCase()
    if (RESERVED_TABLE_NAMES.has(folded)) fail("integrity", `table name ${name} is reserved`)
    for (const existing of this.#catalog.keys()) {
      if (existing.toLowerCase() === folded) {
        fail("integrity", `table ${name} collides with table ${existing} ignoring ASCII case`)
      }
    }
    if (Object.hasOwn(this.db.tables, name)) fail("integrity", `table ${name} exists`)
  }

  #createTable(name: string, schema: TableSchema): void {
    this.#assertNewTableName(name)
    assertSchema(name, schema)
    for (const foreignKey of schema.foreignKeys) {
      if (foreignKey.references.table !== name && !this.#catalog.has(foreignKey.references.table)) {
        fail(
          "integrity",
          `table ${name} references table ${foreignKey.references.table}, which does not exist`,
        )
      }
    }
    this.#schemaStatement(createTableSql(name, schema), { op: "createTable", schema, table: name })
    this.#catalog.set(name, {
      indexes: [],
      nextRid: schema.primaryKey.length === 0 ? 1 : null,
      schema,
    })
    this.#byRid.delete(name)
  }

  #dropTable(name: string, rowCount: number): void {
    this.#entry(name)
    const live = this.#engine(name).data.length - (this.#removed.get(name)?.size ?? 0)
    if (live !== rowCount)
      fail("integrity", `dropTable ${name} records ${rowCount} rows, not ${live}`)
    for (const [other, table] of this.#catalog) {
      if (
        other !== name &&
        table.schema.foreignKeys.some((foreignKey) => foreignKey.references.table === name)
      ) {
        fail("integrity", `table ${name} is referenced by table ${other}`)
      }
    }
    this.#schemaStatement(`DROP TABLE ${quote(name)}`, { op: "dropTable", rowCount, table: name })
    this.#catalog.delete(name)
    this.#byRid.delete(name)
    this.#touched.delete(name)
  }

  #addColumn(
    name: string,
    column: { readonly name: string; readonly type: string | null; readonly notNull: false },
  ): void {
    const entry = this.#entry(name)
    if (entry.schema.columns.some((existing) => existing.name === column.name)) {
      fail("integrity", `column ${name}.${column.name} exists`)
    }
    const definition = { name: column.name, notNull: false as const, type: column.type }
    this.#schemaStatement(
      `ALTER TABLE ${quote(name)} ADD COLUMN ${quote(column.name)}${column.type === null ? "" : ` ${column.type}`}`,
      { column: definition, op: "addColumn", table: name },
    )
    entry.schema = { ...entry.schema, columns: [...entry.schema.columns, definition] }
  }

  #createIndex(name: string, index: IndexDefinition): void {
    const entry = this.#entry(name)
    if (entry.indexes.some((existing) => existing.name === index.name)) {
      fail("integrity", `index ${index.name} exists on ${name}`)
    }
    if (
      !index.columns.every((column) => entry.schema.columns.some((known) => known.name === column))
    ) {
      fail("integrity", `index ${index.name} names an unknown column`)
    }
    this.#schemaStatement(createIndexSql(name, index), { index, op: "createIndex", table: name })
    entry.indexes.push(index)
  }

  /** Materializes a verified checkpoint head and its pages (SPEC.md §11). */
  hydrateCheckpoint(head: CheckpointHead, pages: ReadonlyMap<string, CheckpointPage>): void {
    const names = new Set<string>()
    for (const table of head.tables) {
      if (names.has(table.name)) fail("integrity", `the checkpoint lists table ${table.name} twice`)
      names.add(table.name)
    }
    for (const table of creationOrder(head.tables)) {
      this.#createTable(table.name, table.schema)
      for (const index of table.indexes) this.#createIndex(table.name, index)
      const entry = this.#entry(table.name)
      const keyless = table.schema.primaryKey.length === 0
      if ((table.identityNext === null) !== (table.schema.identity === null)) {
        fail(
          "integrity",
          `the checkpoint identity counter of ${table.name} does not match its schema`,
        )
      }
      if ((table.nextRid === null) === keyless) {
        fail("integrity", `the checkpoint nextRid of ${table.name} does not match its key`)
      }
      for (const hex of table.pages) {
        const page = pages.get(hex) as CheckpointPage
        this.#hydrate(table.name, page.rows as CheckpointRowItem[])
      }
      const engine = this.#engine(table.name)
      if (engine.data.length !== table.rowCount) {
        fail(
          "integrity",
          `checkpoint table ${table.name} holds ${engine.data.length} rows, not ${table.rowCount}`,
        )
      }
      if (table.schema.identity !== null) {
        const counter = engine.identities[table.schema.identity.column]
        if (counter === undefined) fail("integrity", `table ${table.name} has no identity counter`)
        counter.value = table.identityNext as number
      }
      if (keyless) {
        const next = table.nextRid as number
        for (const rid of this.#rids(table.name).keys()) {
          if (rid >= next)
            fail("integrity", `checkpoint nextRid of ${table.name} is not past rid ${rid}`)
        }
        entry.nextRid = next
      }
    }
  }

  /** Compaction and the engine's non-unique indexes of every table whose rows changed. */
  finish(): void {
    this.clock.index(() => {
      this.#compact()
      for (const name of this.#touched) {
        const table = this.#tables()[name]
        if (table === undefined) continue
        for (const definition of Object.values(table.inddefs ?? {})) {
          const address = new Function("r,params,alasql", `return ${definition.rightfns}`) as (
            row: Row,
            params: unknown,
            engine: unknown,
          ) => unknown
          const index: Record<string, unknown[]> = {}
          for (const row of table.data) {
            const key = String(address(row, {}, alasql))
            const bucket = index[key]
            if (bucket === undefined) index[key] = [row]
            else bucket.push(row)
          }
          table.indices[definition.hh] = index
        }
        // As after the engine's own row changes: joins do not reuse a cached index.
        table.dirty = true
      }
      this.#touched.clear()
      this.#byRid.clear()
    })
  }
}

type CheckpointRowItem = { readonly row: EncodedRow; readonly rid?: number }

function uniqueKeys(table: EngineTable): readonly UniqueKey[] {
  return table.pk === undefined ? (table.uk ?? []) : [table.pk, ...(table.uk ?? [])]
}

function sameKey(table: EngineTable, left: Row, right: Row): boolean {
  return (table.pk?.columns ?? []).every((column) =>
    sameValue(encodeValue(left[column]), encodeValue(right[column])),
  )
}

function describeKey(table: EngineTable, row: Row): string {
  return canonicalJson((table.pk?.columns ?? []).map((column) => encodeValue(row[column])))
}

/** The engine value of a format version 1 cell (SPEC.md §5); NULL is `undefined`, as AlaSQL stores it. */
function decodeValue(value: EncodedValue): unknown {
  if (value === null) return undefined
  if (typeof value === "object") {
    switch (value.$float) {
      case "-0":
        return -0
      case "Infinity":
        return Number.POSITIVE_INFINITY
      case "-Infinity":
        return Number.NEGATIVE_INFINITY
      default:
        return Number.NaN
    }
  }
  return value
}

/** SPEC.md §8 `createTable` preconditions that do not depend on other tables. */
function assertSchema(name: string, schema: TableSchema): void {
  const names = new Set(schema.columns.map((column) => column.name))
  if (names.size !== schema.columns.length)
    fail("integrity", `table ${name} has a duplicate column`)
  if (names.has("__proto__")) fail("integrity", `table ${name} has a column named __proto__`)
  const known = (list: readonly string[]) =>
    list.length > 0 && list.every((column) => names.has(column))
  const primaryKey = schema.primaryKey
  if (
    (primaryKey.length > 0 && !known(primaryKey)) ||
    new Set(primaryKey).size !== primaryKey.length ||
    !schema.uniques.every(known) ||
    !schema.foreignKeys.every(
      (foreignKey) =>
        known(foreignKey.columns) &&
        foreignKey.columns.length === foreignKey.references.columns.length,
    ) ||
    (schema.identity !== null && !names.has(schema.identity.column))
  ) {
    fail("integrity", `table ${name} names an unknown column`)
  }
}

/** Tables in an order where every referenced table is created first (checkpoints, migration). */
export function creationOrder<
  T extends { readonly name: string; readonly schema: Pick<TableSchema, "foreignKeys"> },
>(tables: readonly T[]): readonly T[] {
  const byName = new Map(tables.map((table) => [table.name, table]))
  const ordered: T[] = []
  const state = new Map<string, "visiting" | "done">()
  const visit = (table: T) => {
    const seen = state.get(table.name)
    if (seen === "done") return
    if (seen === "visiting")
      fail("integrity", `the checkpoint's foreign keys form a cycle at ${table.name}`)
    state.set(table.name, "visiting")
    for (const foreignKey of table.schema.foreignKeys) {
      const referenced = byName.get(foreignKey.references.table)
      if (referenced !== undefined && referenced !== table) visit(referenced)
    }
    state.set(table.name, "done")
    ordered.push(table)
  }
  tables.forEach(visit)
  return ordered
}

export function quote(identifier: string): string {
  // Portable identifiers (SPEC.md §4) never contain a backtick.
  return `\`${identifier}\``
}

export function columnList(columns: readonly string[]): string {
  return columns.map(quote).join(", ")
}

/** `CREATE TABLE` for a recorded definition; see `ReplaySession.#schemaStatement`. */
export function createTableSql(name: string, schema: TableSchema): string {
  const parts = schema.columns.map((column) => {
    const clauses = [quote(column.name)]
    if (column.type !== null) clauses.push(column.type)
    if (column.notNull) clauses.push("NOT NULL")
    if (column.default !== undefined) clauses.push(`DEFAULT ${literal(column.default)}`)
    if (schema.identity?.column === column.name) {
      clauses.push(
        `IDENTITY(${numberLiteral(schema.identity.seed)},${numberLiteral(schema.identity.step)})`,
      )
    }
    return clauses.join(" ")
  })
  if (schema.primaryKey.length > 0) parts.push(`PRIMARY KEY (${columnList(schema.primaryKey)})`)
  for (const unique of schema.uniques) parts.push(`UNIQUE (${columnList(unique)})`)
  for (const check of schema.checks) parts.push(`CHECK (${check})`)
  for (const foreignKey of schema.foreignKeys) {
    parts.push(
      `FOREIGN KEY (${columnList(foreignKey.columns)}) REFERENCES ${quote(foreignKey.references.table)} (${columnList(foreignKey.references.columns)})`,
    )
  }
  return `CREATE TABLE ${quote(name)} (${parts.join(", ")})`
}

export function createIndexSql(table: string, index: IndexDefinition): string {
  return `CREATE ${index.unique ? "UNIQUE " : ""}INDEX ${quote(index.name)} ON ${quote(table)} (${columnList(index.columns)})`
}

function literal(value: EncodedValue): string {
  if (value === null) return "NULL"
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE"
  if (typeof value === "string") return `'${value.replaceAll("'", "''")}'`
  if (typeof value === "number") return numberLiteral(value)
  return fail("integrity", `a ${value.$float} default cannot be declared`)
}

/** A plain decimal literal (AlaSQL parses no exponent form) for a finite number. */
export function numberLiteral(value: number): string {
  if (!Number.isFinite(value) || Object.is(value, -0)) {
    fail("integrity", `${value} cannot be declared`)
  }
  const text = String(value)
  const match = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(text)
  if (match === null) return text
  const [, sign, whole, fraction = "", exponentText] = match as unknown as [
    string,
    string,
    string,
    string | undefined,
    string,
  ]
  const digits = `${whole}${fraction}`
  const point = whole.length + Number(exponentText)
  if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`
  if (point >= digits.length) return `${sign}${digits}${"0".repeat(point - digits.length)}`
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`
}
