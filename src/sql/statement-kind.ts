import alasql from "alasql"

/**
 * What a SQL call would do if executed, decided from AlaSQL's own parse of the
 * whole call (every statement, comments removed) before anything runs:
 *
 * - `read`: exactly one query (`SELECT`, optionally `WITH` / `UNION`) built
 *   only from read-only expression nodes, with no `INTO` target.
 * - `write`: the call contains a statement that changes data or schema (DML,
 *   DDL, `SELECT ... INTO`), anywhere in it, including after a read.
 * - `unsupported`: anything else (several reads, procedural or session
 *   statements, embedded JavaScript, external data sources, unparseable SQL).
 *
 * Revision-aware databases execute only `read` on their pinned state; the
 * `write` statements are the ones exact-base publication (#10) will stage.
 */
export type GitDbStatementKind =
  | { readonly kind: "read" }
  | { readonly kind: "write" }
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
    } else if (
      unsupported === null &&
      isParserNode(value) &&
      !READ_NODES.some((type) => value instanceof type)
    ) {
      unsupported = `it contains a ${parserNodeName(value)} statement or expression`
    }
    if (unsupported === null && !readsOnlyDatabaseTables(value)) {
      unsupported = "it reads from a source other than database tables and subqueries"
    }
    for (const child of Object.values(value)) {
      visit(child)
    }
  }
  statements.forEach(visit)
  if (writes) {
    return { kind: "write" }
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
