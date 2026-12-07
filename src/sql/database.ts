import alasql from "alasql"
import { z } from "zod"
import { GitDbStorageError, SqlExecutionError } from "../errors.js"
import type {
  JsonPrimitive,
  VisibleDatabaseSnapshot,
  VisibleSnapshotIdentityState,
  VisibleSnapshotSqlCheckpoint,
} from "../types.js"

export type AlaSqlDatabase = InstanceType<typeof alasql.Database>

const AlaSqlColumnSchema = z.object({
  columnid: z.string().min(1),
})

const AlaSqlTableSchema = z.object({
  columns: z.array(AlaSqlColumnSchema),
  data: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))),
})

const AlaSqlTablesSchema = z.record(z.string(), AlaSqlTableSchema)

let databaseCounter = 0

export function createDatabase(): AlaSqlDatabase {
  databaseCounter += 1
  return new alasql.Database(`gitdb_${databaseCounter}`)
}

export function databaseFromSnapshot(snapshot: VisibleDatabaseSnapshot): AlaSqlDatabase {
  const db = createDatabase()
  restoreSnapshot(db, snapshot)
  return db
}

/**
 * Schema statements (CREATE, ALTER, DROP) each database has executed
 * successfully, in order. Replaying them on an empty database rebuilds the
 * same tables, constraints, defaults, indexes and triggers through alasql
 * itself, with every compiled check bound to that database.
 */
const schemaLogs = new WeakMap<AlaSqlDatabase, string[]>()
/** A schema statement, after any leading `--` or block comments. */
const SCHEMA_STATEMENT = /^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*(create|alter|drop)\b/i

type AlaSqlUniqueKey = {
  readonly hh: string | number
  readonly onrightfn: (row: Record<string, unknown>) => unknown
}

type AlaSqlIndexDefinition = {
  readonly hh: string | number
  readonly rightfns: string
}

/** The parts of an alasql table whose state a staged copy must carry over. */
type AlaSqlColumnMeta = {
  readonly columnid: string
  readonly dbtypeid?: unknown
  readonly notnull?: unknown
  readonly defaultfns?: unknown
  readonly identity?: unknown
}

type AlaSqlTableState = {
  columns: AlaSqlColumnMeta[]
  xcolumns?: Record<string, object>
  data: unknown[]
  /**
   * Set by alasql once the table's rows change. While it is unset, a join
   * reuses the cached equality index in `indices`, so it must carry over with
   * those copied indices or a staged copy would join against stale rows.
   */
  dirty?: boolean
  identities: Record<string, object>
  inddefs?: Record<string, AlaSqlIndexDefinition>
  indexColumns(): void
  indices: Record<string, Record<string, unknown[]>>
  pk?: AlaSqlUniqueKey
  uk?: readonly AlaSqlUniqueKey[]
  uniqs: Record<string, Record<string, unknown>>
  readonly view?: boolean
}

type AlaSqlDatabaseState = {
  counter: number
  readonly databaseid: string
  readonly tables: Record<string, AlaSqlTableState>
}

/**
 * Builds an isolated, schema-faithful copy of `source` for staging writes.
 * The recorded schema statements are replayed on a new database, so primary
 * keys, unique constraints, checks, foreign keys, defaults, indexes and
 * triggers behave exactly as on the source, bound to the copy. Rows are then
 * copied one level deep together with the unique-key and index maps and the
 * identity counters, so staged mutations never touch the rows or constraint
 * state that concurrent readers of `source` use. Cost is linear in rows and
 * schema statements; the journal is never replayed.
 *
 * `check`, when given, sees every statement staging would execute before it
 * runs (the recorded schema before any of it), and throws to refuse staging;
 * the partial copy is then released.
 */
