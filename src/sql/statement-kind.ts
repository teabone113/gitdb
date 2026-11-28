import alasql from "alasql"

/**
 * What a SQL call would do if executed, decided from AlaSQL's own parse of the
 * whole call (every statement, comments removed) before anything runs:
 *
 * - `read`: exactly one query (`SELECT`, optionally `WITH` / `UNION`) built
 *   only from read-only expression nodes, with no `INTO` target.
 * - `write`: the call changes data or schema (DML, DDL, `SELECT ... INTO` a
 *   table), anywhere in it, including after a read, and its effect is fully
 *   determined by its SQL text and the database it runs on: every statement
 *   is a supported write or a query, it reads only database tables and
 *   subqueries, and it holds no parameters, variables or embedded JavaScript.
 *   Replaying its journal entry on the same state therefore yields the same
 *   state. `schema` is set when it changes the schema; such a call is always
 *   a single statement.
 * - `unsupported`: anything else (several reads, procedural or session
 *   statements, embedded JavaScript, external data sources or sinks, a write
 *   its journal could not reproduce, unparseable SQL).
 *
 * Revision-aware databases execute `read` on their committed (or, inside a
 * transaction, staged) state and stage `write` for exact-base publication;
 * `unsupported` is refused before anything executes.
 */
export type GitDbStatementKind =
  | { readonly kind: "read" }
  | { readonly kind: "write"; readonly schema: boolean }
  | { readonly kind: "unsupported"; readonly reason: string }

type AstClass = abstract new (...args: never[]) => unknown

const yy = (alasql as unknown as { yy: Record<string, AstClass | undefined> }).yy

function classes(names: readonly string[]): readonly AstClass[] {
  return names.map((name) => {
    const found = yy[name]
    if (found === undefined) {
      throw new Error(`alasql parser node ${name} is unavailable`)
    }
    return found
  })
}

const QUERY = classes(["Select", "WithSelect"])

/** Expression and query nodes a read may contain; any other parser node is not a read. */
const READ_NODES = classes([
  "Select",
  "WithSelect",
  "Union",
  "Apply",
  "Over",
  "AggrValue",
  "ArrayValue",
  "Column",
  "DomainValueValue",
  "ExistsValue",
  "Expression",
  "GroupExpression",
  "Join",
  "Literal",
  "LogicValue",
  "NullValue",
  "NumValue",
  "Op",
  "OrderExpression",
  "ParamValue",
  "StringValue",
  "Table",
  "UniOp",
  "VarValue",
  "FuncValue",
  "CaseValue",
  "Json",
  "Convert",
])

/** Statements that change data or schema. */
const WRITE_NODES = classes([
  "Insert",
  "Update",
  "Delete",
  "Merge",
  "CreateTable",
  "DropTable",
  "TruncateTable",
  "AlterTable",
  "CreateIndex",
  "DropIndex",
  "Reindex",
  "CreateTrigger",
  "DropTrigger",
  "CreateVertex",
  "CreateEdge",
  "CreateGraph",
  "CreateDatabase",
  "DropDatabase",
  "AttachDatabase",
  "DetachDatabase",
  "View",
])

/** Data writes whose journal entry reproduces them exactly. */
const DATA_WRITES = classes(["Insert", "Update", "Delete", "TruncateTable"])

/** Schema writes whose journal entry reproduces them exactly. */
const SCHEMA_WRITES = classes([
  "CreateTable",
  "DropTable",
  "AlterTable",
  "CreateIndex",
  "DropIndex",
  "Reindex",
  "View",
])

/** Nodes whose value comes from outside the SQL text, so a journal cannot reproduce them. */
const EXTERNAL_VALUES = classes(["ParamValue", "VarValue", "JavaScript", "FromData"])

/** Functions whose result depends on when or where they run, so a replay would differ. */
const NONDETERMINISTIC_FUNCTIONS = new Set([
  "CURRENT_DATE",
  "CURRENT_TIME",
  "CURRENT_TIMESTAMP",
  "GEN_RANDOM_UUID",
  "GETDATE",
  "NEWID",
  "NOW",
  "RAND",
  "RANDOM",
  "UUID",
])

const [FUNC_VALUE] = classes(["FuncValue"]) as [AstClass]

const EXTERNAL_SOURCE = "it reads from a source other than database tables and subqueries"

const CACHE_LIMIT = 512
const cache = new Map<string, GitDbStatementKind>()

/** Classifies a (normalized) SQL call without executing it; see `GitDbStatementKind`. */
export function classifyStatement(sql: string): GitDbStatementKind {
  const cached = cache.get(sql)
  if (cached !== undefined) {
    return cached
  }
  const kind = classify(sql)
  if (cache.size >= CACHE_LIMIT) {
    cache.clear()
  }
  cache.set(sql, kind)
  return kind
}

