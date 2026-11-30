import alasql from "alasql"
import { SqlExecutionError } from "../../errors.js"
import { type AlaSqlDatabase, execOn } from "../database.js"
import {
  assertIdentifier,
  type ColumnDefinition,
  type EncodedRow,
  type EncodedValue,
  encodeValue,
  type ForeignKeyDefinition,
  type IdentityDefinition,
  type IndexDefinition,
  RESERVED_TABLE_NAMES,
  StructuredFormatError,
  type StructuredOperation,
  sameValue,
  type TableSchema,
} from "./format.js"

/**
 * Resolved-effect capture for structured journals (#35, SPEC.md §8 and §14).
 *
 * A capture session is bound to one staged copy of the database. Each write
 * call runs through the engine exactly as in SQL mode (`execOn`), while the
 * staged tables' own row methods (`insert`, `update`, `delete`, `deleteall`)
 * report every row the engine actually changed, in the order it changed
 * them, with the values it stored (defaults, identities and replacements
 * resolved). Statement boundaries add schema changes and identity counter
 * moves, which are read back from the engine's tables after each statement.
 * Nothing is inferred from SQL text: the parse only decides, before anything
 * runs, whether the statement is in the supported subset, and which effect
 * kind (and, for a schema change, which declared definition) it must have.
 *
 * Every statement is reconciled against the engine state it left: row counts
 * must equal the recorded inserts and deletes, column lists and table sets
 * must change exactly as the statement's kind allows, and the catalog must
 * agree with the engine's tables. Anything that cannot be recorded exactly
 * (an effect outside the hooks, a value or name outside format version 1, a
 * NULL key, an unsupported statement) poisons the session with
 * `SqlExecutionError`, so the transaction fails before any publication.
 */

/** The structured definition of one table, by creation. */
export type CatalogTable = {
  readonly schema: TableSchema
  readonly indexes: readonly IndexDefinition[]
  /** Keyless tables: the next row id to allocate (SPEC.md §7); `null` for keyed tables. */
  readonly nextRid: number | null
}

export type StructuredCatalog = ReadonlyMap<string, CatalogTable>

/**
 * Row ids of keyless tables, keyed by the engine's row objects. Shared by all
 * states of one engine: staging registers each copied row (see
 * `stageDatabase`), inserts register new rows, and updates move a row's id to
 * the replacement object the engine stores.
 */
export type RowIds = WeakMap<object, number>

type EngineColumn = { readonly columnid: string }
type EngineTable = {
  columns: EngineColumn[]
  data: Record<string, unknown>[]
  identities: Record<string, { value: number; step: number }>
  inddefs?: Record<string, unknown>
  uniqdefs?: Record<string, unknown>
  pk?: { readonly columns: readonly string[] }
  view?: boolean
  insert?: (...args: unknown[]) => unknown
  update?: (...args: unknown[]) => unknown
  delete?: (...args: unknown[]) => unknown
  deleteall?: (...args: unknown[]) => unknown
}
type EngineTables = Record<string, EngineTable>

type AstClass = abstract new (...args: never[]) => unknown
const yy = (alasql as unknown as { yy: Record<string, AstClass | undefined> }).yy
function astClass(name: string): AstClass {
  const found = yy[name]
  if (found === undefined) throw new Error(`alasql parser node ${name} is unavailable`)
  return found
}
const AST = {
  AlterTable: astClass("AlterTable"),
  Column: astClass("Column"),
  CreateIndex: astClass("CreateIndex"),
  CreateTable: astClass("CreateTable"),
  Delete: astClass("Delete"),
  DropTable: astClass("DropTable"),
  Insert: astClass("Insert"),
  LogicValue: astClass("LogicValue"),
  NullValue: astClass("NullValue"),
  NumValue: astClass("NumValue"),
  Select: astClass("Select"),
  StringValue: astClass("StringValue"),
  TruncateTable: astClass("TruncateTable"),
  Update: astClass("Update"),
  WithSelect: astClass("WithSelect"),
}

/** What one statement is allowed to do to the staged state. */
type StatementPlan =
  | { readonly kind: "data"; readonly clears: string | null }
  | { readonly kind: "createTable"; readonly table: string; readonly schema: TableSchema }
  | { readonly kind: "noop" }
  | { readonly kind: "dropTable"; readonly tables: readonly string[] }
  | {
      readonly kind: "addColumn"
      readonly table: string
      readonly column: { readonly name: string; readonly type: string | null }
    }
  | { readonly kind: "createIndex"; readonly table: string; readonly index: IndexDefinition }

type TableCensus = {
  readonly table: EngineTable
  readonly data: unknown[]
  readonly length: number
  readonly columns: string
  readonly identities: ReadonlyMap<string, number>
  readonly indexes: ReadonlySet<string>
  /** Rows before a statement that may clear the table without row hooks. */
  readonly preImage: readonly Record<string, unknown>[] | null
}

