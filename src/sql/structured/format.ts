/**
 * Structured mutation journal, format version 1 (docs/structured-journal/SPEC.md):
 * the document types, RFC 8785 canonical JSON, the cell value encoding, the
 * stored layout and the logical-state digest, shared by the writer (#35) and
 * the readers that follow it (#36, #37).
 *
 * Browser-safe: no Node built-ins. Digests use Web Crypto (`crypto.subtle`),
 * available in Node 20+ and every browser.
 */

import type { GitDbStructuredJournalErrorCategory } from "../../errors.js"
import { isCompactedSqlManifestShape } from "../../storage/plaintext-codec.js"
import { COMPACTED_SQL_MANIFEST_VERSION } from "../../types.js"

export const JOURNAL_FORMAT = "gitdb.structured-journal"
export const LOGICAL_STATE_FORMAT = "gitdb.logical-state"
export const FORMAT_VERSION = 1
export const STRUCTURED_MANIFEST_VERSION = 3

/** Paths relative to the database prefix (SPEC.md §2). */
export const MANIFEST_PATH = "manifest.json"
export const CHECKPOINT_HEAD_PATH = "log/checkpoint.structured.json"
export const CHECKPOINT_PAGE_DIRECTORY = "log/checkpoint/"

export function segmentName(sequence: number): string {
  return sequence.toString().padStart(20, "0")
}

export function segmentPath(segment: string): string {
  return `log/${segment}.structured.json`
}

export function checkpointPagePath(hex: string): string {
  return `${CHECKPOINT_PAGE_DIRECTORY}${hex}.json`
}

/** Portable table, column and index names (SPEC.md §4). */
export const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
export const RESERVED_TABLE_NAMES: ReadonlySet<string> = new Set(["log"])

export type FloatTag = "-0" | "Infinity" | "-Infinity" | "NaN"
export type EncodedValue = null | boolean | string | number | { readonly $float: FloatTag }
export type EncodedRow = { readonly [column: string]: EncodedValue }

export type ColumnDefinition = {
  readonly name: string
  readonly type: string | null
  readonly notNull: boolean
  readonly default?: EncodedValue
}

export type ForeignKeyDefinition = {
  readonly columns: readonly string[]
  readonly references: { readonly table: string; readonly columns: readonly string[] }
}

export type IdentityDefinition = {
  readonly column: string
  readonly seed: number
  readonly step: number
}

export type TableSchema = {
  readonly columns: readonly ColumnDefinition[]
  readonly primaryKey: readonly string[]
  readonly uniques: readonly (readonly string[])[]
  readonly checks: readonly string[]
  readonly foreignKeys: readonly ForeignKeyDefinition[]
  readonly identity: IdentityDefinition | null
}

export type IndexDefinition = {
  readonly name: string
  readonly columns: readonly string[]
  readonly unique: boolean
}

export type RowAddress = { readonly key: readonly EncodedValue[] } | { readonly rid: number }

export type StructuredOperation =
  | ({ readonly op: "insert"; readonly table: string; readonly row: EncodedRow } & {
      readonly rid?: number
    })
  | ({
      readonly op: "update"
      readonly table: string
      readonly before: EncodedRow
      readonly after: EncodedRow
    } & RowAddress)
  | ({ readonly op: "delete"; readonly table: string; readonly before: EncodedRow } & RowAddress)
  | { readonly op: "createTable"; readonly table: string; readonly schema: TableSchema }
  | { readonly op: "dropTable"; readonly table: string; readonly rowCount: number }
  | {
      readonly op: "addColumn"
      readonly table: string
      readonly column: { readonly name: string; readonly type: string | null; notNull: false }
    }
  | { readonly op: "createIndex"; readonly table: string; readonly index: IndexDefinition }
  | {
      readonly op: "setIdentity"
      readonly table: string
      readonly column: string
      readonly next: number
    }

export type TransactionEnvelope = {
  readonly format: typeof JOURNAL_FORMAT
  readonly formatVersion: typeof FORMAT_VERSION
  readonly kind: "transaction"
  readonly id: string
  readonly group?: { readonly id: string }
  readonly firstSequence: number
  readonly lastSequence: number
  readonly committedAt: string
  readonly operations: readonly StructuredOperation[]
}

