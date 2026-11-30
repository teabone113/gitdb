/**
 * Strict parsing of stored structured-journal documents (SPEC.md §3, §9–§12)
 * for the runtime reader (#36). Every document is checked in the normative
 * order: JSON, canonical bytes, format and kind, format version, known
 * operations, then its exact shape (members, types, identifiers, values).
 * A document this reader does not fully understand is refused with the
 * SPEC.md §12 category; nothing is skipped or ignored.
 *
 * Browser-safe: no Node built-ins.
 */
import {
  type CheckpointHead,
  type CheckpointPage,
  canonicalJson,
  type EncodedValue,
  FORMAT_VERSION,
  IDENTIFIER,
  JOURNAL_FORMAT,
  type StructuredErrorCategory,
  StructuredFormatError,
  type TransactionEnvelope,
} from "./format.js"

/**
 * Operations this reader applies. The format also defines `renameTable`,
 * `dropColumn`, `renameColumn` and `dropIndex` (SPEC.md §8), which the
 * GitDB writer refuses until shared-suite cases exist (SPEC.md §14); this
 * reader does not implement them either and refuses them as
 * `unknownOperation` (SPEC.md §12: "an `op` the reader does not implement").
 */
export const REPLAYED_OPERATIONS: ReadonlySet<string> = new Set([
  "insert",
  "update",
  "delete",
  "createTable",
  "dropTable",
  "addColumn",
  "createIndex",
  "setIdentity",
])

type Json = unknown
type JsonObject = Record<string, Json>

function fail(category: StructuredErrorCategory, message: string): never {
  throw new StructuredFormatError(message, category)
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

/**
 * Stored bytes as text: invalid UTF-8 is rejected before parsing, and a
 * byte-order mark is kept (so the canonical comparison rejects it).
 */
export function decodeStoredText(bytes: Uint8Array, what: string): string {
  try {
    return decoder.decode(bytes)
  } catch {
    return fail("malformed", `${what} is not valid UTF-8`)
  }
}

/** JSON, canonical bytes, then `format`, `kind` and `formatVersion`. */
function parseCanonical(text: string, kind: string, what: string): JsonObject {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error: unknown) {
    return fail("malformed", `${what} is not JSON: ${String(error)}`)
  }
  if (!isObject(parsed)) return fail("malformed", `${what} is not a JSON object`)
  let canonical: string
  try {
    canonical = canonicalJson(parsed)
  } catch (error: unknown) {
    return fail("malformed", `${what} holds a non-JSON value: ${String(error)}`)
  }
  if (canonical !== text) return fail("nonCanonical", `${what} bytes are not its canonical JSON`)
  if (parsed["format"] !== JOURNAL_FORMAT || parsed["kind"] !== kind) {
    return fail("malformed", `${what} is not a ${kind} document`)
  }
  if (parsed["formatVersion"] !== FORMAT_VERSION) {
    return fail(
      "unsupportedVersion",
      `${what} has formatVersion ${JSON.stringify(parsed["formatVersion"])}`,
    )
  }
  return parsed
}

/** A transaction envelope (SPEC.md §9), shape-checked. */
export function parseEnvelope(text: string, what: string): TransactionEnvelope {
  const object = parseCanonical(text, "transaction", what)
  const operations = object["operations"]
  if (Array.isArray(operations)) {
    for (const operation of operations) {
      const op = isObject(operation) ? operation["op"] : undefined
      if (typeof op !== "string" || !REPLAYED_OPERATIONS.has(op)) {
        fail("unknownOperation", `${what} holds operation ${JSON.stringify(op)}`)
      }
    }
  }
  const at: Path = new Path(what)
  members(
    at,
    object,
    [
      "committedAt",
      "firstSequence",
      "format",
      "formatVersion",
      "id",
      "kind",
      "lastSequence",
      "operations",
    ],
    ["group"],
  )
  if (typeof object["id"] !== "string" || !/^[0-9a-f]{32}$/.test(object["id"])) {
    at.fail("id is not 32 lowercase hexadecimal characters")
  }
  if (Object.hasOwn(object, "group")) {
    const group = object["group"]
    if (!isObject(group)) at.fail("group is not an object")
    members(at.child("group"), group, ["id"])
    if (typeof group["id"] !== "string" || !/^[0-9a-f]{32}$/.test(group["id"])) {
      at.fail("group.id is not 32 lowercase hexadecimal characters")
    }
  }
  sequenceNumber(at.child("firstSequence"), object["firstSequence"], 1)
  sequenceNumber(at.child("lastSequence"), object["lastSequence"], 1)
  timestamp(at.child("committedAt"), object["committedAt"])
  if (!Array.isArray(operations)) at.fail("operations is not an array")
  operations.forEach((operation, index) => {
    checkOperation(at.child(`operations[${index}]`), operation as JsonObject)
  })
  return object as unknown as TransactionEnvelope
}

