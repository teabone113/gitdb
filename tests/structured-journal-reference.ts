/**
 * Test-only reference reader of the structured mutation journal format (#34):
 * a small JSON Schema validator for the subset of draft 2020-12 that the
 * published schema uses, and a replayer implementing the reader rules of
 * docs/structured-journal/SPEC.md. It exists to prove the normative examples
 * and invalid cases consistent with the written contract; it is not the
 * runtime replay path (#36) and the GitDB runtime never imports it.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  canonicalJson,
  type EncodedValue,
  FORMAT_VERSION,
  JOURNAL_FORMAT,
  type LogicalState,
  type LogicalTable,
  sha256Digest,
  stateDigest,
} from "../scripts/structured-journal/logical-state.mjs"

export const SPEC_DIR = join(import.meta.dirname, "..", "docs", "structured-journal")

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json }
type JsonObject = { readonly [key: string]: Json }
type Schema = JsonObject | boolean

export const SCHEMA = JSON.parse(
  readFileSync(join(SPEC_DIR, "schema", "gitdb-structured-journal-v1.schema.json"), "utf8"),
) as JsonObject

/** Validates `value` against the published schema (or one of its `$defs`); returns error paths. */
export function validateSchema(value: unknown, definition?: string): readonly string[] {
  const root = SCHEMA
  const schema = definition === undefined ? root : resolveRef(root, `#/$defs/${definition}`)
  const errors: string[] = []
  validate(root, schema, value as Json, "$", errors)
  return errors
}

function resolveRef(root: JsonObject, ref: string): Schema {
  if (!ref.startsWith("#/")) throw new Error(`unsupported $ref ${ref}`)
  let node: Json = root
  for (const part of ref.slice(2).split("/")) {
    if (node === null || typeof node !== "object" || Array.isArray(node)) {
      throw new Error(`unresolvable $ref ${ref}`)
    }
    node = (node as JsonObject)[part] ?? null
  }
  if (node === null || typeof node !== "object" || Array.isArray(node)) {
    throw new Error(`unresolvable $ref ${ref}`)
  }
  return node as JsonObject
}

const SUPPORTED_KEYWORDS = new Set([
  "$schema",
  "$id",
  "$defs",
  "$ref",
  "title",
  "description",
  "type",
  "const",
  "enum",
  "pattern",
  "minimum",
  "maximum",
  "minLength",
  "minItems",
  "items",
  "properties",
  "required",
  "additionalProperties",
  "propertyNames",
  "minProperties",
  "oneOf",
  "allOf",
  "not",
])