export type CheckpointReference = {
  readonly sequence: number
  readonly digest: string
  readonly stateDigest: string
}

export type StructuredManifest = {
  readonly version: typeof STRUCTURED_MANIFEST_VERSION
  readonly sequence: number
  readonly createdAt: string
  readonly updatedAt: string
  readonly logSegments: readonly string[]
  readonly metadata: { readonly storageEngine: "gitdb" }
  readonly journal: {
    readonly format: typeof JOURNAL_FORMAT
    readonly formatVersion: typeof FORMAT_VERSION
    readonly checkpoint: CheckpointReference | null
    readonly origin: ManifestOrigin
  }
}

/**
 * Where a structured database came from (SPEC.md §10, §18): created as a
 * structured database, or migrated from a source database whose format,
 * revision, sequence and logical-state digest are recorded.
 */
export type ManifestOrigin =
  | { readonly kind: "created" }
  | {
      readonly kind: "migrated"
      readonly history: "transactions" | "checkpoint"
      readonly source: MigrationSource
    }

export type MigrationSource = {
  readonly format: "sql" | typeof JOURNAL_FORMAT
  /** Full Git object id of the source revision, or `null` when the source has none. */
  readonly revision: string | null
  readonly sequence: number
  readonly stateDigest: string
}

export type CheckpointTable = {
  readonly name: string
  readonly schema: TableSchema
  readonly indexes: readonly IndexDefinition[]
  readonly identityNext: number | null
  readonly nextRid: number | null
  readonly rowCount: number
  readonly pages: readonly string[]
}

export type CheckpointHead = {
  readonly format: typeof JOURNAL_FORMAT
  readonly formatVersion: typeof FORMAT_VERSION
  readonly kind: "checkpoint"
  readonly sequence: number
  readonly stateDigest: string
  readonly tables: readonly CheckpointTable[]
}

export type CheckpointPage = {
  readonly format: typeof JOURNAL_FORMAT
  readonly formatVersion: typeof FORMAT_VERSION
  readonly kind: "checkpointPage"
  readonly rows: readonly ({ readonly row: EncodedRow } & { readonly rid?: number })[]
}

/**
 * The reader error categories of SPEC.md §12. Every rejection of stored
 * structured documents reports exactly one of them.
 */
export type StructuredErrorCategory = GitDbStructuredJournalErrorCategory

/** Thrown for a value, name or document outside format version 1. */
export class StructuredFormatError extends Error {
  readonly name = "StructuredFormatError"

  constructor(
    message: string,
    /** The SPEC.md §12 category of the rejection. */
    readonly category: StructuredErrorCategory = "malformed",
  ) {
    super(message)
  }
}

/**
 * RFC 8785 (JCS) serialization (SPEC.md §3): no whitespace, members sorted by
 * UTF-16 code units, ECMAScript number and string serialization. Throws for
 * values JSON cannot carry exactly (non-finite numbers, negative zero, lone
 * surrogates, `undefined` members and non-JSON types).
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null"
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false"
    case "number":
      if (!Number.isFinite(value)) {
        throw new StructuredFormatError(`non-finite number ${value} is not JSON`)
      }
      if (Object.is(value, -0)) {
        throw new StructuredFormatError("negative zero must be encoded as a tagged value")
      }
      return String(value)
    case "string":
      assertWellFormed(value)
      return JSON.stringify(value)
    case "object": {
      if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
      const object = value as Record<string, unknown>
      const names = Object.keys(object).sort()
      const members: string[] = []
      for (const name of names) {
        assertWellFormed(name)
        const member = object[name]
        if (member === undefined) {
          throw new StructuredFormatError(`member ${JSON.stringify(name)} is undefined`)
        }
        members.push(`${JSON.stringify(name)}:${canonicalJson(member)}`)
      }
      return `{${members.join(",")}}`
    }
    default:
      throw new StructuredFormatError(`${typeof value} is not a JSON value`)
  }
}

/**
 * The journal encoding of an engine cell value (SPEC.md §5): `undefined` and
 * `null` are SQL NULL; booleans, well-formed strings and finite non-negative-
 * zero numbers are themselves; negative zero, infinities and NaN are tagged.
 * Anything else (objects, arrays, dates, functions, bigints) is outside
 * format version 1 and throws.
 */
