import { SqlExecutionError } from "../errors.js"
import type { SqlResult } from "../types.js"
import type { AlaSqlDatabase } from "./database.js"
import { disposeDatabase, execOn, schemaStatements } from "./database.js"
import { commandTag, isMutation, isTransactionControl, normalizeGitDbSql } from "./normalize.js"
import { toRows } from "./rows.js"
import { classifyStatement, schemaWriteRefusal } from "./statement-kind.js"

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

/** A SQL call on a revision-aware database, classified before anything executes. */
export type PinnedStatement =
  | { readonly kind: "control" }
  | { readonly kind: "read"; readonly normalized: string }
  | { readonly kind: "write"; readonly normalized: string }

/**
 * Decides, before anything executes, what a SQL call on a revision-aware
 * database is: a single transaction-control command (a no-op), a single
 * read query, or a write whose journal entry reproduces it (see
 * `GitDbStatementKind`). Anything else throws `SqlExecutionError`, so
 * ambiguous or unreproducible SQL never runs as a read or a write.
 */
export function classifyPinnedSql(sql: string): PinnedStatement {
  if (/^\s*(begin|commit|rollback)(?:\s+transaction)?\s*;?\s*$/i.test(sql)) {
    return { kind: "control" }
  }
  const normalized = normalizeGitDbSql(sql)
  const statement = classifyStatement(normalized)
  if (statement.kind === "unsupported") {
    throw new SqlExecutionError(
      sql,
      `a revision-aware database executes only single read queries and reproducible writes; this call is neither: ${statement.reason}`,
    )
  }
  return { kind: statement.kind, normalized }
}

/**
 * A transaction on a revision-aware database. Reads run on the committed
 * state until the first write, then on a staged copy of it, so they see the
 * transaction's own changes while ordinary queries keep the committed state.
 * Writes are classified before they execute and recorded in order as the
 * journal of the candidate the engine publishes.
 *
 * Fail-closed rules that make the staged state and the journal agree:
 * - a write that fails (possibly part-way) poisons the transaction, and so
 *   does a write refused because the store cannot publish (`refuseWrite`):
 *   the transaction fails even if its callback caught the error;
 * - unsupported SQL is refused before it executes and changes nothing, and so
 *   is a write to a schema whose defaults, checks, triggers or views are not
 *   reproducible (see `schemaWriteRefusal`);
 * - a write basis that cannot be staged (see `stage`) poisons the transaction;
 * - once the transaction finished, every further call is refused, so a
 *   callback that kept the handle cannot change a promoted state.
 */
export class PinnedTransaction implements GitDbTransaction {
  readonly #committed: () => AlaSqlDatabase
  readonly #stage: () => Promise<AlaSqlDatabase>
  readonly #refuseWrite: (() => Error) | null
  readonly #executeWrite: (staged: AlaSqlDatabase, normalized: string, sql: string) => unknown
  readonly #undefinedAsNull: boolean
  readonly #writes: string[] = []
  #staging: Promise<AlaSqlDatabase> | null = null
  #staged: AlaSqlDatabase | null = null
  #failure: Error | null = null
  #finished = false

  constructor(input: {
    /** The committed state, read until the first write. */
    readonly committed: () => AlaSqlDatabase
    /**
     * Makes the staged copy the first write runs on: an isolated copy of a
     * faithful write basis of the committed state. Called at most once.
     */
    readonly stage: () => Promise<AlaSqlDatabase>
    /** Set when the store cannot publish: every write is refused with this error. */
    readonly refuseWrite: (() => Error) | null
    /**
     * Runs one classified write on the staged copy; defaults to `execOn`.
     * Structured journals (#35) capture the write's resolved effects here.
     */
    readonly executeWrite?: (staged: AlaSqlDatabase, normalized: string, sql: string) => unknown
    /** Structured journals (#35): results read engine `undefined` NULLs as `null` (see `toRows`). */
    readonly undefinedAsNull?: boolean
  }) {
    this.#committed = input.committed
    this.#stage = input.stage
    this.#refuseWrite = input.refuseWrite
    this.#executeWrite = input.executeWrite ?? execOn
    this.#undefinedAsNull = input.undefinedAsNull === true
  }

  async execute(sql: string): Promise<SqlResult> {
    if (this.#finished) {
      throw new SqlExecutionError(sql, "the transaction has already finished")
    }
    const statement = classifyPinnedSql(sql)
    if (statement.kind === "control") {
      return { command: commandTag(sql, 0), rowCount: 0, rows: [] }
    }
    if (statement.kind === "read") {
      const rows = toRows(execOn(this.#staged ?? this.#committed(), statement.normalized, sql), {
        undefinedAsNull: this.#undefinedAsNull,
      })
      return { command: commandTag(sql, rows.length), rowCount: rows.length, rows }
    }
    if (this.#refuseWrite !== null) {
      this.#failure ??= this.#refuseWrite()
      throw this.#failure
    }
    if (this.#failure !== null) {
      throw this.#failure
    }
    let staged: AlaSqlDatabase
    try {
      this.#staging ??= this.#stage()
      staged = await this.#staging
    } catch (error: unknown) {
      this.#failure ??= error instanceof Error ? error : new SqlExecutionError(sql, String(error))
      throw this.#failure
    }
    if (this.#finished) {
      // The callback returned without awaiting this write: the staged copy
      // was never handed to the engine, so it is released here.
      if (this.#staged === null) {
        disposeDatabase(staged)
      }
      throw new SqlExecutionError(sql, "the transaction has already finished")
    }
    this.#staged ??= staged
    if (this.#failure !== null) {
      throw this.#failure
    }
    const schema = schemaWriteRefusal(schemaStatements(staged))
    if (schema !== null) {
      throw new SqlExecutionError(
        sql,
        `a revision-aware write must be reproducible from its journal entry, and ${schema}; nothing was executed`,
      )
    }
    try {
      const result = this.#executeWrite(staged, statement.normalized, sql)
      // Recorded as soon as it changed the staged state, before anything else can fail.
      this.#writes.push(sql)
      return pinnedResult(sql, result, this.#undefinedAsNull)
    } catch (error: unknown) {
      this.#failure = error instanceof Error ? error : new SqlExecutionError(sql, String(error))
      throw this.#failure
    }
  }

  /**
   * Ends the transaction: no further call executes. Returns the staged state
   * and its journal, or throws the failure that poisoned the transaction.
   */
  finish(): { readonly staged: AlaSqlDatabase | null; readonly writes: readonly string[] } {
    this.#finished = true
    if (this.#failure !== null) {
      throw this.#failure
    }
    return { staged: this.#staged, writes: this.#writes }
  }

  /** Ends the transaction without using its result; returns the staged state to dispose of. */
  abandon(): AlaSqlDatabase | null {
    this.#finished = true
    return this.#staged
  }
}

/**
 * The result of one SQL call. A call of several statements (a write after a
 * read) reports its last statement, as AlaSQL returns one result per statement.
 */
function pinnedResult(sql: string, result: unknown, undefinedAsNull = false): SqlResult {
  const last =
    Array.isArray(result) &&
    result.length > 0 &&
    result.every((item) => Array.isArray(item) || typeof item === "number" || item === undefined)
      ? result.at(-1)
      : result
  const rows = toRows(last, { undefinedAsNull })
  const rowCount = rows.length > 0 ? rows.length : typeof last === "number" ? last : 0
  return { command: commandTag(sql, rowCount), rowCount, rows }
}
