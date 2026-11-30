import type { GitDbStructuredFile, GitDbStructuredPublication } from "../../storage/store.js"
import type { GitDbManifest, VisibleDatabaseSnapshot } from "../../types.js"
import { segmentId } from "../../types.js"
import type { AlaSqlDatabase } from "../database.js"
import {
  createDatabase,
  disposeDatabase,
  schemaStatements,
  structuredVisibleSnapshot,
} from "../database.js"
import { type RowIds, StructuredCapture, type StructuredCatalog } from "./capture.js"
import {
  CHECKPOINT_HEAD_PATH,
  type CheckpointHead,
  type CheckpointPage,
  type CheckpointTable,
  canonicalJson,
  checkpointPagePath,
  compareUtf8,
  type EncodedRow,
  type EncodedValue,
  encodeValue,
  FORMAT_VERSION,
  initialManifest,
  JOURNAL_FORMAT,
  type LogicalTableInput,
  logicalStateDigest,
  type StructuredManifest,
  type StructuredOperation,
  segmentName,
  segmentPath,
  sha256Digest,
  sha256Hex,
  type TransactionEnvelope,
} from "./format.js"

/** Rows per checkpoint page; page boundaries are the writer's choice (SPEC.md §11). */
export const CHECKPOINT_PAGE_ROWS = 1000

/**
 * What a structured-journal engine keeps about its committed state besides
 * the materialized rows: the stored manifest (bytes and value), the catalog
 * the rows are described by, and the pages of the current checkpoint (so a
 * newer checkpoint can retire the pages it no longer lists).
 */
export type StructuredJournalState = {
  readonly manifest: StructuredManifest
  readonly manifestBytes: string
  readonly catalog: StructuredCatalog
  readonly checkpointPages: ReadonlySet<string>
}

export function emptyStructuredState(manifest: StructuredManifest): StructuredJournalState {
  return {
    catalog: new Map(),
    checkpointPages: new Set(),
    manifest,
    manifestBytes: canonicalJson(manifest),
  }
}

export function initialStructuredState(now = new Date().toISOString()): StructuredJournalState {
  return emptyStructuredState(initialManifest(now))
}

/** The initialization publication: the version 3 manifest alone (SPEC.md §14). */
export function initializationPublication(
  state: StructuredJournalState,
): GitDbStructuredPublication {
  return { expectedSequence: null, files: [], manifest: state.manifestBytes }
}

/**
 * The journal position of a structured manifest, in the shape the engine and
 * revision bookkeeping use for sequences and listed segments. It is never
 * stored or parsed as a SQL manifest: structured stores write only the
 * canonical version 3 bytes (`StructuredJournalState.manifestBytes`).
 */
export function journalPosition(manifest: StructuredManifest): GitDbManifest {
  return {
    createdAt: manifest.createdAt,
    logSegments: manifest.logSegments.map(segmentId),
    metadata: { storageEngine: "gitdb" },
    sequence: manifest.sequence,
    updatedAt: manifest.updatedAt,
    version: 2,
  }
}

export type PreparedStructuredPublication = {
  readonly publication: GitDbStructuredPublication
  readonly state: StructuredJournalState
  readonly envelope: TransactionEnvelope
  readonly envelopeBytes: string
  /** The due visible snapshot, also carried by `publication` when the store publishes it. */
  readonly visibleSnapshot: VisibleDatabaseSnapshot
  readonly checkpoint: boolean
}

/**
 * One logical transaction as one publication (SPEC.md §9): its envelope
 * (sequences `base+1 … base+writeCalls`, stored once as segment
 * `lastSequence`), the manifest that lists it, and, when the snapshot policy
 * makes one due, a checkpoint of the staged state at `lastSequence` (then the
 * manifest lists no segment) together with the visible snapshot.
 */