/** A checkpoint head (SPEC.md §11), shape-checked. */
export function parseCheckpointHead(text: string, what: string): CheckpointHead {
  const object = parseCanonical(text, "checkpoint", what)
  const at: Path = new Path(what)
  members(at, object, ["format", "formatVersion", "kind", "sequence", "stateDigest", "tables"])
  sequenceNumber(at.child("sequence"), object["sequence"], 0)
  digest(at.child("stateDigest"), object["stateDigest"])
  const tables = object["tables"]
  if (!Array.isArray(tables)) at.fail("tables is not an array")
  tables.forEach((table, tablePosition) => {
    const path: Path = at.child(`tables[${tablePosition}]`)
    if (!isObject(table)) path.fail("is not an object")
    members(path, table, [
      "identityNext",
      "indexes",
      "name",
      "nextRid",
      "pages",
      "rowCount",
      "schema",
    ])
    identifier(path.child("name"), table["name"])
    tableSchema(path.child("schema"), table["schema"])
    const indexes = table["indexes"]
    if (!Array.isArray(indexes)) path.fail("indexes is not an array")
    indexes.forEach((item, position) => {
      indexDefinition(path.child(`indexes[${position}]`), item)
    })
    if (table["identityNext"] !== null && typeof table["identityNext"] !== "number") {
      path.fail("identityNext is neither a number nor null")
    }
    if (table["nextRid"] !== null) sequenceNumber(path.child("nextRid"), table["nextRid"], 1)
    sequenceNumber(path.child("rowCount"), table["rowCount"], 0)
    const pages = table["pages"]
    if (!Array.isArray(pages)) path.fail("pages is not an array")
    pages.forEach((page, position) => {
      if (typeof page !== "string" || !/^[0-9a-f]{64}$/.test(page)) {
        path.fail(`pages[${position}] is not a lowercase SHA-256`)
      }
    })
  })
  return object as unknown as CheckpointHead
}

/** A checkpoint page (SPEC.md §11), shape-checked. */
export function parseCheckpointPage(text: string, what: string): CheckpointPage {
  const object = parseCanonical(text, "checkpointPage", what)
  const at: Path = new Path(what)
  members(at, object, ["format", "formatVersion", "kind", "rows"])
  const rows = object["rows"]
  if (!Array.isArray(rows)) at.fail("rows is not an array")
  rows.forEach((item, position) => {
    const path: Path = at.child(`rows[${position}]`)
    if (!isObject(item)) path.fail("is not an object")
    members(path, item, ["row"], ["rid"])
    if (Object.hasOwn(item, "rid")) sequenceNumber(path.child("rid"), item["rid"], 1)
    row(path.child("row"), item["row"], 0)
  })
  return object as unknown as CheckpointPage
}

// ---------------------------------------------------------------- shapes

class Path {
  constructor(readonly label: string) {}
  child(name: string): Path {
    return new Path(`${this.label}.${name}`)
  }
  fail(message: string): never {
    return fail("malformed", `${this.label}: ${message}`)
  }
}