type Census = ReadonlyMap<string, TableCensus>

type MutableTable = {
  schema: TableSchema
  indexes: IndexDefinition[]
  nextRid: number | null
}

const hookedTables = new WeakMap<EngineTable, StructuredCapture>()

export class StructuredCapture {
  readonly #db: AlaSqlDatabase
  readonly #rowIds: RowIds
  readonly #tables: Map<string, MutableTable>
  readonly #operations: StructuredOperation[] = []
  /** Row effects of the statement being executed, per table. */
  #effects = new Map<string, { inserted: number; deleted: number }>()
  #anomaly: string | null = null
  /** The first refusal of this session; reported instead of the engine error it caused. */
  #refusalError: SqlExecutionError | null = null
  #failure: Error | null = null
  #writeCalls = 0
  #sql = ""
  readonly #unhooks: (() => void)[] = []

  constructor(db: AlaSqlDatabase, catalog: StructuredCatalog, rowIds: RowIds) {
    this.#db = db
    this.#rowIds = rowIds
    this.#tables = new Map(
      [...catalog].map(([name, entry]) => [
        name,
        { indexes: [...entry.indexes], nextRid: entry.nextRid, schema: entry.schema },
      ]),
    )
  }

  /**
   * Restores the engine's own row methods on every table this session
   * hooked. Idempotent; the session records nothing afterwards.
   */
  release(): void {
    for (const unhook of this.#unhooks.splice(0)) unhook()
    this.#failure ??= new SqlExecutionError(this.#sql, "the structured capture session has ended")
  }

  /** Write calls captured so far (each is one SQL-mode sequence). */
  get writeCalls(): number {
    return this.#writeCalls
  }

  get operations(): readonly StructuredOperation[] {
    return this.#operations
  }

  /** The catalog after every captured call. */
  catalog(): StructuredCatalog {
    return new Map(
      [...this.#tables].map(([name, table]) => [
        name,
        { indexes: [...table.indexes], nextRid: table.nextRid, schema: table.schema },
      ]),
    )
  }

  /**
   * Executes one write call on the staged state and records its effects.
   * Refusals happen before execution where the parse decides them; any
   * failure afterwards poisons the session (the staged state may be partly
   * changed and must be discarded).
   */
  execute(normalized: string, sql: string): unknown {
    if (this.#failure !== null) throw this.#failure
    this.#sql = sql
    try {
      const statements = parseStatements(normalized, sql)
      const plans = statements.map((statement) => this.#plan(statement))
      this.#hookTables()
      this.#assertCatalogMatchesEngine()
      let index = 0
      let census = this.#census(plans[0])
      let trailing = 0
      const boundary = () => {
        const plan = plans[index]
        if (plan === undefined) {
          trailing += 1
          return
        }
        this.#reconcile(plan, census)
        index += 1
        census = this.#census(plans[index])
      }
      let result: unknown
      if (plans.length === 1) {
        result = execOn(this.#db, normalized, sql)
        this.#throwRefusal()
        boundary()
      } else {
        // AlaSQL runs a multi-statement call statement by statement and
        // assigns each result to `alasql.res`, then the array of results.
        result = withResultAssignments(boundary, () => execOn(this.#db, normalized, sql))
        this.#throwRefusal()
        if (index !== plans.length || trailing !== 1) {
          throw this.#refuse(
            `the engine reported ${index + trailing} statement results for ${plans.length} statements`,
          )
        }
      }
      this.#writeCalls += 1
      return result
    } catch (error: unknown) {
      this.#failure =
        this.#refusalError ??
        (error instanceof Error ? error : new SqlExecutionError(sql, String(error)))
      throw this.#failure
    }
  }

  #refuse(reason: string): SqlExecutionError {
    this.#refusalError ??= new SqlExecutionError(
      this.#sql,
      `a structured journal records only effects it can capture exactly, and ${reason}; the transaction was discarded and nothing was published`,
    )
    return this.#refusalError
  }

  #throwRefusal(): void {
    if (this.#refusalError !== null) throw this.#refusalError
    if (this.#anomaly !== null) throw this.#refuse(this.#anomaly)
  }

  // ---------------------------------------------------------------- planning

  #plan(statement: unknown): StatementPlan {
    if (
      statement instanceof AST.Insert ||
      statement instanceof AST.Update ||
      statement instanceof AST.Delete ||
      statement instanceof AST.TruncateTable
    ) {
      return this.#planData(statement as Record<string, unknown>)
    }
    if (statement instanceof AST.Select || statement instanceof AST.WithSelect) {
      if ((statement as { into?: unknown }).into) {
        throw this.#refuse(
          "SELECT … INTO appends rows without the engine's key, unique and identity maintenance (use INSERT … SELECT)",
        )
      }
      return { clears: null, kind: "data" }
    }
    if (statement instanceof AST.CreateTable) {
      return this.#planCreateTable(statement as Record<string, unknown>)
    }
    if (statement instanceof AST.DropTable) {
      return this.#planDropTable(statement as Record<string, unknown>)
    }
    if (statement instanceof AST.AlterTable) {
      return this.#planAlterTable(statement as Record<string, unknown>)
    }
    if (statement instanceof AST.CreateIndex) {
      return this.#planCreateIndex(statement as Record<string, unknown>)
    }
    throw this.#refuse(
      `its ${statementName(statement)} statement is outside the structured writer's supported subset (SPEC.md §14)`,
    )
  }

  #planData(statement: Record<string, unknown>): StatementPlan {
    const target = (statement["into"] ?? statement["table"]) as { tableid?: unknown } | undefined
    const name = typeof target?.tableid === "string" ? target.tableid : null
    if (name === null || !this.#tables.has(name)) {
      throw this.#refuse(
        `it writes ${name === null ? "an unnamed target" : `table ${name}, which the structured catalog does not hold`}`,
      )
    }
    if (statement instanceof AST.Insert && statement["default"] === true) {
      throw this.#refuse(
        "INSERT … DEFAULT VALUES appends a row without the engine's key, unique and identity maintenance",
      )
    }
    const clears =
      statement instanceof AST.TruncateTable ||
      (statement instanceof AST.Delete && statement["where"] === undefined)
        ? name
        : null
    return { clears, kind: "data" }
  }

  #planCreateTable(statement: Record<string, unknown>): StatementPlan {
    const name = String((statement["table"] as { tableid?: unknown })?.tableid ?? "")
    if (statement["view"] === true || statement["select"] !== undefined) {
      throw this.#refuse("views are outside structured journal format version 1")
    }
    if (statement["class"] === true) {
      throw this.#refuse("class tables are outside structured journal format version 1")
    }
    if (statement["ifnotexists"] === true && this.#tables.has(name)) {
      return { kind: "noop" }
    }
    this.#assertNewTableName(name)
    const columns = (statement["columns"] ?? []) as Record<string, unknown>[]
    const constraints = (statement["constraints"] ?? []) as Record<string, unknown>[]
    if (columns.length === 0) throw this.#refuse(`table ${name} declares no columns`)
    const definitions: ColumnDefinition[] = []
    let primaryKey: string[] = []
    const uniques: string[][] = []
    const checks: string[] = []
    const foreignKeys: ForeignKeyDefinition[] = []
    let identity: IdentityDefinition | null = null
    for (const column of columns) {
      const columnName = String(column["columnid"] ?? "")
      this.#identifier("column", columnName)
      if (column["onupdate"] !== undefined) {
        throw this.#refuse(`column ${columnName} declares an ON UPDATE expression`)
      }
      const definition: ColumnDefinition = {
        name: columnName,
        notNull: column["notnull"] === true,
        type: this.#declaredType(column),
        ...(column["default"] === undefined
          ? {}
          : { default: this.#constantDefault(columnName, column["default"]) }),
      }
      definitions.push(definition)
      if (column["identity"] !== undefined) {
        if (identity !== null) throw this.#refuse(`table ${name} declares two identity columns`)
        const declared = column["identity"] as {
          value?: { value?: unknown }
          step?: { value?: unknown }
        }
        const seed = declared.value?.value
        const step = declared.step?.value
        if (typeof seed !== "number" || typeof step !== "number") {
          throw this.#refuse(`column ${columnName} declares a non-constant identity`)
        }
        identity = { column: columnName, seed, step }
      }
      if (column["primarykey"] === true) primaryKey = [columnName]
      if (column["unique"] === true) uniques.push([columnName])
      if (column["check"] !== undefined) {
        checks.push(this.#checkText((column["check"] as { expression?: unknown }).expression))
      }
      if (column["foreignkey"] !== undefined) {
        const reference = column["foreignkey"] as Record<string, unknown>
        this.#refuseReferentialActions(reference, columnName)
        const table = reference["table"] as Record<string, unknown> | undefined
        const referenced = String(table?.["tableid"] ?? "")
        const referencedColumn =
          typeof reference["columnid"] === "string"
            ? reference["columnid"]
            : this.#tables.get(referenced)?.schema.primaryKey[0]
        if (referencedColumn === undefined) {
          throw this.#refuse(`column ${columnName} references ${referenced} without a key column`)
        }
        foreignKeys.push({
          columns: [columnName],
          references: { columns: [referencedColumn], table: referenced },
        })
      }
    }
    for (const constraint of constraints) {
      switch (constraint["type"]) {
        case "PRIMARY KEY":
          primaryKey = ((constraint["columns"] ?? []) as unknown[]).map(String)
          break
        case "UNIQUE":
          uniques.push(this.#plainColumns(constraint["columns"], "a UNIQUE constraint"))
          break
        case "CHECK":
          checks.push(this.#checkText(constraint["expression"]))
          break
        case "FOREIGN KEY": {
          this.#refuseReferentialActions(constraint, "a FOREIGN KEY constraint")
          const table = constraint["fktable"] as Record<string, unknown> | undefined
          const referenced = String(table?.["tableid"] ?? "")
          const local = ((constraint["columns"] ?? []) as unknown[]).map(String)
          const remote = Array.isArray(constraint["fkcolumns"])
            ? (constraint["fkcolumns"] as unknown[]).map(String)
            : [...(this.#tables.get(referenced)?.schema.primaryKey ?? [])]
          foreignKeys.push({ columns: local, references: { columns: remote, table: referenced } })
          break
        }
        default:
          throw this.#refuse(`table ${name} declares a ${String(constraint["type"])} constraint`)
      }
    }
    const names = new Set(definitions.map((column) => column.name))
    const known = (list: readonly string[]) => list.every((column) => names.has(column))
    if (
      names.size !== definitions.length ||
      !known(primaryKey) ||
      !uniques.every(known) ||
      !foreignKeys.every((foreignKey) => known(foreignKey.columns))
    ) {
      throw this.#refuse(`table ${name} names a duplicate or unknown column`)
    }
    for (const foreignKey of foreignKeys) {
      this.#identifier("table", foreignKey.references.table)
      for (const column of foreignKey.references.columns) this.#identifier("column", column)
    }
    return {
      kind: "createTable",
      schema: { checks, columns: definitions, foreignKeys, identity, primaryKey, uniques },
      table: name,
    }
  }

  #planDropTable(statement: Record<string, unknown>): StatementPlan {
    const listed = (
      (statement["tables"] ?? []) as { tableid?: unknown; databaseid?: unknown }[]
    ).map((table) => String(table.tableid ?? ""))
    const dropping: string[] = []
    for (const name of listed) {
      if (!this.#tables.has(name)) {
        // Absent and IF EXISTS: nothing happens; absent otherwise: the engine refuses.
        continue
      }
      const referencing = [...this.#tables].find(
        ([other, table]) =>
          other !== name &&
          !dropping.includes(other) &&
          table.schema.foreignKeys.some((foreignKey) => foreignKey.references.table === name),
      )
      if (referencing !== undefined) {
        throw this.#refuse(
          `dropping table ${name}, which table ${referencing[0]} references by a foreign key, is refused (SPEC.md §8)`,
        )
      }
      dropping.push(name)
    }
    return dropping.length === 0 ? { kind: "noop" } : { kind: "dropTable", tables: dropping }
  }

  #planAlterTable(statement: Record<string, unknown>): StatementPlan {
    const name = String((statement["table"] as { tableid?: unknown })?.tableid ?? "")
    const added = statement["addcolumn"] as Record<string, unknown> | undefined
    if (added === undefined) {
      const change = statement["renameto"]
        ? "RENAME TO"
        : statement["renamecolumn"]
          ? "RENAME COLUMN"
          : statement["dropcolumn"]
            ? "DROP COLUMN"
            : "MODIFY COLUMN"
      throw this.#refuse(
        `ALTER TABLE … ${change} is not accepted by the structured writer yet (SPEC.md §14)`,
      )
    }
    const table = this.#tables.get(name)
    if (table === undefined) throw this.#refuse(`table ${name} is not in the structured catalog`)
    const columnName = String(added["columnid"] ?? "")
    this.#identifier("column", columnName)
    for (const member of Object.keys(added)) {
      if (!["columnid", "dbtypeid", "dbsize", "dbprecision"].includes(member)) {
        throw this.#refuse(
          `ALTER TABLE … ADD COLUMN with ${member === "default" ? "a default" : `a constraint (${member})`} is refused (PG-5)`,
        )
      }
    }
    if (table.schema.columns.some((column) => column.name === columnName)) {
      throw this.#refuse(`column ${columnName} already exists in ${name}`)
    }
    return {
      column: { name: columnName, type: this.#declaredType(added) },
      kind: "addColumn",
      table: name,
    }
  }

  #planCreateIndex(statement: Record<string, unknown>): StatementPlan {
    const name = String(statement["indexid"] ?? "")
    const tableName = String((statement["table"] as { tableid?: unknown })?.tableid ?? "")
    this.#identifier("index", name)
    const table = this.#tables.get(tableName)
    if (table === undefined)
      throw this.#refuse(`table ${tableName} is not in the structured catalog`)
    if (table.indexes.some((index) => index.name === name)) {
      throw this.#refuse(`index ${name} already exists on ${tableName}`)
    }
    const columns = this.#plainColumns(statement["columns"], `index ${name}`)
    if (!columns.every((column) => table.schema.columns.some((known) => known.name === column))) {
      throw this.#refuse(`index ${name} names an unknown column`)
    }
    return {
      index: { columns, name, unique: statement["unique"] === true },
      kind: "createIndex",
      table: tableName,
    }
  }

  #plainColumns(value: unknown, what: string): string[] {
    const items = Array.isArray(value) ? value : []
    const columns = items.map((item) => {
      const expression = (item as { expression?: unknown }).expression
      const column = expression as { columnid?: unknown; tableid?: unknown } | undefined
      if (!(expression instanceof AST.Column) || typeof column?.columnid !== "string") {
        throw this.#refuse(`${what} is over an expression, not plain columns`)
      }
      return column.columnid
    })
    if (columns.length === 0) throw this.#refuse(`${what} names no column`)
    for (const column of columns) this.#identifier("column", column)
    return columns
  }

  #declaredType(column: Record<string, unknown>): string | null {
    const id = typeof column["dbtypeid"] === "string" ? column["dbtypeid"].toUpperCase() : ""
    if (id === "") return null
    const size = column["dbsize"]
    const precision = column["dbprecision"]
    const type =
      typeof size === "number"
        ? typeof precision === "number"
          ? `${id}(${size},${precision})`
          : `${id}(${size})`
        : id
    if (!/^[A-Z][A-Z0-9_]*(\([0-9]{1,9}(,[0-9]{1,9})?\))?$/.test(type)) {
      throw this.#refuse(`column type ${JSON.stringify(type)} is outside the portable type rule`)
    }
    return type
  }

  #constantDefault(column: string, value: unknown): EncodedValue {
    if (value instanceof AST.NullValue) return null
    if (
      value instanceof AST.NumValue ||
      value instanceof AST.StringValue ||
      value instanceof AST.LogicValue
    ) {
      return this.#encode((value as { value?: unknown }).value, `the default of ${column}`)
    }
    throw this.#refuse(`column ${column} declares an expression default (SPEC.md §14)`)
  }

  #checkText(expression: unknown): string {
    const text =
      expression !== null && typeof expression === "object" ? String(expression.toString()) : ""
    if (text.length === 0) throw this.#refuse("a CHECK constraint has no expression")
    return text
  }

  #refuseReferentialActions(reference: Record<string, unknown>, what: string): void {
    if (reference["ondelete"] !== undefined || reference["onupdate"] !== undefined) {
      throw this.#refuse(
        `${what} declares a referential action, which the engine would silently discard (PG-3)`,
      )
    }
  }

  #assertNewTableName(name: string): void {
    this.#identifier("table", name)
    const folded = name.toLowerCase()
    if (RESERVED_TABLE_NAMES.has(folded)) {
      throw this.#refuse(`table name ${name} is reserved (SPEC.md §4)`)
    }
    const clash = [...this.#tables.keys()].find((existing) => existing.toLowerCase() === folded)
    if (clash !== undefined) {
      throw this.#refuse(`table ${name} would collide with table ${clash} ignoring ASCII case`)
    }
  }

  #identifier(kind: string, name: string): void {
    try {
      assertIdentifier(kind, name)
    } catch (error: unknown) {
      throw this.#refuse(error instanceof Error ? error.message : String(error))
    }
  }

  #encode(value: unknown, where: string): EncodedValue {
    try {
      return encodeValue(value)
    } catch (error: unknown) {
      if (error instanceof StructuredFormatError) {
        throw this.#refuse(`${where}: ${error.message}`)
      }
      throw error
    }
  }

  // ------------------------------------------------------------------- hooks

  #engineTables(): EngineTables {
    return this.#db.tables as unknown as EngineTables
  }

  #hookTables(): void {
    for (const [name, table] of Object.entries(this.#engineTables())) {
      const owner = hookedTables.get(table)
      if (owner === this) continue
      if (owner !== undefined) throw this.#refuse(`table ${name} is captured by another session`)
      this.#hook(name, table)
      hookedTables.set(table, this)
    }
  }

  #hook(name: string, table: EngineTable): void {
    const capture = this
    const { insert, update } = table
    const remove = table.delete
    const removeAll = table.deleteall
    this.#unhooks.push(() => {
      if (insert !== undefined) table.insert = insert
      if (update !== undefined) table.update = update
      if (remove !== undefined) table.delete = remove
      if (removeAll !== undefined) table.deleteall = removeAll
      if (hookedTables.get(table) === capture) hookedTables.delete(table)
    })
    if (typeof insert === "function") {
      table.insert = function (this: EngineTable, ...args: unknown[]) {
        const data = this.data
        const length = data.length
        const result = insert.apply(this, args)
        if (this.data === data && data.length === length + 1 && data[length] === args[0]) {
          capture.#recordInsert(name, args[0] as Record<string, unknown>)
        } else if (this.data !== data || data.length !== length) {
          capture.#anomaly ??= `an insert into ${name} changed its rows in a way the hooks did not observe`
        }
        return result
      }
    }
    if (typeof update === "function") {
      table.update = function (this: EngineTable, ...args: unknown[]) {
        const index = args[1] as number
        const before = this.data[index]
        const result = update.apply(this, args)
        const after = this.data[index]
        if (before !== undefined && after !== undefined && after !== before) {
          capture.#recordUpdate(name, before, after)
        }
        return result
      }
    }
    if (typeof remove === "function") {
      table.delete = function (this: EngineTable, ...args: unknown[]) {
        const row = this.data[args[0] as number]
        const result = remove.apply(this, args)
        if (result !== false && row !== undefined) capture.#recordDelete(name, row)
        return result
      }
    }
    if (typeof removeAll === "function") {
      table.deleteall = function (this: EngineTable, ...args: unknown[]) {
        for (const row of [...this.data]) capture.#recordDelete(name, row)
        return removeAll.apply(this, args)
      }
    }
  }

  #effect(name: string): { inserted: number; deleted: number } {
    let effect = this.#effects.get(name)
    if (effect === undefined) {
      effect = { deleted: 0, inserted: 0 }
      this.#effects.set(name, effect)
    }
    return effect
  }

  #catalogTable(name: string): MutableTable {
    const table = this.#tables.get(name)
    if (table === undefined) throw this.#refuse(`table ${name} is not in the structured catalog`)
    return table
  }

  #encodeRow(name: string, table: MutableTable, row: Record<string, unknown>): EncodedRow {
    const encoded: Record<string, EncodedValue> = Object.create(null)
    for (const column of table.schema.columns) {
      encoded[column.name] = this.#encode(row[column.name], `${name}.${column.name}`)
    }
    for (const member of Object.keys(row)) {
      if (row[member] !== undefined && !(member in encoded)) {
        throw this.#refuse(`a row of ${name} holds a value for ${member}, which is not a column`)
      }
    }
    return encoded
  }

  #key(name: string, table: MutableTable, row: EncodedRow): EncodedValue[] {
    return table.schema.primaryKey.map((column) => {
      const value = row[column] ?? null
      if (value === null) {
        throw this.#refuse(
          `a row of ${name} has a NULL primary-key value in ${column} (SPEC.md §7)`,
        )
      }
      return value
    })
  }

  #recordInsert(name: string, row: Record<string, unknown>): void {
    try {
      const table = this.#catalogTable(name)
      const encoded = this.#encodeRow(name, table, row)
      if (table.schema.primaryKey.length > 0) {
        this.#key(name, table, encoded)
        this.#operations.push({ op: "insert", row: encoded, table: name })
      } else {
        const rid = table.nextRid ?? 1
        table.nextRid = rid + 1
        this.#rowIds.set(row, rid)
        this.#operations.push({ op: "insert", rid, row: encoded, table: name })
      }
      this.#effect(name).inserted += 1
    } catch (error: unknown) {
      this.#anomaly ??= error instanceof Error ? error.message : String(error)
    }
  }

  #recordUpdate(name: string, before: Record<string, unknown>, after: Record<string, unknown>) {
    try {
      const table = this.#catalogTable(name)
      const old = this.#encodeRow(name, table, before)
      const next = this.#encodeRow(name, table, after)
      const changed = table.schema.columns
        .map((column) => column.name)
        .filter((column) => !sameValue(old[column] ?? null, next[column] ?? null))
      let address: { key: EncodedValue[] } | { rid: number }
      if (table.schema.primaryKey.length > 0) {
        address = { key: this.#key(name, table, old) }
        this.#key(name, table, next)
      } else {
        const rid = this.#rowIds.get(before)
        if (rid === undefined) throw this.#refuse(`an updated row of ${name} has no row id`)
        this.#rowIds.set(after, rid)
        address = { rid }
      }
      if (changed.length === 0) return
      const pick = (row: EncodedRow) =>
        Object.fromEntries(changed.map((column) => [column, row[column] ?? null]))
      this.#operations.push({
        ...address,
        after: pick(next),
        before: pick(old),
        op: "update",
        table: name,
      })
    } catch (error: unknown) {
      this.#anomaly ??= error instanceof Error ? error.message : String(error)
    }
  }

  #recordDelete(name: string, row: Record<string, unknown>): void {
    try {
      const table = this.#catalogTable(name)
      const before = this.#encodeRow(name, table, row)
      if (table.schema.primaryKey.length > 0) {
        this.#operations.push({
          before,
          key: this.#key(name, table, before),
          op: "delete",
          table: name,
        })
      } else {
        const rid = this.#rowIds.get(row)
        if (rid === undefined) throw this.#refuse(`a deleted row of ${name} has no row id`)
        this.#operations.push({ before, op: "delete", rid, table: name })
      }
      this.#effect(name).deleted += 1
    } catch (error: unknown) {
      this.#anomaly ??= error instanceof Error ? error.message : String(error)
    }
  }

  // ------------------------------------------------------- reconciliation

  #assertCatalogMatchesEngine(): void {
    const tables = this.#engineTables()
    const names = Object.keys(tables)
    if (names.length !== this.#tables.size || !names.every((name) => this.#tables.has(name))) {
      throw this.#refuse("the staged engine tables differ from the structured catalog")
    }
    for (const [name, table] of Object.entries(tables)) {
      const catalog = this.#catalogTable(name)
      if (table.view === true) throw this.#refuse(`table ${name} is a view`)
      const engineColumns = table.columns.map((column) => column.columnid).join("\u0000")
      const catalogColumns = catalog.schema.columns.map((column) => column.name).join("\u0000")
      if (engineColumns !== catalogColumns) {
        throw this.#refuse(`the engine columns of ${name} differ from the structured catalog`)
      }
    }
  }

  #census(plan: StatementPlan | undefined): Census {
    const census = new Map<string, TableCensus>()
    this.#effects = new Map()
    for (const [name, table] of Object.entries(this.#engineTables())) {
      census.set(name, {
        columns: table.columns.map((column) => column.columnid).join("\u0000"),
        data: table.data,
        identities: new Map(
          Object.entries(table.identities ?? {}).map(([column, identity]) => [
            column,
            identity.value,
          ]),
        ),
        indexes: new Set([
          ...Object.keys(table.inddefs ?? {}),
          ...Object.keys(table.uniqdefs ?? {}),
        ]),
        length: table.data.length,
        preImage: plan?.kind === "data" && plan.clears === name ? [...table.data] : null,
        table,
      })
    }
    return census
  }

  #reconcile(plan: StatementPlan, census: Census): void {
    this.#throwRefusal()
    const tables = this.#engineTables()
    const now = new Set(Object.keys(tables))
    const added = [...now].filter((name) => !census.has(name))
    const removed = [...census.keys()].filter((name) => !now.has(name))
    const expectAdded: readonly string[] = plan.kind === "createTable" ? [plan.table] : []
    const expectRemoved: readonly string[] = plan.kind === "dropTable" ? plan.tables : []
    if (
      added.join("\u0000") !== expectAdded.join("\u0000") ||
      [...removed].sort().join("\u0000") !== [...expectRemoved].sort().join("\u0000")
    ) {
      throw this.#refuse(
        `the statement added tables [${added.join(", ")}] and removed [${removed.join(", ")}], which is not what it declares`,
      )
    }
    for (const name of expectRemoved) {
      const before = census.get(name) as TableCensus
      if (this.#effects.has(name)) throw this.#refuse(`dropped table ${name} also changed rows`)
      this.#operations.push({ op: "dropTable", rowCount: before.length, table: name })
      this.#tables.delete(name)
    }
    if (plan.kind === "createTable") {
      const table = tables[plan.table] as EngineTable
      const engineColumns = table.columns.map((column) => column.columnid).join("\u0000")
      const declared = plan.schema.columns.map((column) => column.name).join("\u0000")
      const engineKey = [...(table.pk?.columns ?? [])].join("\u0000")
      if (engineColumns !== declared || engineKey !== plan.schema.primaryKey.join("\u0000")) {
        throw this.#refuse(`the engine created ${plan.table} differently from its declaration`)
      }
      if (table.data.length !== 0) throw this.#refuse(`new table ${plan.table} holds rows`)
      this.#operations.push({ op: "createTable", schema: plan.schema, table: plan.table })
      this.#tables.set(plan.table, {
        indexes: [],
        nextRid: plan.schema.primaryKey.length === 0 ? 1 : null,
        schema: plan.schema,
      })
    }
    for (const [name, before] of census) {
      if (!now.has(name)) continue
      const table = tables[name] as EngineTable
      if (table !== before.table) throw this.#refuse(`table ${name} was replaced`)
      const columns = table.columns.map((column) => column.columnid).join("\u0000")
      if (plan.kind === "addColumn" && plan.table === name) {
        if (columns !== `${before.columns}\u0000${plan.column.name}`) {
          throw this.#refuse(`the engine did not append column ${plan.column.name} to ${name}`)
        }
        // AlaSQL keeps an ADD COLUMN type as written (`int`) but upper-cases
        // CREATE TABLE types, and its insert coercion matches the upper-case
        // name only. The journal records the normalized type, which replay
        // materializes, so the writer's column takes that same form: later
        // inserts coerce alike before and after reopen.
        normalizeColumnType(table, plan.column.name)
        const catalog = this.#catalogTable(name)
        catalog.schema = {
          ...catalog.schema,
          columns: [
            ...catalog.schema.columns,
            { name: plan.column.name, notNull: false, type: plan.column.type },
          ],
        }
        this.#operations.push({
          column: { name: plan.column.name, notNull: false, type: plan.column.type },
          op: "addColumn",
          table: name,
        })
      } else if (columns !== before.columns) {
        throw this.#refuse(`the columns of ${name} changed unexpectedly`)
      }
      const indexes = new Set([
        ...Object.keys(table.inddefs ?? {}),
        ...Object.keys(table.uniqdefs ?? {}),
      ])
      const newIndexes = [...indexes].filter((index) => !before.indexes.has(index))
      const expected = plan.kind === "createIndex" && plan.table === name ? [plan.index.name] : []
      if (
        newIndexes.join("\u0000") !== expected.join("\u0000") ||
        [...before.indexes].some((index) => !indexes.has(index))
      ) {
        throw this.#refuse(`the indexes of ${name} changed unexpectedly`)
      }
      if (plan.kind === "createIndex" && plan.table === name) {
        this.#catalogTable(name).indexes.push(plan.index)
        this.#operations.push({ index: plan.index, op: "createIndex", table: name })
      }
      this.#reconcileRows(name, table, before)
      this.#reconcileIdentity(name, table, before)
    }
  }

  #reconcileRows(name: string, table: EngineTable, before: TableCensus): void {
    const effect = this.#effects.get(name) ?? { deleted: 0, inserted: 0 }
    const length = table.data.length
    if (
      before.preImage !== null &&
      length === 0 &&
      effect.inserted === 0 &&
      effect.deleted === 0 &&
      before.length > 0
    ) {
      // TRUNCATE and an unconditional DELETE empty the table without row hooks.
      for (const row of before.preImage) this.#recordDelete(name, row)
      this.#throwRefusal()
      return
    }
    if (length !== before.length + effect.inserted - effect.deleted) {
      throw this.#refuse(
        `table ${name} went from ${before.length} to ${length} rows, but the engine reported ${effect.inserted} inserts and ${effect.deleted} deletes`,
      )
    }
  }

  #reconcileIdentity(name: string, table: EngineTable, before: TableCensus): void {
    const catalog = this.#catalogTable(name)
    const identity = catalog.schema.identity
    const columns = Object.keys(table.identities ?? {})
    if (
      columns.length !== (identity === null ? 0 : 1) ||
      (identity !== null && columns[0] !== identity.column)
    ) {
      throw this.#refuse(`the identity counters of ${name} differ from its declaration`)
    }
    if (identity === null) return
    const next = table.identities[identity.column]?.value
    const previous = before.identities.get(identity.column)
    if (typeof next !== "number" || !Number.isFinite(next)) {
      throw this.#refuse(`the identity counter of ${name} is not a finite number`)
    }
    if (previous !== next) {
      this.#operations.push({ column: identity.column, next, op: "setIdentity", table: name })
    }
  }
}