export async function prepareStructuredPublication(input: {
  readonly state: StructuredJournalState
  readonly db: AlaSqlDatabase
  readonly catalog: StructuredCatalog
  readonly rowIds: RowIds
  readonly operations: readonly StructuredOperation[]
  readonly writeCalls: number
  readonly checkpointDue: boolean
  readonly publishesVisibleSnapshot: boolean
  readonly group?: { readonly id: string }
  readonly now?: string
}): Promise<PreparedStructuredPublication> {
  const { state, writeCalls } = input
  if (!Number.isSafeInteger(writeCalls) || writeCalls < 1) {
    throw new Error("a structured publication holds at least one write call")
  }
  const now = input.now ?? new Date().toISOString()
  const base = state.manifest.sequence
  const lastSequence = base + writeCalls
  const envelope: TransactionEnvelope = {
    committedAt: now,
    firstSequence: base + 1,
    format: JOURNAL_FORMAT,
    formatVersion: FORMAT_VERSION,
    id: randomHex32(),
    kind: "transaction",
    lastSequence,
    operations: input.operations,
    ...(input.group === undefined ? {} : { group: { id: input.group.id } }),
  }
  const envelopeBytes = canonicalJson(envelope)
  const segment = segmentName(lastSequence)
  const files: GitDbStructuredFile[] = [{ content: envelopeBytes, path: segmentPath(segment) }]
  let journal = state.manifest.journal
  let logSegments = [...state.manifest.logSegments, segment]
  let checkpointPages = state.checkpointPages
  const removals: string[] = []
  if (input.checkpointDue) {
    const checkpoint = await buildCheckpoint(input.db, input.catalog, input.rowIds, lastSequence)
    files.push({ content: checkpoint.headBytes, path: CHECKPOINT_HEAD_PATH })
    for (const [hex, content] of checkpoint.pages) {
      if (!state.checkpointPages.has(hex)) files.push({ content, path: checkpointPagePath(hex) })
    }
    for (const hex of state.checkpointPages) {
      if (!checkpoint.pages.has(hex)) removals.push(checkpointPagePath(hex))
    }
    checkpointPages = new Set(checkpoint.pages.keys())
    journal = {
      ...journal,
      checkpoint: {
        digest: await sha256Digest(checkpoint.headBytes),
        sequence: lastSequence,
        stateDigest: checkpoint.stateDigest,
      },
    }
    // M2: with a checkpoint at the manifest sequence, no segment is listed.
    logSegments = []
  }
  const manifest: StructuredManifest = {
    ...state.manifest,
    journal,
    logSegments,
    sequence: lastSequence,
    updatedAt: now,
  }
  const manifestBytes = canonicalJson(manifest)
  const visibleSnapshot = structuredVisibleSnapshot(input.db, lastSequence)
  const publishSnapshot = input.checkpointDue && input.publishesVisibleSnapshot
  return {
    checkpoint: input.checkpointDue,
    envelope,
    envelopeBytes,
    publication: {
      expectedSequence: base,
      files,
      manifest: manifestBytes,
      ...(removals.length === 0 ? {} : { removals }),
      ...(publishSnapshot ? { visibleSnapshot } : {}),
      ...(input.group === undefined ? {} : { transaction: { id: input.group.id } }),
    },
    state: { catalog: input.catalog, checkpointPages, manifest, manifestBytes },
    visibleSnapshot,
  }
}

/** The publication that creates a structured database together with its first transaction. */
export function asCreation(prepared: PreparedStructuredPublication): PreparedStructuredPublication {
  return { ...prepared, publication: { ...prepared.publication, expectedSequence: null } }
}

type BuiltCheckpoint = {
  readonly headBytes: string
  readonly pages: ReadonlyMap<string, string>
  readonly stateDigest: string
}

