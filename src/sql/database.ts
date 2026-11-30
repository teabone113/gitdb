import alasql from "alasql"
import { z } from "zod"
import { SqlExecutionError } from "../errors.js"
import type { VisibleDatabaseSnapshot } from "../types.js"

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

/** The parts of an alasql table whose state a staged copy must carry over. */
type AlaSqlTableState = {
  columns: { readonly columnid: string }[]
  xcolumns?: Record<string, object>
  data: unknown[]
  /**
   * Set by alasql once the table's rows change. While it is unset, a join
   * reuses the cached equality index in `indices`, so it must carry over with
   * those copied indices or a staged copy would join against stale rows.
   */
  dirty?: boolean
  identities: Record<string, object>
  indexColumns(): void
  indices: Record<string, Record<string, unknown[]>>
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