export function stageDatabase(
  source: AlaSqlDatabase,
  check?: (sql: string) => void,
  /** Called for every copied row with its source and its copy (structured row ids, #35). */
  onRowCopy?: (from: object, to: object) => void,
): AlaSqlDatabase {
  const schema = schemaLogs.get(source) ?? []
  if (check !== undefined) schema.forEach(check)
  const staged = createDatabase()
  try {
    for (const statement of schema) {
      execOn(staged, statement, "stage schema")
    }
    copyDatabaseState(source, staged, check, onRowCopy)
  } catch (error: unknown) {
    disposeDatabase(staged)
    throw error
  }
  return staged
}

function copyDatabaseState(
  source: AlaSqlDatabase,
  staged: AlaSqlDatabase,
  check: ((sql: string) => void) | undefined,
  onRowCopy: ((from: object, to: object) => void) | undefined,
): void {
  const from = source as unknown as AlaSqlDatabaseState
  const to = staged as unknown as AlaSqlDatabaseState
  to.counter = from.counter
  for (const [name, table] of Object.entries(from.tables)) {
    if (to.tables[name] === undefined) {
      // A table whose schema was not recorded (only possible if a statement
      // failed after partly changing the schema): stage its columns as stored.
      const columns = table.columns.map((column) => column.columnid).join(", ")
      const create = `CREATE TABLE ${name} (${columns})`
      check?.(create)
      execOn(staged, create, `stage ${name}`)
    }
    const target = to.tables[name]
    if (target === undefined) {
      throw new SqlExecutionError(`stage ${name}`, "staged table was not created")
    }
    copyTableState(table, target, onRowCopy)
  }
}

function copyTableState(
  source: AlaSqlTableState,
  target: AlaSqlTableState,
  onRowCopy?: (from: object, to: object) => void,
): void {
  const sameColumns =
    source.columns.length === target.columns.length &&
    source.columns.every((column, index) => column.columnid === target.columns[index]?.columnid)
  if (!sameColumns) {
    target.columns = source.columns.map((column) => ({ ...column }))
    target.indexColumns()
  } else {
    // A structured writer normalizes the type of an added column (#36, see
    // `StructuredCapture`), which the recorded schema text does not show; the
    // copy keeps the type the source holds. SQL mode: always equal already.
    for (const [index, column] of source.columns.entries()) {
      const copy = target.columns[index] as { dbtypeid?: unknown }
      const type = (column as { dbtypeid?: unknown }).dbtypeid
      if (copy.dbtypeid !== type) {
        copy.dbtypeid = type
        const indexed = target.xcolumns?.[column.columnid] as { dbtypeid?: unknown } | undefined
        if (indexed !== undefined) indexed.dbtypeid = type
      }
    }
  }
  if (source.view === true) {
    return
  }
  const copies = new Map<unknown, unknown>()
  target.data = source.data.map((row) => {
    const copy = typeof row === "object" && row !== null ? { ...row } : row
    copies.set(row, copy)
    if (onRowCopy !== undefined && typeof row === "object" && row !== null) {
      onRowCopy(row, copy as object)
    }
    return copy
  })
  const copyOf = (row: unknown): unknown => (copies.has(row) ? copies.get(row) : row)
  target.uniqs = mapValues(source.uniqs, (keys) => {
    const copied: Record<string, unknown> = {}
    for (const [key, row] of Object.entries(keys)) {
      if (row !== undefined) {
        copied[key] = copyOf(row)
      }
    }
    return copied
  })
  target.indices = mapValues(source.indices, (buckets) =>
    mapValues(buckets, (rows) => rows.map(copyOf)),
  )
  target.identities = mapValues(source.identities, (identity) => ({ ...identity }))
  if (source.dirty === undefined) {
    delete target.dirty
  } else {
    target.dirty = source.dirty
  }
}

function mapValues<T, U>(
  record: Readonly<Record<string, T>>,
  map: (value: T) => U,
): Record<string, U> {
  const mapped: Record<string, U> = {}
  for (const [key, value] of Object.entries(record)) {
    mapped[key] = map(value)
  }
  return mapped
}

