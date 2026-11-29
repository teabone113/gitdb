import { z } from "zod"
import type { JsonPrimitive, SqlRow } from "../types.js"

const PrimitiveSchema = z.union([z.string(), z.number(), z.boolean(), z.null()])
const RowSchema = z.record(z.string(), PrimitiveSchema)

/**
 * Engine rows as public SQL rows. `undefinedAsNull` (structured journals,
 * #35) reads a NULL the engine holds as `undefined` as `null` instead of
 * failing the call (PG-12); SQL mode keeps its existing behavior.
 */
export function toRows(
  value: unknown,
  options: { readonly undefinedAsNull?: boolean } = {},
): readonly SqlRow[] {
  if (!Array.isArray(value)) {
    return []
  }
  if (options.undefinedAsNull === true) {
    return value.map(structuredRow)
  }
  return value.map((row) => RowSchema.parse(row))
}

/**
 * A row of a structured-journal database: every format version 1 value is
 * returned as stored (including negative zero, infinities and NaN, which
 * structured journals preserve, PG-7), and an `undefined` NULL as `null`.
 * Anything else fails exactly as in SQL mode.
 */
function structuredRow(row: unknown): SqlRow {
  if (row === null || typeof row !== "object" || Array.isArray(row)) return RowSchema.parse(row)
  const copy: Record<string, JsonPrimitive> = {}
  for (const [key, value] of Object.entries(row)) {
    if (value === undefined || value === null) copy[key] = null
    else if (typeof value === "number" || typeof value === "string" || typeof value === "boolean") {
      copy[key] = value
    } else {
      RowSchema.parse({ [key]: value })
    }
  }
  return copy
}

export function primitiveToWire(value: JsonPrimitive): string | null {
  if (value === null) {
    return null
  }
  return String(value)
}

export function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) {
    return "NULL"
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "NULL"
  }
  if (typeof value === "boolean") {
    return value ? "TRUE" : "FALSE"
  }
  return `'${String(value).replaceAll("'", "''")}'`
}
