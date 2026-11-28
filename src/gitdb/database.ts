import {
  GitDbEngine,
  type GitDbEngineOptions,
  type GitDbRefreshOptions,
  type GitDbRefreshResult,
  type GitDbRevisionState,
  type GitDbTransaction,
  type SnapshotPolicy,
} from "../sql/engine.js"
import type { GitDbCompactionResult, GitDbRevisionFreshness } from "../storage/store.js"
import type { GitDbDurabilityMode, SqlResult, SqlRow } from "../types.js"
import { createTableSql, type GitDbTableDefinition } from "./schema.js"
import { GitDbTable } from "./table.js"

export type GitDbOpenOptions = {
  readonly durability?: GitDbDurabilityMode
  /**
   * Revision-aware stores only: `validate` (default) or `cached` (no network,
   * fails with `GitDbRevisionCacheMissError` without a confirmed revision).
   */
  readonly freshness?: GitDbRevisionFreshness
  readonly snapshotPolicy?: SnapshotPolicy
  readonly store: GitDbEngineOptions["store"]
  readonly syncSchema?: boolean
  readonly tables?: readonly GitDbTableDefinition[]
}

export async function openGitDb(options: GitDbOpenOptions): Promise<GitDb> {
  return await GitDb.open(options)
}

export class GitDb {
  readonly #engine: GitDbEngine

  constructor(engine: GitDbEngine) {
    this.#engine = engine
  }

  static async open(options: GitDbOpenOptions): Promise<GitDb> {
    const engine = await GitDbEngine.open(engineOptions(options))
    const db = new GitDb(engine)
    if (options.syncSchema === true) {
      for (const table of options.tables ?? []) {
        await db.createTable(table)
      }
    }
    return db
  }

  table<Row extends object>(definition: GitDbTableDefinition<Row>): GitDbTable<Row> {
    return new GitDbTable(this.#engine, definition)
  }

  async createTable(definition: GitDbTableDefinition): Promise<void> {
    await this.#engine.execute(createTableSql(definition))
  }

  async execute(sql: string): Promise<SqlResult> {
    return await this.#engine.execute(sql)
  }

  async query(sql: string): Promise<readonly SqlRow[]> {
    return (await this.#engine.execute(sql)).rows
  }

  async transaction<T>(work: (transaction: GitDbTransaction) => Promise<T>): Promise<T> {
    return await this.#engine.transaction(work)
  }

  async compact(): Promise<GitDbCompactionResult> {
    return await this.#engine.compact()
  }

  /**
   * Revision-aware stores only: installs a verified revision of the database
   * ref on this handle without reopening it and reports the revision actually
   * installed. A failed refresh leaves the previous state in place.
   */
  async refresh(options?: GitDbRefreshOptions): Promise<GitDbRefreshResult> {
    return await this.#engine.refresh(options)
  }

  /** The revision this handle serves; `undefined` on the legacy store path. */
  getRevision(): GitDbRevisionState | undefined {
    return this.#engine.getRevision()
  }

  getEngine(): GitDbEngine {
    return this.#engine
  }
}

function engineOptions(options: GitDbOpenOptions): GitDbEngineOptions {
  return {
    store: options.store,
    ...(options.durability === undefined ? {} : { durability: options.durability }),
    ...(options.freshness === undefined ? {} : { freshness: options.freshness }),
    ...(options.snapshotPolicy === undefined ? {} : { snapshotPolicy: options.snapshotPolicy }),
  }
}