/** The schema statements `db` executed successfully, in order (see `schemaLogs`). */
export function schemaStatements(db: AlaSqlDatabase): readonly string[] {
  return schemaLogs.get(db) ?? []
}

/** Unregisters a database that is no longer reachable, so alasql can release it. */
export function disposeDatabase(db: AlaSqlDatabase): void {
  const registry = alasql.databases as Record<string, unknown>
  const { databaseid } = db as unknown as AlaSqlDatabaseState
  if (registry[databaseid] === db) {
    delete registry[databaseid]
  }
}

export function snapshotFromDatabase(
  db: AlaSqlDatabase,
  sequence: number,
): VisibleDatabaseSnapshot {
  const parsed = AlaSqlTablesSchema.parse(db.tables)
  return {
    sequence,
    tables: Object.entries(parsed).map(([name, table]) => ({
      columns: table.columns.map((column) => column.columnid),
      name,
      rows: table.data,
    })),
  }
}

/**
 * The visible snapshot of a structured-journal database (#35). Unlike
 * `snapshotFromDatabase`, which SQL mode keeps unchanged, a NULL the engine
 * holds as a missing or `undefined` property is `null` (PG-12), so
 * NULL-bearing rows never fail a publication. Every other value is kept
 * exactly (capture already limited them to format version 1), so equality
 * indexes built from it return what a scan returns; the stored visible
 * snapshot keeps its SQL-mode JSON form because JSON serialization writes
 * negative zero as `0` and non-finite numbers as `null`.
 */
export function structuredVisibleSnapshot(
  db: AlaSqlDatabase,
  sequence: number,
): VisibleDatabaseSnapshot {
  const tables = db.tables as unknown as Record<string, AlaSqlTableState>
  return {
    sequence,
    tables: Object.entries(tables).map(([name, table]) => {
      const columns = table.columns.map((column) => column.columnid)
      return {
        columns,
        name,
        rows: table.data.map((row) => {
          const source = row as Record<string, unknown>
          const visible: Record<string, string | number | boolean | null> = {}
          for (const column of columns) {
            const value = source[column]
            visible[column] =
              value === undefined ? null : (value as string | number | boolean | null)
          }
          return visible
        }),
      }
    }),
  }
}

/**
 * Captures a faithful SQL checkpoint of `db` at `sequence`: the visible table
 * rows (with `undefined` NULLs normalized to `null` for JSON persistence) plus
 * the recorded schema statements, database counter and per-table identity
 * states needed to rebuild types, keys, constraints, defaults, identities and
 * indexes without replaying a compacted journal prefix (#61).
 *
 * Refuses before publishing any state containing values that JSON snapshots
 * cannot faithfully round-trip (`-0`, `NaN`, `±Infinity`, non-primitive
 * objects/arrays/Dates, or schemaless properties outside `table.columns`).
 */
