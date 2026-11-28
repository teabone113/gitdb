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
  createDatabase,
  databaseFromSnapshot,
  disposeDatabase,
  execOn,
  restoreSnapshot,
  snapshotFromDatabase,
  stageDatabase,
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
    await engine.#hydrate()
    if (manifest.sequence === 0) {
      await options.store.writeManifest(manifest)
    }
    engine.#rebuildIndexes()
    return engine
  }

  /** Checks a pinned revision using the normal hydration path without writing to its store. */
  static async validateCommittedState(store: GitDbStore, manifest: GitDbManifest): Promise<void> {
    const engine = new GitDbEngine(store, manifest, { mode: "everyMutation" }, "sync")
    try {
      await engine.#hydrate()
      engine.#rebuildIndexes()
    } finally {
      disposeDatabase(engine.#db)
    }
  }

  async #hydrate(): Promise<void> {
    if (!(await this.#restoreVisibleSnapshot())) {
      await this.#replay()
    }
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

  async transaction<T>(work: (transaction: GitDbTransaction) => Promise<T>): Promise<T> {
    if (this.#stagesInIsolation) {
      return await this.#stagedTransaction(work)
    }
    return await this.#enqueueMutation(async () => {
      const baseSnapshot = snapshotFromDatabase(this.#db, this.#manifest.sequence)
      const transactionDb = databaseFromSnapshot(baseSnapshot)
      const transaction = new EngineTransaction(transactionDb)
      const value = await work(transaction)
      const mutations = transaction.mutations()
      if (mutations.length === 0) {
        return value
      }
      await this.#persistMany(mutations)
      this.#db = transactionDb
      this.#rebuildIndexes()
      if (shouldPersistVisibleSnapshot(this.#snapshotPolicy, this.#manifest.sequence)) {
        await this.#persistVisibleSnapshotBestEffort()
      }
      return value
    })
  }

  async #executeSingleMutation(normalizedSql: string, originalSql: string): Promise<SqlResult> {
    if (this.#stagesInIsolation) {
      return await this.#executeStagedMutation(normalizedSql, originalSql)
    }
    return await this.#enqueueMutation(async () => {
      const committedManifest = this.#manifest
      try {
        const result = execOn(this.#db, normalizedSql, originalSql)
        const rows = toRows(result)
        const rowCount = rows.length > 0 ? rows.length : typeof result === "number" ? result : 0
        await this.#persistMany([originalSql])
        this.#rebuildIndexes()
        if (shouldPersistVisibleSnapshot(this.#snapshotPolicy, this.#manifest.sequence)) {
          await this.#persistVisibleSnapshotBestEffort()
        }
        return { command: commandTag(originalSql, rowCount), rowCount, rows }
      } catch (error: unknown) {
        await this.#restoreCommittedState(committedManifest)
        throw error
      }
    })
  }

  /**
   * Stores that commit a due visible snapshot atomically with its batch
   * (`capabilities.atomicVisibleSnapshots`) stage every write on a
   * schema-faithful copy of the committed database instead. Readers keep the
   * committed state until the store acknowledges the batch, and an aborted or
   * failed write is discarded without replaying the journal.
   */
  get #stagesInIsolation(): boolean {
    return this.#store.capabilities?.atomicVisibleSnapshots === true
  }

  async #stagedTransaction<T>(work: (transaction: GitDbTransaction) => Promise<T>): Promise<T> {
    return await this.#enqueueMutation(async () => {
      const staged = stageDatabase(this.#db)
      try {
        const transaction = new EngineTransaction(staged)
        const value = await work(transaction)
        const mutations = transaction.mutations()
        if (mutations.length > 0) {
          await this.#commitStaged(staged, mutations)
        }
        return value
      } finally {
        this.#discardUnlessCommitted(staged)
      }
    })
  }

  async #executeStagedMutation(normalizedSql: string, originalSql: string): Promise<SqlResult> {
    return await this.#enqueueMutation(async () => {
      const staged = stageDatabase(this.#db)
      try {
        const result = execOn(staged, normalizedSql, originalSql)
        const rows = toRows(result)
        const rowCount = rows.length > 0 ? rows.length : typeof result === "number" ? result : 0
        await this.#commitStaged(staged, [originalSql])
        return { command: commandTag(originalSql, rowCount), rowCount, rows }
      } finally {
        this.#discardUnlessCommitted(staged)
      }
    })
  }

  /**
   * Commits staged statements together with any due visible snapshot of the
   * staged state, then exposes the staged state and releases the previous one.
   */
  async #commitStaged(staged: AlaSqlDatabase, sqlStatements: readonly string[]): Promise<void> {
    const nextSequence = this.#manifest.sequence + sqlStatements.length
    const snapshot = shouldPersistVisibleSnapshot(this.#snapshotPolicy, nextSequence)
      ? snapshotFromDatabase(staged, nextSequence)
      : undefined
    await this.#persistMany(sqlStatements, snapshot)
    const previous = this.#db
    this.#db = staged
    disposeDatabase(previous)
    this.#rebuildIndexes(snapshot)
  }

  #discardUnlessCommitted(staged: AlaSqlDatabase): void {
    if (this.#db !== staged) {
      disposeDatabase(staged)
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
    visibleSnapshot?: VisibleDatabaseSnapshot,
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

  async #restoreCommittedState(manifest: GitDbManifest): Promise<void> {
    this.#manifest = manifest
    this.#db = createDatabase()
    const restoredSnapshot = await this.#restoreVisibleSnapshot()
    if (!restoredSnapshot) {
      await this.#replay()
    }
    this.#rebuildIndexes()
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