function parseStatements(normalized: string, sql: string): readonly unknown[] {
  try {
    return (alasql.parse(normalized) as unknown as { statements: readonly unknown[] }).statements
  } catch (error: unknown) {
    throw new SqlExecutionError(sql, error instanceof Error ? error.message : String(error))
  }
}

function statementName(statement: unknown): string {
  for (const [name, type] of Object.entries(yy)) {
    if (
      typeof type === "function" &&
      typeof type.prototype === "object" &&
      type.prototype !== null &&
      statement instanceof type
    ) {
      return name
    }
  }
  return "unknown"
}

/**
 * Runs `run` while every assignment to `alasql.res` (one per statement of a
 * multi-statement call, then the array of results) calls `boundary` first.
 * The property is restored exactly afterwards. Synchronous only.
 */
function withResultAssignments<T>(boundary: () => void, run: () => T): T {
  const target = alasql as unknown as Record<string, unknown>
  const descriptor = Object.getOwnPropertyDescriptor(target, "res")
  if (descriptor !== undefined && (!("value" in descriptor) || descriptor.configurable !== true)) {
    throw new Error("alasql.res is not a configurable data property")
  }
  let value: unknown = descriptor?.value
  Object.defineProperty(target, "res", {
    configurable: true,
    enumerable: true,
    get: () => value,
    set: (next: unknown) => {
      boundary()
      value = next
    },
  })
  try {
    return run()
  } finally {
    Object.defineProperty(target, "res", {
      configurable: true,
      enumerable: true,
      value,
      writable: true,
    })
  }
}

/**
 * Upper-cases the engine type name of one column (both column lists), as
 * AlaSQL's CREATE TABLE already does, so it equals the journal's normalized
 * type that replay materializes (see the `addColumn` capture).
 */
function normalizeColumnType(table: EngineTable, column: string): void {
  const xcolumns = (table as { xcolumns?: Record<string, EngineColumn> }).xcolumns
  for (const entry of [
    table.columns.find((item) => item.columnid === column),
    xcolumns?.[column],
  ]) {
    const holder = entry as { dbtypeid?: unknown } | undefined
    if (holder !== undefined && typeof holder.dbtypeid === "string") {
      holder.dbtypeid = holder.dbtypeid.toUpperCase()
    }
  }
}