export function faithfulSnapshotFromDatabase(
  db: AlaSqlDatabase,
  sequence: number,
): VisibleDatabaseSnapshot & { readonly checkpoint: VisibleSnapshotSqlCheckpoint } {
  const state = db as unknown as AlaSqlDatabaseState
  if (
    typeof state.counter !== "number" ||
    !Number.isInteger(state.counter) ||
    state.counter < 0 ||
    Object.is(state.counter, -0)
  ) {
    throw new GitDbStorageError(
      `cannot create a faithful SQL checkpoint: database counter ${String(state.counter)} is not a valid non-negative integer; nothing was published`,
    )
  }
  const tables: {
    readonly columns: readonly string[]
    readonly name: string
    readonly rows: readonly Readonly<Record<string, JsonPrimitive>>[]
  }[] = []
  const identities: Record<string, Record<string, VisibleSnapshotIdentityState>> = {}
  for (const [name, table] of Object.entries(state.tables)) {
    const columns = table.columns.map((column) => column.columnid)
    const columnSet = new Set(columns)
    const rows: Readonly<Record<string, JsonPrimitive>>[] = []
    if (table.view !== true) {
      for (const [rowIndex, rawRow] of table.data.entries()) {
        if (rawRow === null || typeof rawRow !== "object" || Array.isArray(rawRow)) {
          throw new GitDbStorageError(
            `cannot create a faithful SQL checkpoint: table ${name} row ${rowIndex} is not a row object; nothing was published`,
          )
        }
        const source = rawRow as Record<string, unknown>
        for (const key of Object.keys(source)) {
          if (!columnSet.has(key) && source[key] !== undefined) {
            throw new GitDbStorageError(
              `cannot create a faithful SQL checkpoint: table ${name} row ${rowIndex} holds undeclared property ${JSON.stringify(key)}; nothing was published`,
            )
          }
        }
        const visible: Record<string, JsonPrimitive> = {}
        for (const column of columns) {
          visible[column] = encodeFaithfulCellValue(source[column], name, rowIndex, column)
        }
        rows.push(visible)
      }
    }
    tables.push({ columns, name, rows })
    const entries = Object.entries(table.identities ?? {})
    if (entries.length === 0) continue
    const tableIdentities: Record<string, VisibleSnapshotIdentityState> = {}
    for (const [column, identity] of entries) {
      const value = (identity as { value?: unknown }).value
      const step = (identity as { step?: unknown }).step
      if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        Object.is(value, -0) ||
        typeof step !== "number" ||
        !Number.isFinite(step) ||
        Object.is(step, -0)
      ) {
        throw new GitDbStorageError(
          `cannot create a faithful SQL checkpoint: table ${name} identity ${column} holds a non-JSON number; nothing was published`,
        )
      }
      tableIdentities[column] = { step, value }
    }
    if (Object.keys(tableIdentities).length > 0) {
      identities[name] = tableIdentities
    }
  }
  return {
    checkpoint: {
      counter: state.counter,
      identities,
      schemaStatements: [...schemaStatements(db)],
      version: 1,
    },
    sequence,
    tables,
  }
}

function encodeFaithfulCellValue(
  value: unknown,
  table: string,
  rowIndex: number,
  column: string,
): JsonPrimitive {
  if (value === undefined || value === null) {
    return null
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return value
  }
  if (typeof value === "number") {
    if (Object.is(value, -0)) {
      throw new GitDbStorageError(
        `cannot create a faithful SQL checkpoint: table ${table} row ${rowIndex} column ${column} holds negative zero (-0), which JSON snapshots cannot preserve; nothing was published`,
      )
    }
    if (!Number.isFinite(value)) {
      throw new GitDbStorageError(
        `cannot create a faithful SQL checkpoint: table ${table} row ${rowIndex} column ${column} holds non-finite number ${String(value)}, which JSON snapshots cannot preserve; nothing was published`,
      )
    }
    return value
  }
  throw new GitDbStorageError(
    `cannot create a faithful SQL checkpoint: table ${table} row ${rowIndex} column ${column} holds an unsupported value (${Object.prototype.toString.call(value)}), which JSON snapshots cannot faithfully restore; nothing was published`,
  )
}

/**
 * Verifies that `restored` (materialized from a staged candidate's persisted
 * faithful checkpoint) faithfully reproduces `source`: identical schema
 * statements, database counter, tables, column metadata (types, nullability,
 * defaults, identity definitions), row order and exact cell values (via
 * `Object.is`, with `undefined` and `null` matched as SQL NULL), unique keys,
 * secondary index definitions, and identity counter states. Throws
 * `GitDbStorageError` on any divergence so unfaithful states are refused
 * before publishing.
 *
 * The restored secondary indexes must hold exactly the buckets `source`'s rows
 * address. They are not compared with `source`'s own buckets: AlaSQL appends to
 * a `CREATE INDEX` bucket on INSERT but never maintains it on UPDATE or DELETE
 * (nor reads it in queries), so the live buckets of an ordinary database are
 * stale.
 */