function validate(root: JsonObject, schema: Schema, value: Json, path: string, errors: string[]) {
  if (schema === true) return
  if (schema === false) {
    errors.push(`${path}: not allowed`)
    return
  }
  for (const keyword of Object.keys(schema)) {
    if (!SUPPORTED_KEYWORDS.has(keyword)) throw new Error(`unsupported schema keyword ${keyword}`)
  }
  const s = schema as Record<string, Json>
  if (typeof s["$ref"] === "string")
    validate(root, resolveRef(root, s["$ref"]), value, path, errors)
  if (s["type"] !== undefined) {
    const types = Array.isArray(s["type"]) ? s["type"] : [s["type"]]
    if (!types.some((type) => hasType(value, String(type)))) {
      errors.push(`${path}: expected ${types.join("|")}`)
      return
    }
  }
  if (s["const"] !== undefined && canonicalJson(s["const"]) !== safeCanonical(value)) {
    errors.push(`${path}: expected ${JSON.stringify(s["const"])}`)
  }
  if (
    Array.isArray(s["enum"]) &&
    !s["enum"].some((item) => canonicalJson(item) === safeCanonical(value))
  ) {
    errors.push(`${path}: not one of ${JSON.stringify(s["enum"])}`)
  }
  if (typeof value === "string") {
    if (typeof s["pattern"] === "string" && !new RegExp(s["pattern"], "u").test(value)) {
      errors.push(`${path}: does not match ${s["pattern"]}`)
    }
    if (typeof s["minLength"] === "number" && [...value].length < s["minLength"]) {
      errors.push(`${path}: shorter than ${s["minLength"]}`)
    }
  }
  if (typeof value === "number") {
    if (typeof s["minimum"] === "number" && value < s["minimum"])
      errors.push(`${path}: below minimum`)
    if (typeof s["maximum"] === "number" && value > s["maximum"])
      errors.push(`${path}: above maximum`)
  }
  if (Array.isArray(value)) {
    if (typeof s["minItems"] === "number" && value.length < s["minItems"]) {
      errors.push(`${path}: fewer than ${s["minItems"]} items`)
    }
    if (s["items"] !== undefined) {
      value.forEach((item, index) => {
        validate(root, s["items"] as Schema, item, `${path}[${index}]`, errors)
      })
    }
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const object = value as JsonObject
    const properties = (s["properties"] ?? {}) as Record<string, Schema>
    for (const name of (s["required"] ?? []) as readonly string[]) {
      if (!Object.hasOwn(object, name)) errors.push(`${path}: missing ${name}`)
    }
    if (typeof s["minProperties"] === "number" && Object.keys(object).length < s["minProperties"]) {
      errors.push(`${path}: fewer than ${s["minProperties"]} members`)
    }
    for (const [name, member] of Object.entries(object)) {
      if (s["propertyNames"] !== undefined) {
        validate(root, s["propertyNames"] as Schema, name, `${path}{${name}}`, errors)
      }
      const propertySchema = properties[name]
      if (propertySchema !== undefined) {
        validate(root, propertySchema, member, `${path}.${name}`, errors)
      } else if (s["additionalProperties"] !== undefined) {
        validate(root, s["additionalProperties"] as Schema, member, `${path}.${name}`, errors)
      }
    }
  }
  if (Array.isArray(s["allOf"])) {
    for (const part of s["allOf"]) validate(root, part as Schema, value, path, errors)
  }
  if (s["not"] !== undefined) {
    const nested: string[] = []
    validate(root, s["not"] as Schema, value, path, nested)
    if (nested.length === 0) errors.push(`${path}: matches a forbidden schema`)
  }
  if (Array.isArray(s["oneOf"])) {
    const matches = s["oneOf"].filter((part) => {
      const nested: string[] = []
      validate(root, part as Schema, value, path, nested)
      return nested.length === 0
    }).length
    if (matches !== 1) errors.push(`${path}: matches ${matches} of the oneOf alternatives`)
  }
}

function hasType(value: Json, type: string): boolean {
  switch (type) {
    case "null":
      return value === null
    case "boolean":
      return typeof value === "boolean"
    case "string":
      return typeof value === "string"
    case "number":
      return typeof value === "number"
    case "integer":
      return typeof value === "number" && Number.isInteger(value)
    case "array":
      return Array.isArray(value)
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value)
    default:
      throw new Error(`unsupported schema type ${type}`)
  }
}

function safeCanonical(value: Json): string {
  try {
    return canonicalJson(value)
  } catch {
    return "\u0000invalid"
  }
}

/** The error categories of SPEC.md "Error handling". */
export type StructuredErrorCode =
  | "malformed"
  | "nonCanonical"
  | "unsupportedVersion"
  | "unknownOperation"
  | "sequence"
  | "integrity"
  | "digest"

