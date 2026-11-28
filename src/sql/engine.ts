import {
  commitBatchThroughStore,
  type GitDbCompactionResult,
  type GitDbStore,
} from "../storage/store.js"
import {
  type GitDbDurabilityMode,
  type GitDbManifest,
  type PersistedMutation,
  type SqlResult,
  segmentId,
  type VisibleDatabaseSnapshot,
} from "../types.js"
import { compactEngineState } from "./compaction.js"
import {
  type AlaSqlDatabase,
  cloneDatabase,
  createDatabase,
  execOn,
  restoreSnapshot,
  snapshotFromDatabase,
} from "./database.js"
import type { GitDbEngineOptions } from "./engine-options.js"
import { EqualityIndexRuntime, type EqualityIndexStats } from "./equality-index.js"
import { nextManifestMetadata } from "./manifest-metadata.js"
import { commandTag, isMutation, isTransactionControl, normalizeGitDbSql } from "./normalize.js"
import { toRows } from "./rows.js"
import { type SnapshotPolicy, shouldPersistVisibleSnapshot } from "./snapshot-policy.js"
import { EngineTransaction, type GitDbTransaction } from "./transaction.js"

export type { GitDbDurabilityMode } from "../types.js"
export type { GitDbEngineOptions } from "./engine-options.js"
export type { SnapshotPolicy } from "./snapshot-policy.js"
export type { GitDbTransaction } from "./transaction.js"

export class GitDbEngine {
  #db: AlaSqlDatabase
  readonly #durability: GitDbDurabilityMode
  readonly #store: GitDbStore
  readonly #snapshotPolicy: SnapshotPolicy
  #manifest: GitDbManifest
  readonly #indexes = new EqualityIndexRuntime()
  #mutationQueue = Promise.resolve()
  #lastVisibleSnapshotError: unknown = undefined

  private constructor(
    store: GitDbStore,
    manifest: GitDbManifest,
    snapshotPolicy: SnapshotPolicy,
    durability: GitDbDurabilityMode,
  ) {
    this.#store = store
    this.#manifest = manifest
    this.#snapshotPolicy = snapshotPolicy
    this.#durability = durability
    this.#db = createDatabase()
  }

  static async open(options: GitDbEngineOptions): Promise<GitDbEngine> {
    const now = new Date().toISOString()
    const manifest =
      (await options.store.readManifest()) ??
      ({
        version: 1,
        sequence: 0,
        createdAt: now,
        updatedAt: now,
        logSegments: [],
      } satisfies GitDbManifest)
    const engine = new GitDbEngine(
      options.store,
      manifest,
      options.snapshotPolicy ?? { mode: "everyMutation" },
      options.durability ?? "sync",
    )
    const restoredSnapshot = await engine.#restoreVisibleSnapshot()
    if (!restoredSnapshot) {
      await engine.#replay()
    }
    if (manifest.sequence === 0) {
      await options.store.writeManifest(manifest)
    }
    engine.#rebuildIndexes()
    return engine
  }

  async execute(sql: string): Promise<SqlResult> {
    if (isTransactionControl(sql)) {
      return { command: commandTag(sql, 0), rowCount: 0, rows: [] }
    }
    const normalized = normalizeGitDbSql(sql)
    if (isMutation(sql)) {
      return await this.#executeSingleMutation(normalized, sql)
    }
    const indexedRows = this.#indexes.lookup(normalized)
    if (indexedRows !== null) {
      return {
        command: commandTag(sql, indexedRows.length),
        rowCount: indexedRows.length,
        rows: indexedRows,
      }
    }
    const result = execOn(this.#db, normalized, sql)
    const rows = toRows(result)
    const rowCount = rows.length > 0 ? rows.length : typeof result === "number" ? result : 0
    return { command: commandTag(sql, rowCount), rowCount, rows }
  }

  /**
   * Runs `work` against an isolated copy of the committed state. Readers keep
   * seeing the committed state until the store acknowledges the batch; an
   * aborted or failed transaction leaves it untouched.
   */
  async transaction<T>(work: (transaction: GitDbTransaction) => Promise<T>): Promise<T> {
    return await this.#enqueueMutation(async () => {
      const staged = cloneDatabase(this.#db)
      const transaction = new EngineTransaction(staged)
      const value = await work(transaction)
      const mutations = transaction.mutations()
      if (mutations.length === 0) {
        return value
      }
      await this.#commitStaged(staged, mutations)
      return value
    })
  }