function checkOperation(at: Path, operation: JsonObject): void {
  if (!isObject(operation)) at.fail("is not an object")
  identifier(at.child("table"), operation["table"])
  switch (operation["op"]) {
    case "insert":
      members(at, operation, ["op", "row", "table"], ["rid"])
      if (Object.hasOwn(operation, "rid")) sequenceNumber(at.child("rid"), operation["rid"], 1)
      row(at.child("row"), operation["row"], 0)
      return
    case "update":
    case "delete": {
      const update = operation["op"] === "update"
      members(
        at,
        operation,
        update ? ["after", "before", "op", "table"] : ["before", "op", "table"],
        ["key", "rid"],
      )
      const hasKey = Object.hasOwn(operation, "key")
      if (hasKey === Object.hasOwn(operation, "rid")) {
        at.fail("addresses its row by exactly one of key and rid")
      }
      if (hasKey) key(at.child("key"), operation["key"])
      else sequenceNumber(at.child("rid"), operation["rid"], 1)
      row(at.child("before"), operation["before"], update ? 1 : 0)
      if (update) row(at.child("after"), operation["after"], 1)
      return
    }
    case "createTable":
      members(at, operation, ["op", "schema", "table"])
      tableSchema(at.child("schema"), operation["schema"])
      return
    case "dropTable":
      members(at, operation, ["op", "rowCount", "table"])
      sequenceNumber(at.child("rowCount"), operation["rowCount"], 0)
      return
    case "addColumn": {
      members(at, operation, ["column", "op", "table"])
      const column = operation["column"]
      const path: Path = at.child("column")
      if (!isObject(column)) path.fail("is not an object")
      members(path, column, ["name", "notNull", "type"])
      identifier(path.child("name"), column["name"])
      columnType(path.child("type"), column["type"])
      if (column["notNull"] !== false) path.fail("notNull is not false")
      return
    }
    case "createIndex":
      members(at, operation, ["index", "op", "table"])
      indexDefinition(at.child("index"), operation["index"])
      return
    case "setIdentity":
      members(at, operation, ["column", "next", "op", "table"])
      identifier(at.child("column"), operation["column"])
      if (typeof operation["next"] !== "number") at.fail("next is not a number")
      return
    default:
      // Unreachable: unknown operations are refused before the shape check.
      fail("unknownOperation", `${at.label}: operation ${JSON.stringify(operation["op"])}`)
  }
}

function tableSchema(at: Path, value: Json): void {
  if (!isObject(value)) at.fail("is not an object")
  members(at, value, ["checks", "columns", "foreignKeys", "identity", "primaryKey", "uniques"])
  const columns = value["columns"]
  if (!Array.isArray(columns) || columns.length === 0) at.fail("columns is not a non-empty array")
  columns.forEach((column, position) => {
    const path: Path = at.child(`columns[${position}]`)
    if (!isObject(column)) path.fail("is not an object")
    members(path, column, ["name", "notNull", "type"], ["default"])
    identifier(path.child("name"), column["name"])
    columnType(path.child("type"), column["type"])
    if (typeof column["notNull"] !== "boolean") path.fail("notNull is not a boolean")
    if (Object.hasOwn(column, "default")) cell(path.child("default"), column["default"])
  })
  const primaryKey = value["primaryKey"]
  if (!Array.isArray(primaryKey)) at.fail("primaryKey is not an array")
  primaryKey.forEach((name, position) => {
    identifier(at.child(`primaryKey[${position}]`), name)
  })
  const uniques = value["uniques"]
  if (!Array.isArray(uniques)) at.fail("uniques is not an array")
  uniques.forEach((unique, position) => {
    identifierList(at.child(`uniques[${position}]`), unique)
  })
  const checks = value["checks"]
  if (!Array.isArray(checks)) at.fail("checks is not an array")
  checks.forEach((check, position) => {
    if (typeof check !== "string" || check.length === 0) {
      at.fail(`checks[${position}] is not a non-empty string`)
    }
  })
  const foreignKeys = value["foreignKeys"]
  if (!Array.isArray(foreignKeys)) at.fail("foreignKeys is not an array")
  foreignKeys.forEach((foreignKey, position) => {
    const path: Path = at.child(`foreignKeys[${position}]`)
    if (!isObject(foreignKey)) path.fail("is not an object")
    members(path, foreignKey, ["columns", "references"])
    identifierList(path.child("columns"), foreignKey["columns"])
    const references = foreignKey["references"]
    const target: Path = path.child("references")
    if (!isObject(references)) target.fail("is not an object")
    members(target, references, ["columns", "table"])
    identifier(target.child("table"), references["table"])
    identifierList(target.child("columns"), references["columns"])
  })
  const identity = value["identity"]
  if (identity !== null) {
    const path: Path = at.child("identity")
    if (!isObject(identity)) path.fail("is neither an object nor null")
    members(path, identity, ["column", "seed", "step"])
    identifier(path.child("column"), identity["column"])
    if (typeof identity["seed"] !== "number" || typeof identity["step"] !== "number") {
      path.fail("seed and step are not numbers")
    }
  }
}