function classify(sql: string): GitDbStatementKind {
  let statements: readonly unknown[]
  try {
    statements = (alasql.parse(sql) as unknown as { statements: readonly unknown[] }).statements
  } catch (error: unknown) {
    return {
      kind: "unsupported",
      reason: `it cannot be parsed: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  let unsupported: string | null = null
  let writes = false
  let unreproducible: string | null = null
  const seen = new Set<object>()
  const visit = (value: unknown): void => {
    if (value === null || typeof value !== "object" || seen.has(value)) {
      return
    }
    seen.add(value)
    if (Array.isArray(value)) {
      value.forEach(visit)
      return
    }
    if (WRITE_NODES.some((type) => value instanceof type)) {
      writes = true
    } else if (QUERY.some((type) => value instanceof type) && "into" in value && value.into) {
      writes = true
      if (!(value.into instanceof TABLE)) {
        unreproducible ??= "it writes query results somewhere other than a database table"
      }
    } else if (
      unsupported === null &&
      isParserNode(value) &&
      !READ_NODES.some((type) => value instanceof type)
    ) {
      unsupported = `it contains a ${parserNodeName(value)} statement or expression`
    }
    if (!readsOnlyDatabaseTables(value)) {
      unsupported ??= EXTERNAL_SOURCE
      unreproducible ??= EXTERNAL_SOURCE
    }
    if (EXTERNAL_VALUES.some((type) => value instanceof type)) {
      unreproducible ??= `it contains a ${parserNodeName(value)} whose value is not part of the SQL`
    } else if (value instanceof FUNC_VALUE) {
      const name = String((value as { funcid?: unknown }).funcid ?? "").toUpperCase()
      if (NONDETERMINISTIC_FUNCTIONS.has(name)) {
        unreproducible ??= `its ${name}() result would differ when the journal is replayed`
      }
    }
    for (const child of Object.values(value)) {
      visit(child)
    }
  }
  statements.forEach(visit)
  if (writes) {
    return classifyWrite(statements, unreproducible)
  }
  if (unsupported !== null) {
    return { kind: "unsupported", reason: unsupported }
  }
  if (statements.length !== 1) {
    return {
      kind: "unsupported",
      reason: `it has ${statements.length} statements; a read executes exactly one query`,
    }
  }
  if (!QUERY.some((type) => statements[0] instanceof type)) {
    return { kind: "unsupported", reason: "it is not a query" }
  }
  return { kind: "read" }
}

/**
 * A write call is publishable only when its journal entry alone reproduces it
 * (see `GitDbStatementKind`). Schema changes stand alone, so the schema a
 * staged copy replays never carries data statements with it.
 */
function classifyWrite(
  statements: readonly unknown[],
  unreproducible: string | null,
): GitDbStatementKind {
  const refuse = (reason: string): GitDbStatementKind => ({
    kind: "unsupported",
    reason: `a revision-aware write must be reproducible from its journal entry, and ${reason}`,
  })
  if (unreproducible !== null) {
    return refuse(unreproducible)
  }
  let schema = false
  for (const statement of statements) {
    if (SCHEMA_WRITES.some((type) => statement instanceof type)) {
      schema = true
    } else if (
      !DATA_WRITES.some((type) => statement instanceof type) &&
      !QUERY.some((type) => statement instanceof type)
    ) {
      return refuse(
        `it contains a ${typeof statement === "object" && statement !== null ? parserNodeName(statement) : "non-SQL"} statement`,
      )
    }
  }
  if (schema && statements.length !== 1) {
    return refuse("a schema change must be the only statement of its SQL call")
  }
  return { kind: "write", schema }
}

const [SELECT, TABLE, JOIN] = classes(["Select", "Table", "Join"]) as [AstClass, AstClass, AstClass]

/** A query reads only tables and subqueries: no files, URLs, parameters or functions as sources. */
function readsOnlyDatabaseTables(value: object): boolean {
  const source = (item: unknown) =>
    item instanceof TABLE || QUERY.some((type) => item instanceof type)
  if (value instanceof SELECT) {
    const from = (value as { from?: unknown }).from
    return from === undefined || (Array.isArray(from) && from.every(source))
  }
  if (value instanceof JOIN) {
    const join = value as { table?: unknown; select?: unknown; func?: unknown; param?: unknown }
    return (
      join.func === undefined &&
      join.param === undefined &&
      (join.table === undefined || source(join.table)) &&
      (join.select === undefined || source(join.select))
    )
  }
  return true
}

/** Every AlaSQL parser node class, by name. */
const PARSER_NODES: readonly (readonly [string, AstClass])[] = Object.entries(yy).flatMap(
  ([name, type]) =>
    typeof type === "function" &&
    typeof (type as { prototype?: unknown }).prototype === "object" &&
    /^[A-Z]/.test(name)
      ? [[name, type] as const]
      : [],
)

function isParserNode(value: object): boolean {
  return PARSER_NODES.some(([, type]) => value instanceof type)
}

function parserNodeName(value: object): string {
  return PARSER_NODES.find(([, type]) => value instanceof type)?.[0] ?? "non-query"
}
