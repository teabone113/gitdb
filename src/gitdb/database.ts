import { GitDbRevisionWriteUnavailableError } from "../errors.js"
import type { GitDbDatabaseIdentity } from "../multi-ref/conflict.js"
import {
  GitDbEngine,
  type GitDbEngineOptions,
  type GitDbRefreshOptions,
  type GitDbRefreshResult,
  type GitDbRevisionState,
  type GitDbTransaction,
  type SnapshotPolicy,
} from "../sql/engine.js"
import type {
  GitDbCompactionResult,
  GitDbInitialization,
  GitDbRevisionFreshness,
} from "../storage/store.js"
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
  /**
   * Revision-aware stores only: `never` (default) opens a revision without a
   * database as empty and writes nothing; `ifMissing` publishes a new empty
   * database on exactly the verified revision first. Opening an initialized
   * database never writes. Not allowed with `freshness: "cached"`.
   */
  readonly initialize?: GitDbInitialization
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
    const tables = options.syncSchema === true ? (options.tables ?? []) : []
    const capabilities = options.store.capabilities
    if (
      tables.length > 0 &&
      capabilities?.pinnedRevisions === true &&
      capabilities.conditionalPublication !== true
    ) {
      // Refused before the open, so an initializing open never publishes
      // anything when the schema it was asked for cannot be written.
      throw new GitDbRevisionWriteUnavailableError(
        "syncSchema writes through this revision-aware database are not available: its store cannot publish exact-base writes (capabilities.conditionalPublication); nothing was staged or published",
      )
    }
    const engine = await GitDbEngine.open(engineOptions(options))
    const db = new GitDb(engine)
    if (engine.getRevision() !== undefined) {
      // Revision-aware: every missing table in one exact-base publication,
      // and no write at all when the installed revision already has them.
      const missing = tables.filter((table) => !engine.hasTable(table.name))
      if (missing.length > 0) {
        await db.transaction(async (transaction) => {
          for (const table of missing) {
            await transaction.execute(createTableSql(table))
          }
        })
      }
      return db
    }
    for (const table of tables) {
      await db.createTable(table)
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

  /**
   * The exact repository, ref and prefix this handle's store serves, resolved
   * now from the store's current configuration without any network operation,
   * or `undefined` when the store cannot state it. Rejects (`ConfigError` for
   * the native Git store) when the repository the store fetches from and
   * publishes to cannot be verified.
   */
  async resolveDatabaseIdentity(): Promise<GitDbDatabaseIdentity | undefined> {
    return await this.#engine.resolveDatabaseIdentity()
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
    ...(options.initialize === undefined ? {} : { initialize: options.initialize }),
    ...(options.snapshotPolicy === undefined ? {} : { snapshotPolicy: options.snapshotPolicy }),
  }
}