function indexDefinition(at: Path, value: Json): void {
  if (!isObject(value)) at.fail("is not an object")
  members(at, value, ["columns", "name", "unique"])
  identifier(at.child("name"), value["name"])
  identifierList(at.child("columns"), value["columns"])
  if (typeof value["unique"] !== "boolean") at.fail("unique is not a boolean")
}

function row(at: Path, value: Json, minimum: number): void {
  if (!isObject(value)) at.fail("is not an object")
  const names = Object.keys(value)
  if (names.length < minimum) at.fail("names no column")
  for (const name of names) {
    identifier(at.child(name), name)
    cell(at.child(name), value[name])
  }
}

function key(at: Path, value: Json): void {
  if (!Array.isArray(value) || value.length === 0) at.fail("is not a non-empty array")
  value.forEach((item, position) => {
    if (item === null) at.fail(`[${position}] is NULL`)
    cell(at.child(`[${position}]`), item)
  })
}

const FLOAT_TAGS: ReadonlySet<string> = new Set(["-0", "Infinity", "-Infinity", "NaN"])

/** A cell value (SPEC.md §5). JSON numbers are always finite; canonical bytes exclude -0. */
function cell(at: Path, value: Json): asserts value is EncodedValue {
  if (value === null) return
  switch (typeof value) {
    case "boolean":
    case "string":
    case "number":
      return
    case "object": {
      if (Array.isArray(value)) at.fail("an array is not a cell value")
      const object = value as JsonObject
      const names = Object.keys(object)
      if (
        names.length !== 1 ||
        names[0] !== "$float" ||
        typeof object["$float"] !== "string" ||
        !FLOAT_TAGS.has(object["$float"])
      ) {
        at.fail("an object is not a tagged binary64 value")
      }
      return
    }
    default:
      at.fail("is not a cell value")
  }
}

function columnType(at: Path, value: Json): void {
  if (value === null) return
  if (
    typeof value !== "string" ||
    !/^[A-Z][A-Z0-9_]*(\([0-9]{1,9}(,[0-9]{1,9})?\))?$/.test(value)
  ) {
    at.fail("is not a portable column type")
  }
}

function identifier(at: Path, value: Json): void {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) at.fail("is not a portable identifier")
}

function identifierList(at: Path, value: Json): void {
  if (!Array.isArray(value) || value.length === 0) at.fail("is not a non-empty identifier list")
  value.forEach((item, position) => {
    identifier(at.child(`[${position}]`), item)
  })
}

function sequenceNumber(at: Path, value: Json, minimum: number): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    at.fail(`is not an integer of at least ${minimum}`)
  }
}

function digest(at: Path, value: Json): void {
  if (typeof value !== "string" || !/^sha256:[0-9a-f]{64}$/.test(value)) at.fail("is not a digest")
}

function timestamp(at: Path, value: Json): void {
  if (
    typeof value !== "string" ||
    !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?Z$/.test(value)
  ) {
    at.fail("is not an RFC 3339 UTC timestamp")
  }
}

function members(
  at: Path,
  object: JsonObject,
  required: readonly string[],
  optional: readonly string[] = [],
): void {
  for (const name of required) {
    if (!Object.hasOwn(object, name)) at.fail(`lacks ${name}`)
  }
  for (const name of Object.keys(object)) {
    if (!required.includes(name) && !optional.includes(name)) at.fail(`has unknown member ${name}`)
  }
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