export function encodeValue(value: unknown): EncodedValue {
  if (value === null || value === undefined) return null
  switch (typeof value) {
    case "boolean":
      return value
    case "string":
      assertWellFormed(value)
      return value
    case "number":
      if (Number.isNaN(value)) return { $float: "NaN" }
      if (value === Number.POSITIVE_INFINITY) return { $float: "Infinity" }
      if (value === Number.NEGATIVE_INFINITY) return { $float: "-Infinity" }
      if (Object.is(value, -0)) return { $float: "-0" }
      return value
    default:
      throw new StructuredFormatError(
        `a ${value instanceof Date ? "Date" : Array.isArray(value) ? "array" : typeof value} value is outside structured journal format version 1`,
      )
  }
}

/** Value equality (SPEC.md §5): identical canonical serializations. */
export function sameValue(left: EncodedValue, right: EncodedValue): boolean {
  if (left === right) return true
  if (typeof left === "object" && left !== null && typeof right === "object" && right !== null) {
    return left.$float === right.$float
  }
  return false
}

export function assertIdentifier(kind: string, name: string): void {
  if (!IDENTIFIER.test(name)) {
    throw new StructuredFormatError(
      `${kind} name ${JSON.stringify(name)} is outside the portable identifier rule ${IDENTIFIER.source}`,
    )
  }
}

/** `sha256:` and the lowercase hexadecimal SHA-256 of the UTF-8 bytes of `text`. */
export async function sha256Digest(text: string): Promise<string> {
  return `sha256:${await sha256Hex(text)}`
}

export async function sha256Hex(text: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle
  if (subtle === undefined) {
    throw new StructuredFormatError("structured journals need Web Crypto (crypto.subtle)")
  }
  const digest = new Uint8Array(await subtle.digest("SHA-256", new TextEncoder().encode(text)))
  let hex = ""
  for (const byte of digest) hex += byte.toString(16).padStart(2, "0")
  return hex
}

/** A table of the logical state (SPEC.md §13): schema, indexes, counters and rows. */
export type LogicalTableInput = {
  readonly name: string
  readonly schema: TableSchema
  readonly indexes: readonly IndexDefinition[]
  readonly identityNext: number | null
  /** Rows as value arrays in column order. */
  readonly rows: readonly (readonly EncodedValue[])[]
}

/** The normalized logical-state document (SPEC.md §13). */
export function logicalStateDocument(tables: readonly LogicalTableInput[]): unknown {
  const normalized = tables.map((table) => {
    const schema = table.schema
    return {
      checks: sortCanonical(schema.checks),
      columns: schema.columns.map((column) =>
        column.default === undefined
          ? { name: column.name, notNull: column.notNull, type: column.type }
          : {
              default: column.default,
              name: column.name,
              notNull: column.notNull,
              type: column.type,
            },
      ),
      foreignKeys: sortCanonical(schema.foreignKeys),
      identity:
        schema.identity === null
          ? null
          : {
              column: schema.identity.column,
              next: table.identityNext,
              seed: schema.identity.seed,
              step: schema.identity.step,
            },
      indexes: [...table.indexes].sort((left, right) => compareUtf8(left.name, right.name)),
      name: table.name,
      primaryKey: schema.primaryKey,
      rows: sortCanonical(table.rows),
      uniques: sortCanonical(schema.uniques),
    }
  })
  normalized.sort((left, right) => compareUtf8(left.name, right.name))
  return { format: LOGICAL_STATE_FORMAT, formatVersion: FORMAT_VERSION, tables: normalized }
}

export async function logicalStateDigest(tables: readonly LogicalTableInput[]): Promise<string> {
  return await sha256Digest(canonicalJson(logicalStateDocument(tables)))
}

function sortCanonical<T>(values: readonly T[]): readonly T[] {
  return values
    .map((value) => ({ key: canonicalJson(value), value }))
    .sort((left, right) => compareUtf8(left.key, right.key))
    .map((entry) => entry.value)
}