export function assertFaithfulDatabaseEquivalence(
  source: AlaSqlDatabase,
  restored: AlaSqlDatabase,
): void {
  const refuse = (detail: string) =>
    new GitDbStorageError(
      `faithful SQL checkpoint round-trip verification failed: ${detail}; nothing was published`,
    )
  const from = source as unknown as AlaSqlDatabaseState
  const to = restored as unknown as AlaSqlDatabaseState
  if (!Object.is(from.counter, to.counter)) {
    throw refuse(`database counter ${String(to.counter)} differs from ${String(from.counter)}`)
  }
  const fromSchema = schemaStatements(source)
  const toSchema = schemaStatements(restored)
  if (
    fromSchema.length !== toSchema.length ||
    fromSchema.some((statement, index) => statement !== toSchema[index])
  ) {
    throw refuse("recorded schema statements differ after restore")
  }
  const fromTables = Object.keys(from.tables).sort()
  const toTables = Object.keys(to.tables).sort()
  if (
    fromTables.length !== toTables.length ||
    fromTables.some((name, index) => name !== toTables[index])
  ) {
    throw refuse(
      `restored tables [${toTables.join(", ")}] differ from source tables [${fromTables.join(", ")}]`,
    )
  }
  for (const name of fromTables) {
    const src = from.tables[name] as AlaSqlTableState
    const dst = to.tables[name] as AlaSqlTableState
    if ((src.view === true) !== (dst.view === true)) {
      throw refuse(`table ${name} view flag differs after restore`)
    }
    if (src.columns.length !== dst.columns.length) {
      throw refuse(`table ${name} column count differs after restore`)
    }
    for (let i = 0; i < src.columns.length; i += 1) {
      const sc = src.columns[i] as AlaSqlColumnMeta
      const dc = dst.columns[i] as AlaSqlColumnMeta
      if (
        sc.columnid !== dc.columnid ||
        sc.dbtypeid !== dc.dbtypeid ||
        Boolean(sc.notnull) !== Boolean(dc.notnull) ||
        sc.defaultfns !== dc.defaultfns ||
        JSON.stringify(sc.identity ?? null) !== JSON.stringify(dc.identity ?? null)
      ) {
        throw refuse(`table ${name} column ${sc.columnid} metadata differs after restore`)
      }
    }
    if (src.view === true) continue
    if (src.data.length !== dst.data.length) {
      throw refuse(`table ${name} row count ${dst.data.length} differs from ${src.data.length}`)
    }
    const columns = src.columns.map((column) => column.columnid)
    const columnSet = new Set(columns)
    for (let rowIndex = 0; rowIndex < src.data.length; rowIndex += 1) {
      const sRow = src.data[rowIndex] as Record<string, unknown>
      const dRow = dst.data[rowIndex] as Record<string, unknown>
      for (const key of Object.keys(sRow)) {
        if (!columnSet.has(key) && sRow[key] !== undefined) {
          throw refuse(`table ${name} row ${rowIndex} has undeclared property ${key}`)
        }
      }
      for (const key of Object.keys(dRow)) {
        if (!columnSet.has(key) && dRow[key] !== undefined) {
          throw refuse(`restored table ${name} row ${rowIndex} has undeclared property ${key}`)
        }
      }
      for (const column of columns) {
        if (!sameFaithfulCell(sRow[column], dRow[column])) {
          throw refuse(
            `table ${name} row ${rowIndex} column ${column} value did not round-trip faithfully`,
          )
        }
      }
    }
    if (src.pk?.hh !== dst.pk?.hh) {
      throw refuse(`table ${name} primary key definition differs after restore`)
    }
    const srcUk = (src.uk ?? []).map((key) => String(key.hh))
    const dstUk = (dst.uk ?? []).map((key) => String(key.hh))
    if (srcUk.length !== dstUk.length || srcUk.some((hh, index) => hh !== dstUk[index])) {
      throw refuse(`table ${name} unique key definitions differ after restore`)
    }
    const srcUniqHashes = Object.keys(src.uniqs ?? {}).sort()
    const dstUniqHashes = Object.keys(dst.uniqs ?? {}).sort()
    if (
      srcUniqHashes.length !== dstUniqHashes.length ||
      srcUniqHashes.some((hh, index) => hh !== dstUniqHashes[index])
    ) {
      throw refuse(`table ${name} unique index registry differs after restore`)
    }
    for (const hh of srcUniqHashes) {
      const sKeys = definedKeys(src.uniqs[hh] ?? {})
      const dKeys = definedKeys(dst.uniqs[hh] ?? {})
      if (sKeys.length !== dKeys.length || sKeys.some((key, index) => key !== dKeys[index])) {
        throw refuse(`table ${name} unique index entries differ after restore`)
      }
    }
    const srcIndDefs = Object.entries(src.inddefs ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))
    const dstIndDefs = Object.entries(dst.inddefs ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))
    if (
      srcIndDefs.length !== dstIndDefs.length ||
      srcIndDefs.some(
        ([indName, def], index) =>
          indName !== dstIndDefs[index]?.[0] ||
          def.hh !== dstIndDefs[index]?.[1].hh ||
          def.rightfns !== dstIndDefs[index]?.[1].rightfns,
      )
    ) {
      throw refuse(`table ${name} secondary index definitions differ after restore`)
    }
    if (srcIndDefs.length > 0) {
      const rows = src.data.map((row) => hydratedRow(row as Record<string, unknown>, columns))
      for (const [indName, def] of srcIndDefs) {
        if (!sameIndexBuckets(indexBuckets(def, rows), rows, dst.indices[def.hh], dst.data)) {
          throw refuse(`table ${name} secondary index ${indName} does not address its rows`)
        }
      }
    }
    const srcIdCols = Object.keys(src.identities ?? {}).sort()
    const dstIdCols = Object.keys(dst.identities ?? {}).sort()
    if (
      srcIdCols.length !== dstIdCols.length ||
      srcIdCols.some((col, index) => col !== dstIdCols[index])
    ) {
      throw refuse(`table ${name} identity columns differ after restore`)
    }
    for (const col of srcIdCols) {
      const sId = src.identities[col] as { value?: unknown; step?: unknown }
      const dId = dst.identities[col] as { value?: unknown; step?: unknown }
      if (!Object.is(sId.value, dId.value) || !Object.is(sId.step, dId.step)) {
        throw refuse(`table ${name} identity state for ${col} differs after restore`)
      }
    }
  }
}

