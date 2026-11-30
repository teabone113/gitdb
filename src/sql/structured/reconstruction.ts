/**
 * SQL reconstruction of a logical state (#37, docs/structured-journal/SPEC.md
 * §18 "Structured → SQL"): the SQL-journal statements that rebuild a
 * structured database's logical state through GitDB's SQL engine — schema
 * (generated DDL, the same trusted generator structured replay uses), rows,
 * identity counters and indexes. They are state reconstruction, not the
 * source's historical statements.
 *
 * Only states the SQL journal can rebuild **exactly** are accepted. Anything
 * else is refused with `ReconstructionRefusal` before any statement is
 * produced:
 *
 * - values SQL text cannot carry: negative zero, ±∞ and NaN (SQL journals
 *   and visible snapshots are JSON, PG-7), strings with a backslash before a
 *   quote or at their end (AlaSQL's string lexer treats `\'` as an escape);
 * - statements GitDB's SQL normalizer would rewrite (`normalizeGitDbSql`
 *   strips `"` and rewrites words such as `TEXT` anywhere in the text);
 * - non-numeric values in a column whose declared type AlaSQL coerces on
 *   `INSERT … VALUES` (`INT`, `FLOAT`, `NUMBER`, `MONEY`);
 * - NULL anywhere in a row: SQL mode stores it as a missing property, which
 *   its own snapshot and revision-aware reads reject (PG-12, SPEC.md §15),
 *   so the target could not be opened;
 * - identity counters the engine cannot be driven to by inserts (see
 *   `identityStatements`);
 * - foreign-key cycles between tables.
 *
 * The caller still replays the statements through the SQL engine and
 * compares state digests before anything is published; this module only
 * decides what to try and refuses what certainly cannot work.
 */
import { normalizeGitDbSql } from "../normalize.js"
import type { EncodedValue, LogicalTableInput } from "./format.js"
import { StructuredFormatError } from "./format.js"
import {
  columnList,
  createIndexSql,
  createTableSql,
  creationOrder,
  numberLiteral,
  quote,
} from "./replay.js"

/** Rows per reconstruction `INSERT` statement (one SQL journal segment each). */
export const RECONSTRUCTION_ROWS_PER_STATEMENT = 1000

/** Column types AlaSQL 4.17.3 coerces with `+value` on `INSERT … VALUES` (exact, upper case). */
const COERCING_TYPES: ReadonlySet<string> = new Set(["INT", "FLOAT", "NUMBER", "MONEY"])

/** Why a state cannot be reconstructed exactly as a SQL journal. */
export class ReconstructionRefusal extends Error {
  readonly name = "ReconstructionRefusal"
}

export type SqlReconstruction = {
  /** One statement per SQL journal entry, in order. */
  readonly statements: readonly string[]
  readonly tables: number
  readonly rows: number
}

/** The SQL statements that rebuild `tables` (a logical state, SPEC.md §13) exactly. */
export function sqlReconstruction(
  tables: readonly LogicalTableInput[],
  rowsPerStatement = RECONSTRUCTION_ROWS_PER_STATEMENT,
): SqlReconstruction {
  if (!Number.isSafeInteger(rowsPerStatement) || rowsPerStatement < 1) {
    throw new Error("rowsPerStatement must be a positive integer")
  }
  let ordered: readonly LogicalTableInput[]
  try {
    ordered = creationOrder(tables)
  } catch (error: unknown) {
    if (error instanceof StructuredFormatError) throw new ReconstructionRefusal(error.message)
    throw error
  }
  const schema: string[] = []
  const data: string[] = []
  const indexes: string[] = []
  let rows = 0
  for (const table of ordered) {
    schema.push(checked(createTableSql(table.name, table.schema)))
    const columns = table.schema.columns.map((column) => column.name)
    const encoders = table.schema.columns.map((column) => {
      const coerces = column.type !== null && COERCING_TYPES.has(column.type)
      return (value: EncodedValue) => {
        if (coerces && value !== null && typeof value !== "number") {
          throw new ReconstructionRefusal(
            `table ${table.name} column ${column.name} (${column.type}) holds a non-numeric value, which an INSERT would coerce`,
          )
        }
        return literal(value, `table ${table.name} column ${column.name}`)
      }
    })
    const ordering = rowOrder(table)
    const head = `INSERT INTO ${quote(table.name)} (${columnList(columns)}) VALUES `
    for (let start = 0; start < ordering.length; start += rowsPerStatement) {
      const values = ordering
        .slice(start, start + rowsPerStatement)
        .map((row) => `(${row.map((value, index) => encode(encoders, index, value)).join(", ")})`)
      data.push(checked(`${head}${values.join(", ")}`))
    }
    rows += ordering.length
    data.push(...identityStatements(table, ordering).map(checked))
    for (const index of table.indexes) indexes.push(checked(createIndexSql(table.name, index)))
  }
  return { rows, statements: [...schema, ...data, ...indexes], tables: ordered.length }
}

