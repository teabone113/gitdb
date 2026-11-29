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
 *   The policy is fail-closed: every function it calls, anywhere (values,
 *   predicates, subqueries, column defaults and checks), must be a known
 *   deterministic AlaSQL built-in that AlaSQL still resolves to its original
 *   implementation, so application-registered or overridden functions,
 *   user aggregates, clock, random, UUID and date functions, date casts and
 *   JavaScript property access (`->`, `!`) are refused. This is checked at
 *   every call against AlaSQL's current function tables. Replaying its journal entry on the same state therefore yields the same
 *   state. `schema` is set when it changes the schema; such a call is always
 *   a single statement.
 * - `unsupported`: anything else (several reads, procedural or session
 *   statements, embedded JavaScript, external data sources or sinks, a write
 *   its journal could not reproduce, unparseable SQL), and any call that
 *   names a database explicitly (`otherdb.table`, anywhere: sources, targets,
 *   subqueries, views, foreign keys; see `databaseQualifier`). AlaSQL keeps
 *   every database of the process in one registry, so such a name would read
 *   state outside the pinned revision or write past the staged copy.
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

/**
 * Built-in functions a write may call: AlaSQL's own compiled (`stdlib`) or
 * runtime (`stdfn`) implementations whose result depends only on their
 * arguments, on every machine. Everything else is refused in a write
 * (fail-closed): functions registered or overridden by the application
 * (`alasql.fn`, which AlaSQL consults first), user aggregates, and built-ins
 * whose result depends on when, where or in which time zone they run (clock,
 * random, UUID, session, date parsing and date arithmetic).
 */
const DETERMINISTIC_STDLIB = [
  "ABS",
  "CEIL",
  "CEILING",
  "EXP",
  "FLOOR",
  "GREATEST",
  "IFNULL",
  "IIF",
  "INSTR",
  "ISNULL",
  "LCASE",
  "LEAST",
  "LEN",
  "LENGTH",
  "LOWER",
  "LTRIM",
  "MAX",
  "MID",
  "MIN",
  "NULLIF",
  "POWER",
  "ROUND",
  "RTRIM",
  "SQRT",
  "SUBSTR",
  "SUBSTRING",
  "TRIM",
  "UCASE",
  "UPPER",
] as const
const DETERMINISTIC_STDFN = [
  "ASCII",
  "CHAR",
  "COALESCE",
  "CONCAT",
  "CONCAT_WS",
  "REGEXP_LIKE",
  "REPLACE",
] as const

type BuiltinLibrary = Record<string, unknown>
const alasqlLibraries = alasql as unknown as {
  readonly fn: BuiltinLibrary
  readonly stdfn: BuiltinLibrary
  readonly stdlib: BuiltinLibrary
}

/**
 * The implementations captured when this module loaded. A write may call a
 * built-in only while AlaSQL still resolves it to exactly this implementation.
 */
type Builtin = { readonly impl: unknown; readonly library: "stdfn" | "stdlib" }
const BUILTINS: ReadonlyMap<string, Builtin> = new Map<string, Builtin>([
  ...DETERMINISTIC_STDLIB.map((name): [string, Builtin] => [
    name,
    { impl: alasqlLibraries.stdlib[name], library: "stdlib" },
  ]),
  ...DETERMINISTIC_STDFN.map((name): [string, Builtin] => [
    name,
    { impl: alasqlLibraries.stdfn[name], library: "stdfn" },
  ]),
])

/** Casts whose result depends on date parsing (time zone) or a formatting style. */
const DATE_TYPES = new Set(["DATE", "DATETIME", "DATETIME2", "SMALLDATETIME", "TIME", "TIMESTAMP"])

/**
 * Why a write calling `funcid` is not reproducible from its journal entry, or
 * `null` when AlaSQL resolves the call to a deterministic built-in. Decided
 * from AlaSQL's current function tables at every call, so a function
 * registered or overridden after a statement was first classified is refused.
 */
function functionRefusal(funcid: string): string | null {
  const name = funcid.toUpperCase()
  if (funcid in alasqlLibraries.fn) {
    return `it calls ${funcid}(), a function registered with AlaSQL by the application rather than a known deterministic built-in`
  }
  const builtin = BUILTINS.get(name)
  if (builtin === undefined) {
    return `its ${name}() is not a known deterministic built-in, so its result could differ when the journal is replayed`
  }
  const current =
    builtin.library === "stdlib" ? alasqlLibraries.stdlib[name] : alasqlLibraries.stdfn[name]
  if (builtin.impl === undefined || current !== builtin.impl) {
    return `its built-in ${name}() has been replaced, so its result could differ when the journal is replayed`
  }
  return null
}

const [FUNC_VALUE, OP, CONVERT] = classes(["FuncValue", "Op", "Convert"]) as [
  AstClass,
  AstClass,
  AstClass,
]

const EXTERNAL_SOURCE = "it reads from a source other than database tables and subqueries"

const CACHE_LIMIT = 512
const cache = new Map<string, Classified>()

/** Classifies a (normalized) SQL call without executing it; see `GitDbStatementKind`. */
export function classifyStatement(sql: string): GitDbStatementKind {
  let classified = cache.get(sql)
  if (classified === undefined) {
    classified = classify(sql)
    if (cache.size >= CACHE_LIMIT) {
      cache.clear()
    }
    cache.set(sql, classified)
  }
  const { functions, kind } = classified
  if (kind.kind !== "write") {
    return kind
  }
  // Decided at every call, not cached: the application may register or
  // override an AlaSQL function at any time.
  for (const funcid of functions) {
    const refusal = functionRefusal(funcid)
    if (refusal !== null) {
      return refuseWrite(refusal)
    }
  }
  return kind
}

