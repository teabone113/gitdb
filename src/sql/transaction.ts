import { SqlExecutionError } from "../errors.js"
import type { SqlResult } from "../types.js"
import type { AlaSqlDatabase } from "./database.js"
import { execOn } from "./database.js"
import { commandTag, isMutation, isTransactionControl, normalizeGitDbSql } from "./normalize.js"
import { toRows } from "./rows.js"
import { classifyStatement } from "./statement-kind.js"

export interface GitDbTransaction {
  execute(sql: string): Promise<SqlResult>
}

export class EngineTransaction implements GitDbTransaction {
  readonly #db: AlaSqlDatabase
  readonly #mutations: string[] = []

  constructor(db: AlaSqlDatabase) {
    this.#db = db
  }

  async execute(sql: string): Promise<SqlResult> {
    if (isTransactionControl(sql)) {
      return { command: commandTag(sql, 0), rowCount: 0, rows: [] }
    }
    const normalized = normalizeGitDbSql(sql)
    const result = execOn(this.#db, normalized, sql)
    const rows = toRows(result)
    const rowCount = rows.length > 0 ? rows.length : typeof result === "number" ? result : 0
    if (isMutation(sql)) {
      this.#mutations.push(sql)
    }
    return { command: commandTag(sql, rowCount), rowCount, rows }
  }

  mutations(): readonly string[] {
    return this.#mutations
  }
}

/**
 * Decides, before anything executes, whether a SQL call may run as a read of
 * a pinned revision. Transaction control is a no-op (`null`); a call that
 * would write anything throws `refuseWrite()`, and one that is not a single
 * supported query throws `SqlExecutionError`. Returns the normalized SQL to
 * execute. Exact-base publication (#10) replaces the write refusal with staging.
 */
export function pinnedReadSql(sql: string, refuseWrite: () => Error): string | null {
  if (/^\s*(begin|commit|rollback)(?:\s+transaction)?\s*;?\s*$/i.test(sql)) {
    return null
  }
  const normalized = normalizeGitDbSql(sql)
  const statement = classifyStatement(normalized)
  if (statement.kind === "write") {
    throw refuseWrite()
  }
  if (statement.kind === "unsupported") {
    throw new SqlExecutionError(
      sql,
      `a revision-aware database executes only single read queries; this call is not one: ${statement.reason}`,
    )
  }
  return normalized
}

/**
 * A transaction on a pinned revision: reads run on the pinned state, and any
 * write is refused before it executes. A refusal is remembered, so the
 * transaction fails even when its callback catches the error.
 */
export class PinnedReadTransaction implements GitDbTransaction {
  readonly #db: AlaSqlDatabase
  readonly #refuseWrite: () => Error
  #refused: Error | null = null

  constructor(db: AlaSqlDatabase, refuseWrite: () => Error) {
    this.#db = db
    this.#refuseWrite = refuseWrite
  }

  async execute(sql: string): Promise<SqlResult> {
    const normalized = pinnedReadSql(sql, () => {
      this.#refused ??= this.#refuseWrite()
      return this.#refused
    })
    if (normalized === null) {
      return { command: commandTag(sql, 0), rowCount: 0, rows: [] }
    }
    const rows = toRows(execOn(this.#db, normalized, sql))
    return { command: commandTag(sql, rows.length), rowCount: rows.length, rows }
  }

  /** The refusal of a write this transaction attempted, if any. */
  refused(): Error | null {
    return this.#refused
  }
}