/** A row as a checkpoint restores it: declared columns only, SQL NULL as an absent property. */
function hydratedRow(
  source: Readonly<Record<string, unknown>>,
  columns: readonly string[],
): Record<string, unknown> {
  const row: Record<string, unknown> = {}
  for (const column of columns) {
    const value = source[column]
    if (value !== null && value !== undefined) {
      row[column] = value
    }
  }
  return row
}

/** The buckets of a secondary index built from `rows`, as AlaSQL's `CREATE INDEX` builds them. */
function indexBuckets(
  definition: AlaSqlIndexDefinition,
  rows: readonly unknown[],
): Record<string, unknown[]> {
  const address = new Function("r,params,alasql", `return ${definition.rightfns}`) as (
    row: unknown,
    params: unknown,
    engine: unknown,
  ) => unknown
  // No prototype: a key such as "constructor" or "__proto__" is an ordinary value.
  const buckets: Record<string, unknown[]> = Object.create(null)
  for (const row of rows) {
    const key = String(address(row, {}, alasql))
    const bucket = buckets[key]
    if (bucket === undefined) buckets[key] = [row]
    else bucket.push(row)
  }
  return buckets
}

/** Whether two indexes hold, under the same keys and in the same order, the rows at the same positions. */
function sameIndexBuckets(
  expected: Readonly<Record<string, readonly unknown[]>>,
  expectedRows: readonly unknown[],
  actual: Readonly<Record<string, readonly unknown[]>> | undefined,
  actualRows: readonly unknown[],
): boolean {
  if (actual === undefined) return false
  const positions = new Map(actualRows.map((row, index) => [row, index]))
  const keys = Object.keys(expected)
  return (
    keys.length === Object.keys(actual).length &&
    keys.every((key) => {
      const from = expected[key] ?? []
      const to = Object.hasOwn(actual, key) ? (actual[key] ?? []) : []
      return (
        from.length === to.length &&
        from.every((row, index) => {
          const position = positions.get(to[index])
          return position !== undefined && expectedRows[position] === row
        })
      )
    })
  )
}