/**
 * Insertion order: physical order, except that a table with an identity
 * column inserts in ascending identity order, which leaves the engine's
 * counter at its lowest reachable value (`identityStatements`).
 */
function rowOrder(table: LogicalTableInput): readonly (readonly EncodedValue[])[] {
  const identity = table.schema.identity
  if (identity === null) return table.rows
  const at = table.schema.columns.findIndex((column) => column.name === identity.column)
  for (const row of table.rows) {
    const value = row[at]
    if (typeof value !== "number") {
      throw new ReconstructionRefusal(
        `table ${table.name} identity column ${identity.column} holds a non-numeric value`,
      )
    }
  }
  return [...table.rows].sort((left, right) => (left[at] as number) - (right[at] as number))
}

/**
 * Statements that leave the identity counter at the state's `next`. AlaSQL
 * sets the counter after an insert to `value + step` when the inserted
 * identity value is at least the counter, and otherwise advances it by
 * `step`. Inserting the rows in ascending identity order reaches the lowest
 * counter; a higher one (rows deleted at the end, a jump) is reached by
 * inserting one placeholder row at `next - step` and deleting it, which is
 * only done when the placeholder cannot be refused: no `CHECK`, no foreign
 * key, every other column nullable and outside the primary key and every
 * unique constraint. Every other mismatch is refused.
 */
function identityStatements(
  table: LogicalTableInput,
  ordering: readonly (readonly EncodedValue[])[],
): readonly string[] {
  const identity = table.schema.identity
  if (identity === null) return []
  const target = table.identityNext
  if (target === null) {
    throw new ReconstructionRefusal(`table ${table.name} has an identity without a counter`)
  }
  const at = table.schema.columns.findIndex((column) => column.name === identity.column)
  let counter = identity.seed
  for (const row of ordering) {
    const value = row[at] as number
    counter = value >= counter ? value + identity.step : counter + identity.step
  }
  if (counter === target) return []
  const placeholder = target - identity.step
  const others = table.schema.columns.filter((column) => column.name !== identity.column)
  const constrained = new Set([...table.schema.primaryKey, ...table.schema.uniques.flat()])
  constrained.delete(identity.column)
  const safe =
    identity.step > 0 &&
    placeholder >= counter &&
    Number.isSafeInteger(placeholder) &&
    table.schema.checks.length === 0 &&
    table.schema.foreignKeys.length === 0 &&
    others.every((column) => !column.notNull && !constrained.has(column.name))
  if (!safe) {
    throw new ReconstructionRefusal(
      `table ${table.name} identity counter ${identity.column} is at ${target}, which inserting its rows cannot reproduce (they leave it at ${counter})`,
    )
  }
  const value = numberLiteral(placeholder)
  return [
    `INSERT INTO ${quote(table.name)} (${quote(identity.column)}) VALUES (${value})`,
    `DELETE FROM ${quote(table.name)} WHERE ${quote(identity.column)} = ${value}`,
  ]
}

function encode(
  encoders: readonly ((value: EncodedValue) => string)[],
  index: number,
  value: EncodedValue,
): string {
  const encoder = encoders[index]
  if (encoder === undefined) throw new Error("a row holds more values than its table has columns")
  return encoder(value)
}

function literal(value: EncodedValue, where: string): string {
  if (value === null) {
    // PG-12 (SPEC.md §15): AlaSQL holds a SQL-mode NULL as a missing
    // property, which SQL mode's snapshot and revision-aware reads reject,
    // so a reconstructed database holding one could not be opened.
    throw new ReconstructionRefusal(
      `${where} holds NULL, which a SQL-journal database cannot serve (PG-12)`,
    )
  }
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE"
  if (typeof value === "number") return numberLiteral(value)
  if (typeof value === "string") {
    if (/\\(?='|$)/.test(value)) {
      throw new ReconstructionRefusal(
        `${where} holds a string with a backslash before a quote or at its end, which SQL text cannot carry exactly`,
      )
    }
    return `'${value.replaceAll("'", "''")}'`
  }
  throw new ReconstructionRefusal(`${where} holds ${value.$float}, which SQL text cannot carry`)
}

/** A statement GitDB's SQL normalizer leaves unchanged, so it runs as written. */
function checked(statement: string): string {
  if (normalizeGitDbSql(statement) !== statement) {
    throw new ReconstructionRefusal(
      `a reconstruction statement would be rewritten by GitDB's SQL normalizer (a double quote or a type word such as TEXT in a name or value): ${statement.slice(0, 200)}`,
    )
  }
  return statement
}