/**
 * Why a database whose schema was built by `schemaStatements` (in order)
 * cannot take reproducible writes, or `null` when every statement is itself
 * a reproducible write under the current function policy. A write that is
 * reproducible on its own still runs the defaults, checks, triggers and views
 * of the schema it writes to, so a schema holding an unreproducible effect
 * (for example a trigger, or a default calling an application function,
 * created before this policy applied) refuses every write.
 */
export function schemaWriteRefusal(schemaStatements: readonly string[]): string | null {
  for (const statement of schemaStatements) {
    const kind = classifyStatement(statement)
    if (kind.kind !== "write") {
      return `its schema was built by ${JSON.stringify(statement)}, which ${kind.kind === "unsupported" ? kind.reason.replace(/^a revision-aware write must be reproducible from its journal entry, and /, "") : "is not a write"}`
    }
  }
  return null
}

type Classified = {
  /** The classification from the parse alone. */
  readonly kind: GitDbStatementKind
  /** `funcid` of every function call in the parse, checked against the policy at each call. */
  readonly functions: readonly string[]
}

function refuseWrite(reason: string): GitDbStatementKind {
  return {
    kind: "unsupported",
    reason: `a revision-aware write must be reproducible from its journal entry, and ${reason}`,
  }
}

function classify(sql: string): Classified {
  let statements: readonly unknown[]
  try {
    statements = (alasql.parse(sql) as unknown as { statements: readonly unknown[] }).statements
  } catch (error: unknown) {
    return {
      functions: [],
      kind: {
        kind: "unsupported",
        reason: `it cannot be parsed: ${error instanceof Error ? error.message : String(error)}`,
      },
    }
  }
  let unsupported: string | null = null
  let writes = false
  let unreproducible: string | null = null
  const functions = new Set<string>()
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
    const qualifier = databaseQualifierOf(value)
    if (qualifier !== null) {
      const reason = `it ${qualifier}, and a revision-aware database reads and writes only its own pinned tables`
      unsupported ??= reason
      unreproducible ??= reason
    }
    if (!readsOnlyDatabaseTables(value)) {
      unsupported ??= EXTERNAL_SOURCE
      unreproducible ??= EXTERNAL_SOURCE
    }
    if (EXTERNAL_VALUES.some((type) => value instanceof type)) {
      unreproducible ??= `it contains a ${parserNodeName(value)} whose value is not part of the SQL`
    } else if (value instanceof FUNC_VALUE) {
      functions.add(String((value as { funcid?: unknown }).funcid ?? ""))
    } else if (value instanceof OP) {
      const op = (value as { op?: unknown }).op
      if (op === "->" || op === "!") {
        // `a->b(...)` calls a JavaScript method of a value; `a!b` reads an object store.
        unreproducible ??= `its ${String(op)} operator reaches JavaScript objects outside the SQL`
      }
    } else if (value instanceof CONVERT) {
      const cast = value as { dbtypeid?: unknown; style?: unknown }
      if (
        (cast.style !== undefined && cast.style !== null) ||
        DATE_TYPES.has(String(cast.dbtypeid ?? "").toUpperCase())
      ) {
        unreproducible ??= `its conversion to ${String(cast.dbtypeid)} depends on date parsing in the replaying time zone`
      }
    }
    for (const child of Object.values(value)) {
      visit(child)
    }
  }
  statements.forEach(visit)
  const classified = (kind: GitDbStatementKind): Classified => ({ functions: [...functions], kind })
  if (writes) {
    return classified(classifyWrite(statements, unreproducible))
  }
  if (unsupported !== null) {
    return classified({ kind: "unsupported", reason: unsupported })
  }
  if (statements.length !== 1) {
    return classified({
      kind: "unsupported",
      reason: `it has ${statements.length} statements; a read executes exactly one query`,
    })
  }
  if (!QUERY.some((type) => statements[0] instanceof type)) {
    return classified({ kind: "unsupported", reason: "it is not a query" })
  }
  return classified({ kind: "read" })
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
  const refuse = refuseWrite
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

/**
 * How a parser node names a database explicitly (`names the database …`), or `null`. AlaSQL records
 * an explicit qualifier as the node's own `databaseid` (tables in sources,
 * targets, views, indexes and foreign keys, three-part columns, and database
 * statements); an unqualified name leaves it unset and resolves to the
 * database the statement runs on.
 */
function databaseQualifierOf(value: object): string | null {
  if (Array.isArray(value) || !Object.hasOwn(value, "databaseid")) {
    return null
  }
  const databaseid = (value as { databaseid?: unknown }).databaseid
  if (databaseid === undefined || databaseid === null || databaseid === "") {
    return null
  }
  return `names the database ${String(databaseid)} explicitly (in a ${parserNodeName(value)})`
}

/**
 * How `sql` names a database explicitly anywhere in its parse (`names the
 * database …`), or `null`
 * when it names none (or does not parse, so executing it fails without
 * running anything). This is the structural check alone, without the read
 * and write policy of `classifyStatement`: journal SQL written before that
 * policy applied is replayed under it, so a replay never reaches another
 * database while legacy entries that merely are not reproducible writes
 * still replay as before.
 */
export function databaseQualifier(sql: string): string | null {
  let statements: unknown
  try {
    statements = (alasql.parse(sql) as unknown as { statements: unknown }).statements
  } catch {
    return null
  }
  const seen = new Set<object>()
  const find = (value: unknown): string | null => {
    if (value === null || typeof value !== "object" || seen.has(value)) {
      return null
    }
    seen.add(value)
    const found = databaseQualifierOf(value)
    if (found !== null) {
      return found
    }
    for (const child of Object.values(value)) {
      const nested = find(child)
      if (nested !== null) {
        return nested
      }
    }
    return null
  }
  return find(statements)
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