/** A complete typed checkpoint of `db` at `sequence` (SPEC.md §11). */
export async function buildCheckpoint(
  db: AlaSqlDatabase,
  catalog: StructuredCatalog,
  rowIds: RowIds,
  sequence: number,
): Promise<BuiltCheckpoint> {
  const pages = new Map<string, string>()
  const tables: CheckpointTable[] = []
  const logical = logicalTables(db, catalog)
  const engine = db.tables as unknown as Record<string, { data: Record<string, unknown>[] }>
  for (const [name, entry] of sortedCatalog(catalog)) {
    const keyless = entry.schema.primaryKey.length === 0
    const rows = engine[name]?.data ?? []
    const columns = entry.schema.columns.map((column) => column.name)
    const names: string[] = []
    for (let start = 0; start < rows.length; start += CHECKPOINT_PAGE_ROWS) {
      const items = rows.slice(start, start + CHECKPOINT_PAGE_ROWS).map((row) => {
        const encoded = encodeRow(columns, row)
        if (!keyless) return { row: encoded }
        const rid = rowIds.get(row)
        if (rid === undefined) throw new Error(`a row of ${name} has no row id`)
        return { rid, row: encoded }
      })
      const page: CheckpointPage = {
        format: JOURNAL_FORMAT,
        formatVersion: FORMAT_VERSION,
        kind: "checkpointPage",
        rows: items,
      }
      const bytes = canonicalJson(page)
      const hex = await sha256Hex(bytes)
      pages.set(hex, bytes)
      names.push(hex)
    }
    const logicalTable = logical.find((table) => table.name === name) as LogicalTableInput
    tables.push({
      identityNext: logicalTable.identityNext,
      indexes: entry.indexes,
      name,
      nextRid: keyless ? entry.nextRid : null,
      pages: names,
      rowCount: rows.length,
      schema: entry.schema,
    })
  }
  const stateDigest = await logicalStateDigest(logical)
  const head: CheckpointHead = {
    format: JOURNAL_FORMAT,
    formatVersion: FORMAT_VERSION,
    kind: "checkpoint",
    sequence,
    stateDigest,
    tables,
  }
  return { headBytes: canonicalJson(head), pages, stateDigest }
}

/** The logical-state tables (SPEC.md §13) of a database described by `catalog`. */
export function logicalTables(db: AlaSqlDatabase, catalog: StructuredCatalog): LogicalTableInput[] {
  const engine = db.tables as unknown as Record<
    string,
    { data: Record<string, unknown>[]; identities: Record<string, { value: number }> }
  >
  return sortedCatalog(catalog).map(([name, entry]) => {
    const table = engine[name]
    const columns = entry.schema.columns.map((column) => column.name)
    const identity = entry.schema.identity
    return {
      identityNext: identity === null ? null : (table?.identities[identity.column]?.value ?? null),
      indexes: entry.indexes,
      name,
      rows: (table?.data ?? []).map((row) => {
        const encoded = encodeRow(columns, row)
        return columns.map((column) => encoded[column] ?? null)
      }),
      schema: entry.schema,
    }
  })
}

function sortedCatalog(catalog: StructuredCatalog) {
  return [...catalog].sort(([left], [right]) => compareUtf8(left, right))
}

function encodeRow(columns: readonly string[], row: Record<string, unknown>): EncodedRow {
  const encoded: Record<string, EncodedValue> = Object.create(null)
  for (const column of columns) encoded[column] = encodeValue(row[column])
  return encoded
}

function randomHex32(): string {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  let hex = ""
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0")
  return hex
}

/**
 * The structured catalog a SQL-mode database's schema statements describe
 * (SPEC.md §13: "for a SQL-mode database, the logical state is extracted from
 * the materialized schema and rows the same way"). The statements are run
 * through the capture on an empty scratch database, so the schema is read
 * exactly as structured capture reads it; a statement outside the supported
 * subset throws. Meaningful for a state built by journal replay or writes,
 * not for one restored from a visible snapshot (which has only STRING
 * columns and no keys).
 */
export function catalogOfSqlDatabase(db: AlaSqlDatabase): StructuredCatalog {
  const scratch = createDatabase()
  const capture = new StructuredCapture(scratch, new Map(), new WeakMap())
  try {
    for (const statement of schemaStatements(db)) capture.execute(statement, statement)
    return capture.catalog()
  } finally {
    capture.release()
    disposeDatabase(scratch)
  }
}