const encoder = new TextEncoder()

/** Orders strings by their UTF-8 bytes (unsigned, lexicographic). */
export function compareUtf8(left: string, right: string): number {
  if (left === right) return 0
  // ASCII fast path: UTF-16 order equals UTF-8 order below U+0080.
  if (isAscii(left) && isAscii(right)) return left < right ? -1 : 1
  const a = encoder.encode(left)
  const b = encoder.encode(right)
  const length = Math.min(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const difference = (a[index] as number) - (b[index] as number)
    if (difference !== 0) return difference
  }
  return a.length - b.length
}

function isAscii(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) > 0x7f) return false
  }
  return true
}

function assertWellFormed(text: string): void {
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new StructuredFormatError("a string contains a lone surrogate")
      }
      index += 1
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new StructuredFormatError("a string contains a lone surrogate")
    }
  }
}

/** The version 3 manifest of a new, empty structured database (SPEC.md §10, M3). */
export function initialManifest(now: string): StructuredManifest {
  return {
    createdAt: now,
    journal: {
      checkpoint: null,
      format: JOURNAL_FORMAT,
      formatVersion: FORMAT_VERSION,
      origin: { kind: "created" },
    },
    logSegments: [],
    metadata: { storageEngine: "gitdb" },
    sequence: 0,
    updatedAt: now,
    version: STRUCTURED_MANIFEST_VERSION,
  }
}

/** What a stored manifest is, decided from its bytes without trusting its shape. */
export type ManifestClassification =
  | { readonly kind: "structured"; readonly manifest: StructuredManifest }
  | { readonly kind: "sql"; readonly version: number }

/**
 * Classifies stored manifest bytes: a version 3 manifest is parsed strictly
 * (canonical bytes, known format and version, exact members, M1 and M3);
 * a version 1 or 2 manifest is a SQL-journal database, and so is a version 4
 * manifest of the compacted SQL shape (#61). Anything else, including a
 * version 4 manifest that declares a `journal`, throws
 * `StructuredFormatError`. The journal itself is not read here.
 */
