import { ConfigError, GitDbRevisionWriteUnavailableError } from "../errors.js"
import { type GitDbDatabaseIdentity, sameDatabaseIdentity } from "../multi-ref/conflict.js"
import {
  commitBatchThroughStore,
  type GitDbCompactionResult,
  type GitDbPinnedRevision,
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
import {
  assertDatabaseAppendOnly,
  type GitDbRefreshOptions,
  type GitDbRefreshResult,
  type GitDbRevisionState,
  type InstalledRevision,
  initializeRevision,
  materializeFull,
  materializeIncremental,
  publishWrites,
  type RevisionAwareStore,
  rebuildWriteBasis,
  refuseQualifiedSql,
  revisionAwareStore,
  type StagedRevision,
  validateFreshness,
  validateInitialization,
} from "./revision-materialization.js"
import { toRows } from "./rows.js"
import { type SnapshotPolicy, shouldPersistVisibleSnapshot } from "./snapshot-policy.js"
import {
  classifyPinnedSql,
  EngineTransaction,
  type GitDbTransaction,
  PinnedTransaction,
} from "./transaction.js"

export type { GitDbDurabilityMode } from "../types.js"
export type { GitDbEngineOptions } from "./engine-options.js"
export type {
  GitDbCheckpointDiagnostics,
  GitDbCheckpointTrust,
  GitDbRefreshOptions,
  GitDbRefreshResult,
  GitDbRevisionMaterialization,
  GitDbRevisionState,
} from "./revision-materialization.js"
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
  /** The pinned revision of a revision-aware store; `null` on the legacy store path. */
  #installed: InstalledRevision | null = null
  /**
   * A faithful write basis rebuilt for the installed revision when its
   * visible state is not one (see `#writeBasis`). Never visible to ordinary
   * queries: it only stages writes and incremental refreshes of that
   * revision, and is released whenever another state is installed.
   */
  #hiddenBasis: { readonly revision: string | null; readonly db: AlaSqlDatabase } | null = null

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
    const revisions = revisionAwareStore(options.store)
    if (revisions !== null) {
      return await GitDbEngine.#openPinned(options, revisions)
    }
    if (options.freshness !== undefined || options.initialize !== undefined) {
      throw new ConfigError(
        `open ${options.freshness === undefined ? "initialize" : "freshness"} applies only to stores with revision-aware reads (capabilities.pinnedRevisions)`,
      )
    }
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

  /**
   * Revision-aware open: pins one verified immutable revision, builds its
   * state and indexes off to the side, records it as confirmed, and only then
   * creates the engine around it. Nothing is written to the store, unless
   * `initialize: "ifMissing"` finds no database at the verified revision:
   * then a validated empty database is published on exactly that revision
   * (see `initializeRevision`) and the handle serves the acknowledged
   * publication. Nothing is installed or confirmed for a conflicting,
   * rejected or uncertain publication, and nothing is retried.
   */
  static async #openPinned(
    options: GitDbEngineOptions,
    store: RevisionAwareStore,
  ): Promise<GitDbEngine> {
    const freshness = validateFreshness(options.freshness ?? "validate")
    const initialize = validateInitialization(options.initialize ?? "never")
    if (initialize === "ifMissing" && freshness === "cached") {
      throw new ConfigError(
        'initialize "ifMissing" requires freshness "validate": a cache-only open never initializes a database',
      )
    }
    const pinned = await store.pinRevision({ freshness })
    let staged: StagedRevision | undefined
    let published: GitDbPinnedRevision | undefined
    try {
      if (pinned.manifest === null && initialize === "ifMissing") {
        ;({ published, staged } = await initializeRevision(pinned))
      } else {
        staged = await materializeFull(pinned)
        await pinned.confirm()
      }
    } catch (error: unknown) {
      if (staged !== undefined) {
        disposeDatabase(staged.db)
      }
      await pinned.release().catch(() => undefined)
      throw error
    }
    await pinned.release().catch(() => undefined)
    const installed = published ?? pinned
    if (published !== undefined) {
      // The remote acknowledged the initialization, so the handle serves it.
      // Recording it as the cache's confirmed revision is bookkeeping that
      // cannot undo that; a later validating open records it if this fails.
      const acknowledged = published
      await acknowledged
        .confirm()
        .catch(async () => await acknowledged.release().catch(() => undefined))
    }
    const engine = new GitDbEngine(
      store,
      staged.manifest,
      options.snapshotPolicy ?? { mode: "everyMutation" },
      options.durability ?? "sync",
    )
    engine.#install(
      installed,
      staged,
      published === undefined ? undefined : { base: pinned.revision },
    )
    return engine
  }

  /**
   * The revision this database serves, or `undefined` on the legacy store
   * path. It changes only when `refresh()` installs another revision or a
   * write on this handle is confirmed by the remote.
   */
  getRevision(): GitDbRevisionState | undefined {
    return this.#installed?.state
  }

  /**
   * The exact database the store serves (`GitDbStore.resolveDatabaseIdentity`),
   * resolved now; `undefined` when the store cannot state one.
   */
  async resolveDatabaseIdentity(): Promise<GitDbDatabaseIdentity | undefined> {
    if (this.#store.resolveDatabaseIdentity === undefined) return undefined
    const identity = await this.#store.resolveDatabaseIdentity()
    return { prefix: identity.prefix, ref: identity.ref, repository: identity.repository }
  }

  /**
   * Revision-aware stores only: pins a verified revision of the database ref
   * (see `GitDbRefreshOptions`) and installs it on this handle. The new state
   * and indexes are built off to the side, by incremental journal replay when
   * the revision is a proven append-only continuation of the installed one
   * and by full materialization otherwise; queries keep the previous state
   * until the new one is complete and confirmed, and any failure leaves the
   * previous revision, rows and indexes installed. Serialized with writes and
   * other refreshes on this handle.
   */
  async refresh(
    options: GitDbRefreshOptions = {},
    expectedIdentity?: GitDbDatabaseIdentity,
  ): Promise<GitDbRefreshResult> {
    const store = this.#revisionStore()
    const freshness = validateFreshness(options.freshness ?? "validate")
    const target = options.target
    return await this.#enqueueMutation(async () => {
      if (expectedIdentity !== undefined) await this.#assertRefreshIdentity(expectedIdentity)
      const installed = this.#installed as InstalledRevision
      const pinned = await store.pinRevision({
        freshness,
        installed: installed.revision,
        ...(target === undefined ? {} : { target }),
      })
      const result = (state: GitDbRevisionState): GitDbRefreshResult => ({
        ...state,
        newerThanRequested: target !== undefined && state.revision !== target,
        previousRevision: installed.revision,
        requestedRevision: target ?? null,
      })
      let staged: StagedRevision | undefined
      try {
        if (expectedIdentity !== undefined) await this.#assertRefreshIdentity(expectedIdentity)
        if (pinned.revision === installed.revision) {
          await pinned.release()
          return result({
            materialization: { kind: "unchanged", replayedMutations: 0 },
            revision: installed.revision,
            sequence: this.#manifest.sequence,
          })
        }
        assertDatabaseAppendOnly(installed, this.#manifest, pinned)
        const hidden = installed.faithful ? null : this.#hiddenBasisOf(installed)
        const incremental = await materializeIncremental(
          installed,
          this.#manifest,
          hidden === null
            ? { db: this.#db, faithful: installed.faithful, writeBasis: false }
            : { db: hidden, faithful: true, writeBasis: true },
          pinned,
        )
        staged =
          typeof incremental === "string" ? await materializeFull(pinned, incremental) : incremental
        await pinned.confirm()
      } catch (error: unknown) {
        if (staged !== undefined) {
          disposeDatabase(staged.db)
        }
        await pinned.release().catch(() => undefined)
        throw error
      }
      return result(this.#install(pinned, staged))
    })
  }

  /** Binds a conflict refresh to the repository that supplied the observation. */
  async #assertRefreshIdentity(expected: GitDbDatabaseIdentity): Promise<void> {
    const current = await this.resolveDatabaseIdentity()
    if (current === undefined || !sameDatabaseIdentity(expected, current)) {
      throw new ConfigError(
        `database ${expected.ref} (prefix ${expected.prefix}) no longer matches the conflict participant; the refresh installed nothing`,
      )
    }
  }

  #revisionStore(): RevisionAwareStore {
    const store = this.#installed === null ? null : revisionAwareStore(this.#store)
    if (store === null) {
      throw new ConfigError(
        "refresh requires a store with revision-aware reads (capabilities.pinnedRevisions)",
      )
    }
    return store
  }

  /**
   * Makes a staged revision visible in one synchronous step; it cannot fail.
   * Revision, rows, indexes and manifest change together.
   */
  #install(
    pinned: GitDbPinnedRevision,
    staged: StagedRevision,
    initialization?: { readonly base: string | null },
  ): GitDbRevisionState {
    const state: GitDbRevisionState = {
      materialization: staged.materialization,
      revision: pinned.revision,
      sequence: staged.manifest.sequence,
      ...(initialization === undefined ? {} : { initialization }),
    }
    const previous = this.#db
    this.#db = staged.db
    this.#manifest = staged.manifest
    this.#indexes.install(staged.indexes)
    this.#installed = {
      faithful: staged.faithful,
      manifestPresent: pinned.manifest !== null,
      pinned,
      revision: pinned.revision,
      segmentIdentities: new Map(
        staged.manifest.logSegments.map((segment) => [segment, pinned.segmentIdentity(segment)]),
      ),
      state,
    }
    if (previous !== staged.db) {
      disposeDatabase(previous)
    }
    // A hidden basis belongs to the revision it was rebuilt for.
    if (this.#hiddenBasis !== null && this.#hiddenBasis.db !== staged.db) {
      disposeDatabase(this.#hiddenBasis.db)
    }
    this.#hiddenBasis = null
    return state
  }

  /** The hidden faithful basis of exactly this installed revision, if one was rebuilt. */
  #hiddenBasisOf(installed: InstalledRevision): AlaSqlDatabase | null {
    const hidden = this.#hiddenBasis
    return hidden !== null && hidden.revision === installed.revision ? hidden.db : null
  }

  #writeUnavailable(): GitDbRevisionWriteUnavailableError {
    return new GitDbRevisionWriteUnavailableError(
      `writes through this revision-aware database are not available: its store cannot publish a candidate conditioned on the installed revision ${this.#installed?.revision ?? "(absent)"} (capabilities.conditionalPublication); nothing was staged or published`,
    )
  }

  /** Whether the installed state holds a table of that name. */
  hasTable(name: string): boolean {
    return Object.hasOwn(this.#db.tables, name)
  }

  /** Whether writes are staged and published conditionally on the installed revision. */
  get publishesExactBase(): boolean {
    return this.#installed?.pinned.stage !== undefined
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
    if (this.#installed !== null) {
      return await this.#executePinned(sql)
    }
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
   * Revision-aware stores: the SQL is classified before anything executes
   * (see `classifyPinnedSql`), so a write hidden after a read or behind a
   * comment is never executed as a read. A read runs on the installed state
   * at once, without waiting for refreshes or publications in progress. A
   * write runs as a single-statement transaction (see `transaction`).
   */
  async #executePinned(sql: string): Promise<SqlResult> {
    const statement = classifyPinnedSql(sql)
    if (statement.kind === "control") {
      return { command: commandTag(sql, 0), rowCount: 0, rows: [] }
    }
    if (statement.kind === "read") {
      const normalized = statement.normalized
      const rows = this.#indexes.lookup(normalized) ?? toRows(execOn(this.#db, normalized, sql))
      return { command: commandTag(sql, rows.length), rowCount: rows.length, rows }
    }
    if (!this.publishesExactBase) {
      throw this.#writeUnavailable()
    }
    return await this.#pinnedTransaction(async (transaction) => await transaction.execute(sql))
  }

  async transaction<T>(work: (transaction: GitDbTransaction) => Promise<T>): Promise<T> {
    if (this.#installed !== null) {
      return await this.#pinnedTransaction(work)
    }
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

  /**
   * Revision-aware stores (#10): one transaction, serialized with refresh and
   * other writes on this handle. Its reads see its own staged writes;
   * ordinary queries keep the installed state throughout. Writes run on a
   * staged copy of the installed state (made at the first write) and are
   * recorded as its journal; when the callback returns with writes, they are
   * published as one candidate whose parent and lease are exactly the
   * installed revision (see `publishWrites`), and the staged rows, indexes,
   * manifest and revision are installed together only after the remote
   * acknowledged the ref update.
   *
   * A callback error, a failed or refused write (even one the callback
   * caught), a conflict, a rejection and an unknown outcome all leave the
   * installed state untouched and discard the staged copy. Nothing is ever
   * retried: neither the callback nor the staged mutations run again. After
   * a `GitDbRevisionConflictError`, the caller may `refresh()` (for example
   * to its `observed.revision`), re-read, and decide whether to call
   * `transaction` again.
   */
  async #pinnedTransaction<T>(work: (transaction: GitDbTransaction) => Promise<T>): Promise<T> {
    return await this.#enqueueMutation(async () => {
      const transaction = new PinnedTransaction({
        committed: () => this.#db,
        refuseWrite: this.publishesExactBase ? null : () => this.#writeUnavailable(),
        stage: async () =>
          stageDatabase(await this.#writeBasis(), refuseQualifiedSql("staging the write basis")),
      })
      let staged: AlaSqlDatabase | null = null
      try {
        const value = await work(transaction)
        const finished = transaction.finish()
        staged = finished.staged
        if (staged === null || finished.writes.length === 0) {
          return value
        }
        await this.#publishPinned(this.#installed as InstalledRevision, staged, finished.writes)
        return value
      } finally {
        staged ??= transaction.abandon()
        if (staged !== null && this.#db !== staged) {
          disposeDatabase(staged)
        }
      }
    })
  }

  /**
   * A faithful write basis of the installed revision (see
   * `StagedRevision.faithful`), which writes are staged on (as a copy). A
   * state restored from a visible snapshot holds only column names and rows,
   * so writes staged on it would skip the journal's keys, constraints,
   * defaults and identities and publish a journal that a cold replay rejects
   * or reads differently. The first write on such a revision rebuilds the
   * state from the revision's journal (see `rebuildWriteBasis`) and keeps it
   * hidden, keyed to that revision: ordinary queries keep the visible rows,
   * schema, indexes and revision, whether the write then fails, is
   * rejected, is held at the remote or succeeds, until a publication or
   * refresh installs another state together with its revision (which
   * releases the hidden basis). Later attempts on the same revision reuse it,
   * so only the first pays for the replay. Fails closed with
   * `GitDbRevisionWriteUnavailableError` when no faithful basis can be built.
   * Runs inside the write queue, so no refresh or other write interleaves.
   */
  async #writeBasis(): Promise<AlaSqlDatabase> {
    const installed = this.#installed as InstalledRevision
    if (installed.faithful) {
      return this.#db
    }
    const hidden = this.#hiddenBasisOf(installed)
    if (hidden !== null) {
      return hidden
    }
    const db = await rebuildWriteBasis(installed, this.#manifest, this.#db)
    if (this.#hiddenBasis !== null) {
      disposeDatabase(this.#hiddenBasis.db)
    }
    this.#hiddenBasis = { db, revision: installed.revision }
    return db
  }

  /**
   * Whether exact-base publications carry the visible snapshot the snapshot
   * policy makes due (#11): only stores that publish it in the same candidate
   * revision (`capabilities.atomicVisibleSnapshots`), so a snapshot never
   * needs a second ref update. Other revision-aware stores publish the
   * journal alone, which reopens by replay.
   */
  get #publishesVisibleSnapshots(): boolean {
    const capabilities = this.#store.capabilities
    return capabilities?.visibleSnapshots === true && capabilities.atomicVisibleSnapshots === true
  }

  /**
   * Publishes staged writes on exactly the installed revision and installs
   * them once acknowledged. The cadence is the legacy one: a snapshot is due
   * when the policy selects the batch's final manifest sequence.
   */
  async #publishPinned(
    installed: InstalledRevision,
    state: AlaSqlDatabase,
    writes: readonly string[],
  ): Promise<void> {
    const { manifest, mutations } = nextBatch(this.#manifest, writes)
    const { published, staged } = await publishWrites({
      installed,
      installedManifest: this.#manifest,
      manifest,
      mutations,
      snapshotDue:
        this.#publishesVisibleSnapshots &&
        shouldPersistVisibleSnapshot(this.#snapshotPolicy, manifest.sequence),
      state,
    })
    // The remote acknowledged the ref update, so the handle serves it.
    // Recording it as the cache's confirmed revision is bookkeeping that
    // cannot undo that; a later validating open or refresh records it.
    await published.confirm().catch(async () => await published.release().catch(() => undefined))
    this.#install(published, staged)
  }

  async #executeSingleMutation(normalizedSql: string, originalSql: string): Promise<SqlResult> {
    if (this.#installed !== null) {
      throw this.#writeUnavailable()
    }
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
    if (this.#installed !== null) {
      throw new GitDbRevisionWriteUnavailableError(
        "compaction of a revision-aware database is not available: it is not an exact-base write yet; nothing was staged or published",
      )
    }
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
    const { manifest: nextManifest, mutations } = nextBatch(this.#manifest, sqlStatements)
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

/** The journal mutations and manifest that append `sqlStatements` to `manifest`. */
function nextBatch(
  manifest: GitDbManifest,
  sqlStatements: readonly string[],
): { readonly manifest: GitDbManifest; readonly mutations: readonly PersistedMutation[] } {
  let sequence = manifest.sequence
  const logSegments = [...manifest.logSegments]
  let updatedAt = manifest.updatedAt
  const mutations: PersistedMutation[] = []
  for (const sql of sqlStatements) {
    sequence += 1
    updatedAt = new Date().toISOString()
    mutations.push({ at: updatedAt, sequence, sql } satisfies PersistedMutation)
    logSegments.push(segmentId(sequence.toString().padStart(20, "0")))
  }
  return {
    manifest: {
      ...manifest,
      logSegments,
      metadata: nextManifestMetadata(manifest),
      sequence,
      updatedAt,
      version: 2 as const,
    } satisfies GitDbManifest,
    mutations,
  }
}
