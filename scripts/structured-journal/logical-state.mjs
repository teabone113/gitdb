// Canonical JSON and logical-state digests of the structured mutation journal
// format (#34), as specified in docs/structured-journal/SPEC.md (sections
// "Canonical JSON" and "Logical state and digests").
//
// Dependency-free and runtime-independent: it is shared by the format tests
// and the baseline harness and never imported by the GitDB runtime. The
// stdlib-only Python checker (check_vectors.py) implements the same rules
// separately, so the digest vectors are verified by two implementations.
import { createHash } from "node:crypto"

export const JOURNAL_FORMAT = "gitdb.structured-journal"
export const LOGICAL_STATE_FORMAT = "gitdb.logical-state"
export const FORMAT_VERSION = 1

const FLOAT_TAGS = new Set(["-0", "Infinity", "-Infinity", "NaN"])

/**
 * RFC 8785 (JCS) serialization of a JSON value: no whitespace, object members
 * sorted by the UTF-16 code units of their names, ECMAScript number and string
 * serialization. Throws for values JSON cannot carry exactly (non-finite
 * numbers, negative zero, lone surrogates, non-JSON types).
 */
export function canonicalJson(value) {
  if (value === null) return "null"
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false"
    case "number":
      if (!Number.isFinite(value)) throw new TypeError(`non-finite number ${value} is not JSON`)
      if (Object.is(value, -0))
        throw new TypeError("negative zero must be encoded as a tagged value")
      return String(value)
    case "string":
      if (!isWellFormed(value)) throw new TypeError("string contains a lone surrogate")
      return JSON.stringify(value)
    case "object": {
      if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
      const names = Object.keys(value).sort()
      return `{${names
        .map((name) => {
          if (!isWellFormed(name)) throw new TypeError("member name contains a lone surrogate")
          return `${JSON.stringify(name)}:${canonicalJson(value[name])}`
        })
        .join(",")}}`
    }
    default:
      throw new TypeError(`${typeof value} is not a JSON value`)
  }
}

/** `sha256:` and the lowercase hexadecimal SHA-256 of the UTF-8 bytes of `text`. */
export function sha256Digest(text) {
  return `sha256:${createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex")}`
}

/** Orders canonical serializations by their UTF-8 bytes (unsigned, lexicographic). */
export function compareCanonical(left, right) {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"))
}

/**
 * The journal encoding of an in-memory cell value: JSON null, booleans,
 * strings and finite non-negative-zero numbers as themselves; negative zero,
 * infinities and NaN as `{"$float": "-0" | "Infinity" | "-Infinity" | "NaN"}`.
 * `undefined` is SQL NULL. Anything else is outside format version 1.
 */
export function encodeValue(value) {
  if (value === null || value === undefined) return null
  if (typeof value === "boolean") return value
  if (typeof value === "string") {
    if (!isWellFormed(value)) throw new TypeError("string contains a lone surrogate")
    return value
  }
  if (typeof value === "number") {
    if (Number.isNaN(value)) return { $float: "NaN" }
    if (value === Number.POSITIVE_INFINITY) return { $float: "Infinity" }
    if (value === Number.NEGATIVE_INFINITY) return { $float: "-Infinity" }
    if (Object.is(value, -0)) return { $float: "-0" }
    return value
  }
  throw new TypeError(`${typeof value} values are outside structured journal format version 1`)
}

/** The inverse of `encodeValue`; throws for anything that is not an encoded value. */
export function decodeValue(encoded) {
  if (encoded === null || typeof encoded === "boolean" || typeof encoded === "string") {
    return encoded
  }
  if (typeof encoded === "number") {
    if (!Number.isFinite(encoded) || Object.is(encoded, -0)) {
      throw new TypeError("raw non-finite or negative-zero number")
    }
    return encoded
  }
  if (
    typeof encoded === "object" &&
    !Array.isArray(encoded) &&
    Object.keys(encoded).length === 1 &&
    FLOAT_TAGS.has(encoded.$float)
  ) {
    switch (encoded.$float) {
      case "-0":
        return -0
      case "Infinity":
        return Number.POSITIVE_INFINITY
      case "-Infinity":
        return Number.NEGATIVE_INFINITY
      default:
        return Number.NaN
    }
  }
  throw new TypeError(`not an encoded value: ${JSON.stringify(encoded)}`)
}

/**
 * Normalizes a logical state (`{ tables: [...] }`, see SPEC.md) to its
 * canonical document: tables by name, set-valued members (uniques, checks,
 * foreign keys) by canonical bytes, indexes by name, rows by the canonical
 * bytes of their value arrays. Column, key and index column order is kept.
 * Rows may be given as arrays in column order or as objects keyed by column
 * (absent columns are NULL); cell values must already be encoded.
 */
export function logicalStateDocument(state) {
  const tables = state.tables.map((table) => {
    const columns = table.columns.map((column) => {
      const normalized = {
        name: column.name,
        notNull: column.notNull === true,
        type: column.type ?? null,
      }
      return column.default === undefined ? normalized : { ...normalized, default: column.default }
    })
    const names = columns.map((column) => column.name)
    const rows = table.rows.map((row) =>
      Array.isArray(row)
        ? row
        : names.map((name) => (Object.hasOwn(row, name) ? (row[name] ?? null) : null)),
    )
    for (const row of rows) {
      if (row.length !== names.length) {
        throw new TypeError(
          `a row of ${table.name} has ${row.length} values for ${names.length} columns`,
        )
      }
    }
    return {
      checks: sortCanonical(table.checks ?? []),
      columns,
      foreignKeys: sortCanonical(table.foreignKeys ?? []),
      identity: table.identity ?? null,
      indexes: [...(table.indexes ?? [])].sort((left, right) =>
        compareCanonical(left.name, right.name),
      ),
      name: table.name,
      primaryKey: table.primaryKey ?? [],
      rows: sortCanonical(rows),
      uniques: sortCanonical(table.uniques ?? []),
    }
  })
  tables.sort((left, right) => compareCanonical(left.name, right.name))
  return { format: LOGICAL_STATE_FORMAT, formatVersion: FORMAT_VERSION, tables }
}

/** The canonical serialization and `sha256:` digest of a logical state. */
export function stateDigest(state) {
  const canonical = canonicalJson(logicalStateDocument(state))
  return { canonical, digest: sha256Digest(canonical) }
}

function sortCanonical(values) {
  return values
    .map((value) => ({ key: canonicalJson(value), value }))
    .sort((left, right) => compareCanonical(left.key, right.key))
    .map((entry) => entry.value)
}

function isWellFormed(text) {
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
      index += 1
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false
    }
  }
  return true
}