function sameFaithfulCell(source: unknown, restored: unknown): boolean {
  const srcNull = source === undefined || source === null
  const dstNull = restored === undefined || restored === null
  if (srcNull || dstNull) {
    return srcNull && dstNull
  }
  return Object.is(source, restored)
}

function definedKeys(record: Readonly<Record<string, unknown>>): string[] {
  return Object.entries(record)
    .filter(([, value]) => value !== undefined)
    .map(([key]) => key)
    .sort()
}

/**
 * Restores a faithful SQL checkpoint into an empty `db`: replays its schema
 * statements through AlaSQL (rebuilding column types, keys, unique/check/FK
 * constraints, defaults, identities, indexes, views and triggers), hydrates
 * rows directly into `table.data` while populating `uniqs`, `indices` and
 * `identities`, and verifies table and column consistency. The checkpoint must
 * hold the state of exactly the identity columns its schema defines, so a
 * missing counter is refused instead of restarting at its seed.
 */
export function restoreFaithfulSnapshot(
  db: AlaSqlDatabase,
  snapshot: VisibleDatabaseSnapshot & { readonly checkpoint: VisibleSnapshotSqlCheckpoint },
  check?: (sql: string) => void,
): void {
  const { checkpoint } = snapshot
  for (const statement of checkpoint.schemaStatements) {
    if (!SCHEMA_STATEMENT.test(statement)) {
      throw new SqlExecutionError(
        statement,
        "faithful checkpoint contains a non-schema statement; nothing was restored",
      )
    }
    check?.(statement)
  }
  for (const statement of checkpoint.schemaStatements) {
    execOn(db, statement, "restore checkpoint schema")
  }
  const targetDb = db as unknown as AlaSqlDatabaseState
  targetDb.counter = checkpoint.counter
  const snapshotTables = new Set(snapshot.tables.map((table) => table.name))
  for (const [name, table] of Object.entries(targetDb.tables)) {
    if (table.view === true) continue
    if (!snapshotTables.has(name)) {
      throw new SqlExecutionError(
        `restore checkpoint ${name}`,
        `faithful checkpoint schema defines table ${name}, which is missing from its snapshot tables`,
      )
    }
  }
  for (const name of Object.keys(checkpoint.identities)) {
    if (!snapshotTables.has(name)) {
      throw new SqlExecutionError(
        `restore checkpoint ${name}`,
        `faithful checkpoint holds identity state for ${name}, which is not one of its tables`,
      )
    }
  }
  for (const table of snapshot.tables) {
    const target = targetDb.tables[table.name]
    if (target === undefined) {
      throw new SqlExecutionError(
        `restore checkpoint ${table.name}`,
        `faithful checkpoint snapshot holds table ${table.name}, which is absent from its schema`,
      )
    }
    if (target.view === true) continue
    const sameColumns =
      target.columns.length === table.columns.length &&
      target.columns.every((column, index) => column.columnid === table.columns[index])
    if (!sameColumns) {
      throw new SqlExecutionError(
        `restore checkpoint ${table.name}`,
        `faithful checkpoint columns for ${table.name} do not match its schema`,
      )
    }
    const uniqueKeys =
      target.pk === undefined ? (target.uk ?? []) : [target.pk, ...(target.uk ?? [])]
    for (const rawRow of table.rows) {
      const row = hydratedRow(rawRow, table.columns)
      for (const key of uniqueKeys) {
        const slot = target.uniqs[key.hh]
        if (slot === undefined) continue
        const address = String(key.onrightfn(row))
        // Two constraints on the same columns share one slot, which then holds this row already.
        if (slot[address] !== undefined && slot[address] !== row) {
          throw new SqlExecutionError(
            `restore checkpoint ${table.name}`,
            `faithful checkpoint for ${table.name} contains a duplicate key in its unique index`,
          )
        }
        slot[address] = row
      }
      target.data.push(row)
    }
    for (const definition of Object.values(target.inddefs ?? {})) {
      target.indices[definition.hh] = indexBuckets(definition, target.data)
    }
    if (target.data.length > 0) {
      target.dirty = true
    }
    const savedIdentities = Object.hasOwn(checkpoint.identities, table.name)
      ? (checkpoint.identities[table.name] ?? {})
      : {}
    const defined = Object.entries(target.identities ?? {})
    if (
      defined.length !== Object.keys(savedIdentities).length ||
      defined.some(
        ([column, identity]) =>
          !Object.hasOwn(savedIdentities, column) ||
          savedIdentities[column]?.step !== (identity as { step?: unknown }).step,
      )
    ) {
      throw new SqlExecutionError(
        `restore checkpoint ${table.name}`,
        `faithful checkpoint identity state for ${table.name} does not match the identity columns of its schema`,
      )
    }
    for (const [column, identity] of Object.entries(savedIdentities)) {
      target.identities[column] = { step: identity.step, value: identity.value }
    }
  }
}