export class StructuredJournalError extends Error {
  constructor(
    readonly code: StructuredErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`)
  }
}

/** A structured database as stored: exact document bytes by role. */
export type StoredDatabase = {
  readonly manifest: string
  /** Transaction envelopes by segment id. */
  readonly segments: Readonly<Record<string, string>>
  readonly checkpoint?: string
  /** Checkpoint pages by lowercase hexadecimal SHA-256 of their bytes. */
  readonly pages?: Readonly<Record<string, string>>
}

const OPERATIONS = new Set([
  "insert",
  "update",
  "delete",
  "createTable",
  "dropTable",
  "renameTable",
  "addColumn",
  "dropColumn",
  "renameColumn",
  "createIndex",
  "dropIndex",
  "setIdentity",
])

type Kind = "manifest" | "transaction" | "checkpoint" | "checkpointPage"

/**
 * Parses one stored document under the reader rules, in their normative order:
 * JSON, canonical bytes, format and version, known operations, schema.
 */
export function parseDocument(text: string, kind: Kind): JsonObject {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error: unknown) {
    throw new StructuredJournalError("malformed", `${kind} is not JSON: ${String(error)}`)
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new StructuredJournalError("malformed", `${kind} is not a JSON object`)
  }
  let canonical: string
  try {
    canonical = canonicalJson(parsed)
  } catch (error: unknown) {
    throw new StructuredJournalError(
      "malformed",
      `${kind} holds a non-JSON value: ${String(error)}`,
    )
  }
  if (canonical !== text) {
    throw new StructuredJournalError("nonCanonical", `${kind} bytes are not its canonical JSON`)
  }
  const object = parsed as JsonObject
  if (kind === "manifest") {
    if (object["version"] !== 3) {
      throw new StructuredJournalError(
        "unsupportedVersion",
        `manifest version ${String(object["version"])}`,
      )
    }
    const journal = object["journal"] as JsonObject | undefined
    if (journal?.["format"] !== JOURNAL_FORMAT) {
      throw new StructuredJournalError("malformed", "manifest journal format")
    }
    if (journal["formatVersion"] !== FORMAT_VERSION) {
      throw new StructuredJournalError(
        "unsupportedVersion",
        `journal formatVersion ${String(journal["formatVersion"])}`,
      )
    }
  } else {
    if (object["format"] !== JOURNAL_FORMAT || object["kind"] !== kind) {
      throw new StructuredJournalError("malformed", `not a ${kind} document`)
    }
    if (object["formatVersion"] !== FORMAT_VERSION) {
      throw new StructuredJournalError(
        "unsupportedVersion",
        `${kind} formatVersion ${String(object["formatVersion"])}`,
      )
    }
  }
  if (kind === "transaction" && Array.isArray(object["operations"])) {
    for (const operation of object["operations"] as readonly JsonObject[]) {
      const op = operation?.["op"]
      if (typeof op !== "string" || !OPERATIONS.has(op)) {
        throw new StructuredJournalError("unknownOperation", `operation ${JSON.stringify(op)}`)
      }
    }
  }
  const errors = validateSchema(object, kind)
  if (errors.length > 0) {
    throw new StructuredJournalError("malformed", `${kind}: ${errors.slice(0, 3).join("; ")}`)
  }
  return object
}

type Row = { rid: number | null; values: Record<string, EncodedValue> }
type Column = { name: string; type: string | null; notNull: boolean; default?: EncodedValue }
type ForeignKey = { columns: string[]; references: { table: string; columns: string[] } }
type Table = {
  name: string
  columns: Column[]
  primaryKey: string[]
  uniques: string[][]
  checks: string[]
  foreignKeys: ForeignKey[]
  indexes: Map<string, { name: string; columns: string[]; unique: boolean }>
  identity: { column: string; seed: number; step: number; next: number } | null
  nextRid: number | null
  rows: Row[]
  byKey: Map<string, Row>
  byRid: Map<number, Row>
}

/** Replays a stored database and returns its final logical state, or throws `StructuredJournalError`. */
export function replayStoredDatabase(stored: StoredDatabase): {
  readonly state: LogicalState
  readonly digest: string
  readonly sequence: number
} {
  const manifest = parseDocument(stored.manifest, "manifest")
  const sequence = manifest["sequence"] as number
  const segments = manifest["logSegments"] as readonly string[]
  const journal = manifest["journal"] as JsonObject
  const checkpointRef = journal["checkpoint"] as JsonObject | null
  const tables = new Map<string, Table>()
  let through = 0
  if (checkpointRef !== null) {
    if (stored.checkpoint === undefined) {
      throw new StructuredJournalError(
        "sequence",
        "the manifest names a checkpoint that is missing",
      )
    }
    if (sha256Digest(stored.checkpoint) !== checkpointRef["digest"]) {
      throw new StructuredJournalError(
        "digest",
        "checkpoint bytes do not match the manifest digest",
      )
    }
    through = loadCheckpoint(stored, checkpointRef, tables)
  } else if (stored.checkpoint !== undefined) {
    throw new StructuredJournalError(
      "integrity",
      "a checkpoint is stored but the manifest names none",
    )
  }
  if (through > sequence) {
    throw new StructuredJournalError("sequence", "checkpoint is past the manifest sequence")
  }
  if (sequence === 0 && (segments.length > 0 || checkpointRef !== null)) {
    throw new StructuredJournalError("sequence", "an empty database lists journal state")
  }
  for (const [index, segment] of segments.entries()) {
    if (index > 0 && (segments[index - 1] ?? "") >= segment) {
      throw new StructuredJournalError("sequence", "logSegments are not strictly increasing")
    }
    const text = stored.segments[segment]
    if (text === undefined) {
      throw new StructuredJournalError("sequence", `segment ${segment} is missing`)
    }
    const envelope = parseDocument(text, "transaction")
    const first = envelope["firstSequence"] as number
    const last = envelope["lastSequence"] as number
    if (last.toString().padStart(20, "0") !== segment) {
      throw new StructuredJournalError("sequence", `segment ${segment} holds sequence ${last}`)
    }
    if (first !== through + 1 || last < first) {
      throw new StructuredJournalError(
        "sequence",
        `segment ${segment} covers ${first}..${last} after sequence ${through}`,
      )
    }
    for (const [position, operation] of (
      envelope["operations"] as readonly JsonObject[]
    ).entries()) {
      try {
        apply(tables, operation)
      } catch (error: unknown) {
        if (error instanceof StructuredJournalError) {
          throw new StructuredJournalError(
            error.code,
            `segment ${segment} operation ${position}: ${error.message}`,
          )
        }
        throw error
      }
    }
    through = last
  }
  if (through !== sequence) {
    throw new StructuredJournalError(
      "sequence",
      `journal ends at ${through}, manifest at ${sequence}`,
    )
  }
  const state = logicalState(tables)
  return { digest: stateDigest(state).digest, sequence, state }
}

function loadCheckpoint(
  stored: StoredDatabase,
  ref: JsonObject,
  tables: Map<string, Table>,
): number {
  const head = parseDocument(stored.checkpoint ?? "", "checkpoint")
  if (head["sequence"] !== ref["sequence"] || head["stateDigest"] !== ref["stateDigest"]) {
    throw new StructuredJournalError("integrity", "checkpoint does not match its manifest entry")
  }
  for (const entry of head["tables"] as readonly JsonObject[]) {
    const table = createTable(tables, entry["name"] as string, entry["schema"] as JsonObject)
    for (const index of entry["indexes"] as readonly JsonObject[]) {
      createIndex(table, index)
    }
    if ((entry["identityNext"] === null) !== (table.identity === null)) {
      throw new StructuredJournalError("integrity", `${table.name} identity counter`)
    }
    if (table.identity !== null) table.identity.next = entry["identityNext"] as number
    const keyless = table.primaryKey.length === 0
    if ((entry["nextRid"] === null) === keyless) {
      throw new StructuredJournalError("integrity", `${table.name} nextRid`)
    }
    for (const page of entry["pages"] as readonly string[]) {
      const text = stored.pages?.[page]
      if (text === undefined)
        throw new StructuredJournalError("sequence", `page ${page} is missing`)
      if (sha256Digest(text) !== `sha256:${page}`) {
        throw new StructuredJournalError("digest", `page ${page} bytes do not match its name`)
      }
      for (const item of parseDocument(text, "checkpointPage")["rows"] as readonly JsonObject[]) {
        const rid = (item["rid"] as number | undefined) ?? null
        if ((rid === null) === keyless) {
          throw new StructuredJournalError("integrity", `${table.name} checkpoint row identity`)
        }
        insertRow(table, item["row"] as JsonObject, rid, false)
      }
    }
    if (table.rows.length !== entry["rowCount"]) {
      throw new StructuredJournalError("integrity", `${table.name} holds ${table.rows.length} rows`)
    }
    if (keyless) {
      const next = entry["nextRid"] as number
      if (table.rows.some((row) => (row.rid ?? 0) >= next)) {
        throw new StructuredJournalError("integrity", `${table.name} nextRid is not past every rid`)
      }
      table.nextRid = next
    }
  }
  if (stateDigest(logicalState(tables)).digest !== head["stateDigest"]) {
    throw new StructuredJournalError("digest", "checkpoint state does not match its stateDigest")
  }
  return head["sequence"] as number
}

function apply(tables: Map<string, Table>, op: JsonObject): void {
  const name = op["table"] as string
  if (op["op"] === "createTable") {
    createTable(tables, name, op["schema"] as JsonObject)
    return
  }
  const table = tables.get(name)
  if (table === undefined) throw new StructuredJournalError("integrity", `no table ${name}`)
  switch (op["op"]) {
    case "insert":
      insertRow(table, op["row"] as JsonObject, (op["rid"] as number | undefined) ?? null, true)
      return
    case "update": {
      const row = locate(table, op)
      const before = op["before"] as JsonObject
      const after = op["after"] as JsonObject
      const changed = Object.keys(after)
      if (canonicalJson(Object.keys(before).sort()) !== canonicalJson([...changed].sort())) {
        throw new StructuredJournalError(
          "integrity",
          "update before and after name different columns",
        )
      }
      assertMatches(table, row, before)
      if (
        changed.every(
          (column) =>
            canonicalJson(before[column] ?? null) === canonicalJson(after[column] ?? null),
        )
      ) {
        throw new StructuredJournalError("integrity", "update changes nothing")
      }
      const oldKey = keyOf(table, row.values)
      for (const column of changed) row.values[column] = after[column] as EncodedValue
      checkNotNull(table, row.values)
      if (table.primaryKey.length > 0) {
        const newKey = keyOf(table, row.values)
        if (newKey !== oldKey) {
          if (table.byKey.has(newKey)) {
            throw new StructuredJournalError(
              "integrity",
              `update moves onto existing key ${newKey}`,
            )
          }
          table.byKey.delete(oldKey)
          table.byKey.set(newKey, row)
        }
      }
      return
    }
    case "delete": {
      const row = locate(table, op)
      const before = op["before"] as JsonObject
      if (Object.keys(before).length !== table.columns.length) {
        throw new StructuredJournalError("integrity", "delete before-image is not the full row")
      }
      assertMatches(table, row, before)
      table.rows.splice(table.rows.indexOf(row), 1)
      if (row.rid === null) table.byKey.delete(keyOf(table, row.values))
      else table.byRid.delete(row.rid)
      return
    }
    case "dropTable":
      if (table.rows.length !== op["rowCount"]) {
        throw new StructuredJournalError("integrity", `dropTable ${name} rowCount`)
      }
      if (referencedBy(tables, name, name)) {
        throw new StructuredJournalError("integrity", `dropTable ${name} is referenced`)
      }
      tables.delete(name)
      return
    case "renameTable": {
      const to = op["to"] as string
      assertNewTableName(tables, to)
      if (referencedBy(tables, name, null) || table.foreignKeys.length > 0) {
        throw new StructuredJournalError(
          "integrity",
          `renameTable ${name} takes part in a foreign key`,
        )
      }
      tables.delete(name)
      table.name = to
      tables.set(to, table)
      return
    }
    case "addColumn": {
      const column = op["column"] as JsonObject
      const columnName = column["name"] as string
      if (table.columns.some((existing) => existing.name === columnName)) {
        throw new StructuredJournalError("integrity", `column ${columnName} exists`)
      }
      table.columns.push({
        name: columnName,
        notNull: false,
        type: column["type"] as string | null,
      })
      for (const row of table.rows) row.values[columnName] = null
      return
    }
    case "dropColumn":
    case "renameColumn": {
      const columnName = op["column"] as string
      const index = table.columns.findIndex((column) => column.name === columnName)
      if (index < 0) throw new StructuredJournalError("integrity", `no column ${columnName}`)
      if (constrained(table, columnName)) {
        throw new StructuredJournalError("integrity", `column ${columnName} is constrained`)
      }
      if (op["op"] === "dropColumn") {
        if (table.columns.length === 1) {
          throw new StructuredJournalError("integrity", "a table keeps at least one column")
        }
        table.columns.splice(index, 1)
        for (const row of table.rows) delete row.values[columnName]
        return
      }
      const to = op["to"] as string
      if (table.columns.some((column) => column.name === to)) {
        throw new StructuredJournalError("integrity", `column ${to} exists`)
      }
      const column = table.columns[index]
      if (column !== undefined) column.name = to
      for (const row of table.rows) {
        row.values[to] = row.values[columnName] ?? null
        delete row.values[columnName]
      }
      return
    }
    case "createIndex":
      createIndex(table, op["index"] as JsonObject)
      return
    case "dropIndex":
      if (!table.indexes.delete(op["index"] as string)) {
        throw new StructuredJournalError("integrity", `no index ${String(op["index"])}`)
      }
      return
    case "setIdentity":
      if (table.identity === null || table.identity.column !== op["column"]) {
        throw new StructuredJournalError(
          "integrity",
          `${name} has no identity ${String(op["column"])}`,
        )
      }
      table.identity.next = op["next"] as number
      return
    default:
      throw new StructuredJournalError("unknownOperation", String(op["op"]))
  }
}

const RESERVED_TABLE_NAMES = new Set(["log"])

function assertNewTableName(tables: Map<string, Table>, name: string): void {
  const folded = name.toLowerCase()
  if (RESERVED_TABLE_NAMES.has(folded)) {
    throw new StructuredJournalError("integrity", `table name ${name} is reserved`)
  }
  if ([...tables.keys()].some((existing) => existing.toLowerCase() === folded)) {
    throw new StructuredJournalError("integrity", `table ${name} exists (ignoring ASCII case)`)
  }
}

function createTable(tables: Map<string, Table>, name: string, schema: JsonObject): Table {
  assertNewTableName(tables, name)
  const columns = (schema["columns"] as readonly JsonObject[]).map((column): Column => {
    const definition: Column = {
      name: column["name"] as string,
      notNull: column["notNull"] as boolean,
      type: column["type"] as string | null,
    }
    if (column["default"] !== undefined) definition.default = column["default"] as EncodedValue
    return definition
  })
  const names = new Set(columns.map((column) => column.name))
  if (names.size !== columns.length)
    throw new StructuredJournalError("integrity", "duplicate column")
  const known = (list: readonly string[]) =>
    list.length > 0 && list.every((column) => names.has(column))
  const primaryKey = [...(schema["primaryKey"] as readonly string[])]
  const uniques = (schema["uniques"] as readonly (readonly string[])[]).map((unique) => [...unique])
  const foreignKeys = (schema["foreignKeys"] as readonly ForeignKey[]).map((foreignKey) => ({
    columns: [...foreignKey.columns],
    references: { columns: [...foreignKey.references.columns], table: foreignKey.references.table },
  }))
  const identityDefinition = schema["identity"] as JsonObject | null
  if (
    (primaryKey.length > 0 && !known(primaryKey)) ||
    new Set(primaryKey).size !== primaryKey.length ||
    !uniques.every(known) ||
    !foreignKeys.every(
      (foreignKey) =>
        known(foreignKey.columns) &&
        foreignKey.columns.length === foreignKey.references.columns.length,
    ) ||
    (identityDefinition !== null && !names.has(identityDefinition["column"] as string))
  ) {
    throw new StructuredJournalError("integrity", `table ${name} names an unknown column`)
  }
  const table: Table = {
    byKey: new Map(),
    byRid: new Map(),
    checks: [...(schema["checks"] as readonly string[])],
    columns,
    foreignKeys,
    identity:
      identityDefinition === null
        ? null
        : {
            column: identityDefinition["column"] as string,
            next: identityDefinition["seed"] as number,
            seed: identityDefinition["seed"] as number,
            step: identityDefinition["step"] as number,
          },
    indexes: new Map(),
    name,
    nextRid: primaryKey.length === 0 ? 1 : null,
    primaryKey,
    rows: [],
    uniques,
  }
  tables.set(name, table)
  return table
}

function createIndex(table: Table, index: JsonObject): void {
  const name = index["name"] as string
  const columns = [...(index["columns"] as readonly string[])]
  if (table.indexes.has(name)) throw new StructuredJournalError("integrity", `index ${name} exists`)
  if (!columns.every((column) => table.columns.some((existing) => existing.name === column))) {
    throw new StructuredJournalError("integrity", `index ${name} names an unknown column`)
  }
  table.indexes.set(name, { columns, name, unique: index["unique"] as boolean })
}

function insertRow(table: Table, row: JsonObject, rid: number | null, fromJournal: boolean): void {
  const names = table.columns.map((column) => column.name)
  if (
    Object.keys(row).length !== names.length ||
    !names.every((name) => Object.hasOwn(row, name))
  ) {
    throw new StructuredJournalError("integrity", `insert into ${table.name} is not a full row`)
  }
  const values: Record<string, EncodedValue> = Object.create(null)
  for (const name of names) values[name] = row[name] as EncodedValue
  checkNotNull(table, values)
  if (table.primaryKey.length > 0) {
    if (rid !== null)
      throw new StructuredJournalError("integrity", `${table.name} rows have keys, not rids`)
    const key = keyOf(table, values)
    if (table.byKey.has(key)) throw new StructuredJournalError("integrity", `duplicate key ${key}`)
    const stored = { rid: null, values }
    table.byKey.set(key, stored)
    table.rows.push(stored)
    return
  }
  if (rid === null) throw new StructuredJournalError("integrity", `${table.name} rows need a rid`)
  if (table.byRid.has(rid) || (fromJournal && rid < (table.nextRid ?? 1))) {
    throw new StructuredJournalError("integrity", `rid ${rid} is not new`)
  }
  const stored = { rid, values }
  table.byRid.set(rid, stored)
  table.rows.push(stored)
  if (fromJournal) table.nextRid = rid + 1
}

function locate(table: Table, op: JsonObject): Row {
  if (table.primaryKey.length > 0) {
    const key = op["key"] as readonly Json[] | undefined
    if (key === undefined || key.length !== table.primaryKey.length) {
      throw new StructuredJournalError("integrity", `${table.name} rows are addressed by key`)
    }
    const row = table.byKey.get(canonicalJson(key))
    if (row === undefined)
      throw new StructuredJournalError("integrity", `no row ${canonicalJson(key)}`)
    return row
  }
  const rid = op["rid"] as number | undefined
  if (rid === undefined)
    throw new StructuredJournalError("integrity", `${table.name} rows are addressed by rid`)
  const row = table.byRid.get(rid)
  if (row === undefined) throw new StructuredJournalError("integrity", `no row with rid ${rid}`)
  return row
}

function assertMatches(table: Table, row: Row, before: JsonObject): void {
  for (const [column, value] of Object.entries(before)) {
    if (!Object.hasOwn(row.values, column))
      throw new StructuredJournalError("integrity", `no column ${column}`)
    if (canonicalJson(row.values[column] ?? null) !== canonicalJson(value)) {
      throw new StructuredJournalError(
        "integrity",
        `${table.name}.${column} is ${canonicalJson(row.values[column] ?? null)}, not ${canonicalJson(value)}`,
      )
    }
  }
}

function checkNotNull(table: Table, values: Record<string, EncodedValue>): void {
  for (const column of table.columns) {
    if (
      (column.notNull || table.primaryKey.includes(column.name)) &&
      values[column.name] === null
    ) {
      throw new StructuredJournalError("integrity", `${table.name}.${column.name} is NULL`)
    }
  }
}

function keyOf(table: Table, values: Record<string, EncodedValue>): string {
  return canonicalJson(table.primaryKey.map((column) => values[column] ?? null))
}

function constrained(table: Table, column: string): boolean {
  return (
    table.primaryKey.includes(column) ||
    table.uniques.some((unique) => unique.includes(column)) ||
    table.foreignKeys.some((foreignKey) => foreignKey.columns.includes(column)) ||
    table.identity?.column === column ||
    table.checks.length > 0 ||
    [...table.indexes.values()].some((index) => index.columns.includes(column))
  )
}

function referencedBy(tables: Map<string, Table>, name: string, except: string | null): boolean {
  return [...tables.values()].some(
    (table) =>
      table.name !== except &&
      table.foreignKeys.some((foreignKey) => foreignKey.references.table === name),
  )
}

function logicalState(tables: Map<string, Table>): LogicalState {
  return {
    tables: [...tables.values()].map(
      (table): LogicalTable => ({
        checks: table.checks,
        columns: table.columns,
        foreignKeys: table.foreignKeys,
        identity: table.identity,
        indexes: [...table.indexes.values()],
        name: table.name,
        primaryKey: table.primaryKey,
        rows: table.rows.map((row) =>
          table.columns.map((column) => row.values[column.name] ?? null),
        ),
        uniques: table.uniques,
      }),
    ),
  }
}