  /** Stages a standalone mutation in isolation, exactly like a one-statement transaction. */
  async #executeSingleMutation(normalizedSql: string, originalSql: string): Promise<SqlResult> {
    return await this.#enqueueMutation(async () => {
      const staged = cloneDatabase(this.#db)
      const result = execOn(staged, normalizedSql, originalSql)
      const rows = toRows(result)
      const rowCount = rows.length > 0 ? rows.length : typeof result === "number" ? result : 0
      await this.#commitStaged(staged, [originalSql])
      return { command: commandTag(originalSql, rowCount), rowCount, rows }
    })
  }

  /**
   * Commits staged statements, then exposes the staged state. When the store
   * commits visible snapshots atomically, a due snapshot of the staged state is
   * part of the same batch; otherwise it is written best-effort afterwards.
   */
  async #commitStaged(staged: AlaSqlDatabase, sqlStatements: readonly string[]): Promise<void> {
    const nextSequence = this.#manifest.sequence + sqlStatements.length
    const snapshotDue = shouldPersistVisibleSnapshot(this.#snapshotPolicy, nextSequence)
    const atomicSnapshot =
      snapshotDue && this.#store.capabilities?.atomicVisibleSnapshots === true
        ? snapshotFromDatabase(staged, nextSequence)
        : undefined
    await this.#persistMany(sqlStatements, atomicSnapshot)
    this.#db = staged
    this.#rebuildIndexes(atomicSnapshot)
    if (snapshotDue && atomicSnapshot === undefined) {
      await this.#persistVisibleSnapshotBestEffort()
    }
  }

  getLastVisibleSnapshotError(): unknown | undefined {
    return this.#lastVisibleSnapshotError
  }

  getDurabilityMode(): GitDbDurabilityMode {
    return this.#durability
  }

  getIndexStats(): EqualityIndexStats {
    return this.#indexes.stats()
  }

  async compact(): Promise<GitDbCompactionResult> {
    return await this.#enqueueMutation(async () => {
      const result = await compactEngineState({
        manifest: this.#manifest,
        snapshot: snapshotFromDatabase(this.#db, this.#manifest.sequence),
        store: this.#store,
      })
      this.#manifest = result.manifest
      this.#rebuildIndexes()
      return result
    })
  }

  async #restoreVisibleSnapshot(): Promise<boolean> {
    if (this.#store.readVisibleSnapshot === undefined) {
      return false
    }
    const snapshot = await this.#store.readVisibleSnapshot()
    if (snapshot === null) {
      return false
    }
    if (snapshot.sequence === undefined && this.#manifest.sequence > 0) {
      return false
    }
    if (snapshot.sequence !== undefined && snapshot.sequence !== this.#manifest.sequence) {
      return false
    }
    restoreSnapshot(this.#db, snapshot)
    return true
  }

  async #persistVisibleSnapshot(): Promise<void> {
    if (this.#store.writeVisibleSnapshot === undefined) {
      return
    }
    await this.#store.writeVisibleSnapshot(snapshotFromDatabase(this.#db, this.#manifest.sequence))
  }

  async #persistVisibleSnapshotBestEffort(): Promise<void> {
    try {
      await this.#persistVisibleSnapshot()
      this.#lastVisibleSnapshotError = undefined
    } catch (error: unknown) {
      this.#lastVisibleSnapshotError = error
    }
  }

  async #replay(): Promise<void> {
    const mutations = await this.#store.readMutations(this.#manifest.logSegments)
    for (const mutation of mutations) {
      execOn(this.#db, normalizeGitDbSql(mutation.sql), mutation.sql)
    }
  }

  async #persistMany(
    sqlStatements: readonly string[],
    visibleSnapshot: VisibleDatabaseSnapshot | undefined,
  ): Promise<void> {
    let sequence = this.#manifest.sequence
    const logSegments = [...this.#manifest.logSegments]
    let updatedAt = this.#manifest.updatedAt
    const mutations: PersistedMutation[] = []
    for (const sql of sqlStatements) {
      sequence += 1
      updatedAt = new Date().toISOString()
      const mutation = { at: updatedAt, sequence, sql } satisfies PersistedMutation
      mutations.push(mutation)
      logSegments.push(segmentId(sequence.toString().padStart(20, "0")))
    }
    const nextManifest = {
      ...this.#manifest,
      logSegments,
      metadata: nextManifestMetadata(this.#manifest),
      sequence,
      updatedAt,
      version: 2 as const,
    } satisfies GitDbManifest
    const result = await commitBatchThroughStore(this.#store, {
      compareAndSwap: { expectedSequence: this.#manifest.sequence },
      manifest: nextManifest,
      mutations,
      ...(visibleSnapshot === undefined ? {} : { visibleSnapshot }),
    })
    this.#manifest = result.manifest
  }

  async #enqueueMutation<T>(operation: () => Promise<T>): Promise<T> {
    const queued = this.#mutationQueue.then(operation, operation)
    this.#mutationQueue = queued.then(
      () => undefined,
      () => undefined,
    )
    return await queued
  }

  #rebuildIndexes(snapshot?: VisibleDatabaseSnapshot): void {
    this.#indexes.rebuild(snapshot ?? snapshotFromDatabase(this.#db, this.#manifest.sequence))
  }
}