export function classifyManifest(bytes: string): ManifestClassification {
  let parsed: unknown
  try {
    parsed = JSON.parse(bytes)
  } catch (error: unknown) {
    throw new StructuredFormatError(`the manifest is not JSON: ${String(error)}`)
  }
  if (!isObject(parsed)) throw new StructuredFormatError("the manifest is not a JSON object")
  const version = parsed["version"]
  if (version === 1 || version === 2) return { kind: "sql", version }
  if (version === COMPACTED_SQL_MANIFEST_VERSION && isCompactedSqlManifestShape(parsed)) {
    return { kind: "sql", version }
  }
  if (version !== STRUCTURED_MANIFEST_VERSION) {
    throw new StructuredFormatError(
      `unsupported manifest version ${JSON.stringify(version)}`,
      "unsupportedVersion",
    )
  }
  let canonical: string
  try {
    canonical = canonicalJson(parsed)
  } catch (error: unknown) {
    throw new StructuredFormatError(`the manifest holds a non-JSON value: ${String(error)}`)
  }
  if (canonical !== bytes) {
    throw new StructuredFormatError(
      "the version 3 manifest bytes are not canonical JSON",
      "nonCanonical",
    )
  }
  exactMembers(
    "manifest",
    parsed,
    ["createdAt", "journal", "logSegments", "metadata", "sequence", "updatedAt", "version"],
    [],
  )
  const journal = parsed["journal"]
  if (!isObject(journal)) throw new StructuredFormatError("manifest journal is not an object")
  exactMembers("manifest journal", journal, ["checkpoint", "format", "formatVersion", "origin"], [])
  if (journal["format"] !== JOURNAL_FORMAT) {
    throw new StructuredFormatError("manifest journal format is not gitdb.structured-journal")
  }
  if (journal["formatVersion"] !== FORMAT_VERSION) {
    throw new StructuredFormatError(
      `unsupported journal formatVersion ${JSON.stringify(journal["formatVersion"])}`,
      "unsupportedVersion",
    )
  }
  assertOrigin(journal["origin"])
  const checkpoint = journal["checkpoint"]
  if (checkpoint !== null) {
    if (!isObject(checkpoint)) throw new StructuredFormatError("manifest checkpoint is malformed")
    exactMembers("manifest checkpoint", checkpoint, ["digest", "sequence", "stateDigest"], [])
    if (
      !isCount(checkpoint["sequence"]) ||
      !isDigest(checkpoint["digest"]) ||
      !isDigest(checkpoint["stateDigest"])
    ) {
      throw new StructuredFormatError("manifest checkpoint is malformed")
    }
  }
  const metadata = parsed["metadata"]
  if (
    !isObject(metadata) ||
    metadata["storageEngine"] !== "gitdb" ||
    Object.keys(metadata).length !== 1
  ) {
    throw new StructuredFormatError("manifest metadata is malformed")
  }
  const sequence = parsed["sequence"]
  const segments = parsed["logSegments"]
  if (
    !isCount(sequence) ||
    !Array.isArray(segments) ||
    !segments.every((segment) => typeof segment === "string" && /^[0-9]{20}$/.test(segment)) ||
    !isTimestamp(parsed["createdAt"]) ||
    !isTimestamp(parsed["updatedAt"])
  ) {
    throw new StructuredFormatError("manifest members are malformed")
  }
  for (let index = 1; index < segments.length; index += 1) {
    if ((segments[index - 1] as string) >= (segments[index] as string)) {
      throw new StructuredFormatError(
        "manifest logSegments are not strictly increasing (M1)",
        "sequence",
      )
    }
  }
  if (sequence === 0 && (segments.length > 0 || checkpoint !== null)) {
    throw new StructuredFormatError("an empty database lists journal state (M3)", "sequence")
  }
  const last = segments.at(-1)
  if (last !== undefined && Number.parseInt(last as string, 10) !== sequence) {
    throw new StructuredFormatError(
      "the last listed segment does not end at the manifest sequence",
      "sequence",
    )
  }
  if (last === undefined && sequence > 0 && checkpoint?.["sequence"] !== sequence) {
    throw new StructuredFormatError(
      "the manifest lists no journal up to its sequence (M2)",
      "sequence",
    )
  }
  return { kind: "structured", manifest: parsed as unknown as StructuredManifest }
}

/** `journal.origin`: `{kind: "created"}` or a migrated origin (SPEC.md §18), exactly. */
function assertOrigin(origin: unknown): void {
  if (!isObject(origin)) throw new StructuredFormatError("manifest journal origin is not an object")
  if (origin["kind"] === "created") {
    exactMembers("manifest journal origin", origin, ["kind"], [])
    return
  }
  if (origin["kind"] !== "migrated") {
    throw new StructuredFormatError("manifest journal origin kind is not created or migrated")
  }
  exactMembers("manifest journal origin", origin, ["history", "kind", "source"], [])
  if (origin["history"] !== "transactions" && origin["history"] !== "checkpoint") {
    throw new StructuredFormatError("manifest journal origin history is malformed")
  }
  const source = origin["source"]
  if (!isObject(source)) throw new StructuredFormatError("manifest origin source is malformed")
  exactMembers(
    "manifest origin source",
    source,
    ["format", "revision", "sequence", "stateDigest"],
    [],
  )
  const revision = source["revision"]
  if (
    (source["format"] !== "sql" && source["format"] !== JOURNAL_FORMAT) ||
    (revision !== null &&
      (typeof revision !== "string" || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(revision))) ||
    !isCount(source["sequence"]) ||
    !isDigest(source["stateDigest"])
  ) {
    throw new StructuredFormatError("manifest origin source is malformed")
  }
}

function exactMembers(
  label: string,
  object: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
): void {
  for (const name of required) {
    if (!Object.hasOwn(object, name)) throw new StructuredFormatError(`${label} lacks ${name}`)
  }
  for (const name of Object.keys(object)) {
    if (!required.includes(name) && !optional.includes(name)) {
      throw new StructuredFormatError(`${label} has unknown member ${name}`)
    }
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function isDigest(value: unknown): boolean {
  return typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value)
}

function isTimestamp(value: unknown): boolean {
  return (
    typeof value === "string" &&
    /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?Z$/.test(value)
  )
}