/**
 * Rebuilds a visible snapshot's tables and rows in `db`. `check`, when given,
 * sees the SQL shape of every table's restore (its `CREATE` and its `INSERT`,
 * whose values are escaped literals) before anything is restored, and throws
 * to refuse the restore.
 */
export function restoreSnapshot(
  db: AlaSqlDatabase,
  snapshot: VisibleDatabaseSnapshot,
  check?: (sql: string) => void,
): void {
  const create = (table: VisibleDatabaseSnapshot["tables"][number]) =>
    `CREATE TABLE IF NOT EXISTS ${table.name} (${table.columns.map((column) => `${column} STRING`).join(", ")})`
  const insert = (table: VisibleDatabaseSnapshot["tables"][number], values: string) =>
    `INSERT INTO ${table.name} VALUES (${values})`
  if (check !== undefined) {
    for (const table of snapshot.tables) {
      check(create(table))
      check(insert(table, table.columns.map(() => "NULL").join(", ")))
    }
  }
  for (const table of snapshot.tables) {
    execOn(db, create(table), `restore ${table.name}`)
    for (const row of table.rows) {
      const values = table.columns.map((column) => sqlLiteral(row[column] ?? null)).join(", ")
      execOn(db, insert(table, values), `restore ${table.name}`)
    }
  }
}

export function execOn(db: AlaSqlDatabase, normalizedSql: string, originalSql: string): unknown {
  try {
    const result = db.exec(normalizedSql)
    if (SCHEMA_STATEMENT.test(normalizedSql)) {
      const log = schemaLogs.get(db)
      if (log === undefined) {
        schemaLogs.set(db, [normalizedSql])
      } else {
        log.push(normalizedSql)
      }
    }
    return result
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new SqlExecutionError(originalSql, detail)
  }
}

function sqlLiteral(value: string | number | boolean | null): string {
  if (value === null) {
    return "NULL"
  }
  if (typeof value === "number") {
    return value.toString()
  }
  if (typeof value === "boolean") {
    return value ? "TRUE" : "FALSE"
  }
  return `'${value.replaceAll("'", "''")}'`
}
