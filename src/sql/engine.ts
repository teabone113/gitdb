import {
  ConfigError,
  GitDbDatabaseExistsError,
  GitDbDatabaseNotFoundError,
  GitDbHandleInvalidatedError,
  GitDbParticipantBusyError,
  GitDbRevisionHistoryError,
  GitDbRevisionWriteUnavailableError,
  GitDbStorageError,
} from "../errors.js"
import { type GitDbDatabaseIdentity, sameDatabaseIdentity } from "../multi-ref/conflict.js"
import { groupParticipantOf } from "../storage/group-participant.js"
import {
  commitBatchThroughStore,
  type GitDbCompactionResult,
  type GitDbPinnedRevision,
  type GitDbStagedRevision,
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
  type PreparedWrites,
  prepareWrites,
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

let groupAccess: GitDbEngineGroupAccess | undefined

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
  /**
   * Set while a cross-database transaction (#30) holds this handle: from its
   * claim until it released every participant. Writes, transactions and
   * refreshes are refused (`GitDbParticipantBusyError`) instead of queued,
   * so a callback that uses the handle directly cannot wait for itself.
   */
  #groupHold: object | null = null
  /**
   * Set when a cross-database transaction could not install its acknowledged
   * result on every participant and invalidated them as a group (#30). The
   * error is the one shared by the whole group; `acknowledged` is this
   * participant's candidate, which the group publication acknowledged.
   * Cleared only by a validating `refresh()` that installs that candidate or
   * a verified descendant of it (see `refresh`).
   */
  #invalidated: {
    readonly error: GitDbHandleInvalidatedError
    readonly acknowledged: string | null
  } | null = null
  /**
   * Set once this handle's own lifecycle operation (#39) was acknowledged:
   * the database it served was deleted or moved away from its ref. Every
   * query, write, transaction, refresh and group claim is refused with this
   * error from then on; `getRevision()` keeps reporting the last installed
   * revision. A retired handle never writes or synchronizes again.
   */
  #retired: GitDbDatabaseNotFoundError | null = null

  static {
    groupAccess = {
      claim: async (engines) => await GitDbEngine.#claimGroup(engines),
      store: (engine) => engine.#store,
    }
  }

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
    const existence = options.existence
    if (existence !== undefined && existence !== "require" && existence !== "create") {
      throw new ConfigError(
        `existence must be "require" or "create", got ${JSON.stringify(existence)}`,
      )
    }
    if (existence !== undefined && options.initialize !== undefined) {
      throw new ConfigError(
        "a lifecycle-aware open (existence) decides creation itself; initialize is not allowed with it",
      )
    }
    const initialize =
      existence === "create" ? "ifMissing" : validateInitialization(options.initialize ?? "never")
    if (initialize === "ifMissing" && freshness === "cached") {
      throw new ConfigError(
        'initialize "ifMissing" requires freshness "validate": a cache-only open never initializes a database',
      )
    }
    const ref = groupParticipantOf(options.store)?.ref ?? "the database ref"
    let pinned: GitDbPinnedRevision
    try {
      pinned = await store.pinRevision({
        freshness,
        ...(existence === "create" ? { recreateIfDeleted: true } : {}),
      })
    } catch (error: unknown) {
      if (
        existence === "require" &&
        error instanceof GitDbRevisionHistoryError &&
        error.kind === "deleted"
      ) {
        throw new GitDbDatabaseNotFoundError(
          `database ${ref} was deleted from the remote after this cache verified revision ${error.base}; nothing was created, installed or written`,
          ref,
          "deleted",
          null,
          { cause: error },
        )
      }
      throw error
    }
    if (existence === "require" && pinned.manifest === null) {
      await pinned.release().catch(() => undefined)
      throw new GitDbDatabaseNotFoundError(
        pinned.revision === null
          ? `database ${ref} does not exist on the remote; nothing was created or written (create it explicitly with GitDb.create)`
          : `${ref} exists at ${pinned.revision} but holds no database; nothing was created or written (create it explicitly with GitDb.create)`,
        ref,
        pinned.revision === null ? "absent" : "uninitialized",
      )
    }
    if (existence === "create" && pinned.manifest !== null) {
      await pinned.release().catch(() => undefined)
      throw new GitDbDatabaseExistsError(
        `database ${ref} already exists at ${pinned.revision ?? "(absent)"}; nothing was written (open it instead)`,
        ref,
        pinned.revision,
      )
    }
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
   *
   * A handle invalidated by a cross-database transaction (#30) is restored
   * only by a refresh that proves it reached the acknowledged result: it must
   * use `freshness: "validate"` (the cache may still hold the revision from
   * before the transaction), it pins with the participant's acknowledged
   * candidate as its `target` (so the revision is that candidate or a
   * verified descendant of it; a different `target` is refused), and a
   * refresh that would keep the installed base fails. Until then, and after
   * any such failure, the handle keeps its installed state and invalidation.
   */
  async refresh(
    options: GitDbRefreshOptions = {},
    expectedIdentity?: GitDbDatabaseIdentity,
  ): Promise<GitDbRefreshResult> {
    const store = this.#revisionStore()
    const freshness = validateFreshness(options.freshness ?? "validate")
    const target = options.target
    if (this.#retired !== null) throw this.#retired
    this.#assertNotHeld("refresh")
    return await this.#enqueueMutation(async () => {
      if (this.#retired !== null) throw this.#retired
      const invalidated = this.#invalidated
      if (invalidated !== null) {
        if (freshness !== "validate") {
          throw this.#stillInvalidated(
            invalidated.error,
            `a refresh of an invalidated handle must use freshness "validate"; freshness "${freshness}" may serve the cached revision from before the transaction`,
          )
        }
        if (
          target !== undefined &&
          invalidated.acknowledged !== null &&
          target !== invalidated.acknowledged
        ) {
          throw this.#stillInvalidated(
            invalidated.error,
            `a refresh of an invalidated handle pins its acknowledged revision ${invalidated.acknowledged} or a descendant, so the target ${target} is refused`,
          )
        }
      }
      const pinTarget = target ?? invalidated?.acknowledged ?? undefined
      if (expectedIdentity !== undefined) await this.#assertRefreshIdentity(expectedIdentity)
      const installed = this.#installed as InstalledRevision
      const pinned = await store.pinRevision({
        freshness,
        installed: installed.revision,
        ...(pinTarget === undefined ? {} : { target: pinTarget }),
      })
      const result = (state: GitDbRevisionState): GitDbRefreshResult => ({
        ...state,
        newerThanRequested: target !== undefined && state.revision !== target,
        previousRevision: installed.revision,
        requestedRevision: target ?? null,
      })
      let staged: StagedRevision | undefined
      let payload: InstallPayload
      try {
        if (expectedIdentity !== undefined) await this.#assertRefreshIdentity(expectedIdentity)
        if (pinned.revision === installed.revision) {
          await pinned.release()
          if (invalidated !== null) {
            throw this.#stillInvalidated(
              invalidated.error,
              `the validated revision is still the installed base ${installed.revision ?? "(absent)"}, not the acknowledged result`,
            )
          }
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
        // Everything read from the pin is read before it is confirmed.
        payload = this.#installPayload(pinned, staged)
        await pinned.confirm()
      } catch (error: unknown) {
        if (staged !== undefined) {
          disposeDatabase(staged.db)
        }
        await pinned.release().catch(() => undefined)
        throw error
      }
      const installedState = this.#commitInstall(payload)
      this.#invalidated = null
      return result(installedState)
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

  /** Refuses any use of a handle a cross-database transaction invalidated (#30). */
  #assertUsable(): void {
    if (this.#retired !== null) {
      throw this.#retired
    }
    if (this.#invalidated !== null) {
      throw this.#invalidated.error
    }
  }

  /** A refresh that did not restore an invalidated handle; it stays invalidated and unchanged. */
  #stillInvalidated(
    cause: GitDbHandleInvalidatedError,
    reason: string,
  ): GitDbHandleInvalidatedError {
    return new GitDbHandleInvalidatedError(
      `this handle (revision ${this.#installed?.revision ?? "(absent)"}) is still invalidated by a cross-database transaction: ${reason}; nothing was installed`,
      { cause },
    )
  }

  /** Refuses a write or refresh while a cross-database transaction holds this handle (#30). */
  #assertNotHeld(operation: string): void {
    if (this.#groupHold !== null) {
      throw new GitDbParticipantBusyError(
        `this database (revision ${this.#installed?.revision ?? "(absent)"}) is held by a cross-database transaction; its ${operation} was refused rather than queued behind it (inside the transaction, use the participant transaction instead); nothing was executed`,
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

  /** Makes a staged revision visible in one synchronous step (see `#installPayload`). */
  #install(
    pinned: GitDbPinnedRevision,
    staged: StagedRevision,
    initialization?: { readonly base: string | null },
  ): GitDbRevisionState {
    return this.#commitInstall(this.#installPayload(pinned, staged, initialization))
  }

  /**
   * Everything an install reads from its pinned revision (revision, manifest
   * presence, every segment identity), gathered without changing the handle.
   * Any store callback or getter that throws throws here, so the swap in
   * `#commitInstall` makes no store call and cannot fail.
   */
  #installPayload(
    pinned: GitDbPinnedRevision,
    staged: StagedRevision,
    initialization?: { readonly base: string | null },
  ): InstallPayload {
    const revision = pinned.revision
    const state: GitDbRevisionState = {
      materialization: staged.materialization,
      revision,
      sequence: staged.manifest.sequence,
      ...(initialization === undefined ? {} : { initialization }),
    }
    const installed: InstalledRevision = {
      faithful: staged.faithful,
      manifestPresent: pinned.manifest !== null,
      pinned,
      revision,
      segmentIdentities: new Map(
        staged.manifest.logSegments.map((segment) => [segment, pinned.segmentIdentity(segment)]),
      ),
      state,
    }
    return { installed, staged }
  }

  /**
   * Revision, rows, indexes and manifest change together in one synchronous
   * step without any store call; it cannot fail.
   */
  #commitInstall(payload: InstallPayload): GitDbRevisionState {
    const { installed, staged } = payload
    const previous = this.#db
    this.#db = staged.db
    this.#manifest = staged.manifest
    this.#indexes.install(staged.indexes)
    this.#installed = installed
    if (previous !== staged.db) {
      disposeDatabase(previous)
    }
    // A hidden basis belongs to the revision it was rebuilt for.
    if (this.#hiddenBasis !== null && this.#hiddenBasis.db !== staged.db) {
      disposeDatabase(this.#hiddenBasis.db)
    }
    this.#hiddenBasis = null
    return installed.state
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
    this.#assertUsable()
    const statement = classifyPinnedSql(sql)
    if (statement.kind === "control") {
      return { command: commandTag(sql, 0), rowCount: 0, rows: [] }
    }
    if (statement.kind === "read") {
      const normalized = statement.normalized
      const rows = this.#indexes.lookup(normalized) ?? toRows(execOn(this.#db, normalized, sql))
      return { command: commandTag(sql, rows.length), rowCount: rows.length, rows }
    }
    this.#assertNotHeld("write")
    if (!this.publishesExactBase) {
      throw this.#writeUnavailable()
    }
    return await this.#pinnedTransaction(async (transaction) => await transaction.execute(sql))
  }

  async transaction<T>(work: (transaction: GitDbTransaction) => Promise<T>): Promise<T> {
    if (this.#installed !== null) {
      this.#assertUsable()
      this.#assertNotHeld("transaction")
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
   * Cross-database transactions (#30), step 1: claims every engine for one
   * group. The claim is taken synchronously for all of them at once (none
   * may be held by another group, so overlapping groups never wait for each
   * other and cannot deadlock), then waits until each engine's write queue
   * has finished the work queued before the claim. From the claim on, new
   * writes, transactions and refreshes on these handles are refused with
   * `GitDbParticipantBusyError`; ordinary reads keep the installed state.
   * `release()` must be called exactly once, whatever happens.
   */
  static async #claimGroup(engines: readonly GitDbEngine[]): Promise<GitDbEngineGroupClaim> {
    if (new Set(engines).size !== engines.length) {
      throw new ConfigError("a cross-database transaction claims each database once")
    }
    for (const engine of engines) {
      engine.#assertUsable()
      if (engine.#installed === null || !engine.publishesExactBase) {
        throw new GitDbRevisionWriteUnavailableError(
          "a cross-database transaction participant must be a revision-aware database with exact-base publication; nothing was claimed",
        )
      }
      engine.#assertNotHeld("cross-database transaction")
    }
    const hold = {}
    for (const engine of engines) {
      engine.#groupHold = hold
    }
    let openQueues: () => void = () => undefined
    const queuesReleased = new Promise<void>((resolve) => {
      openQueues = resolve
    })
    const reached = engines.map(
      (engine) =>
        new Promise<void>((resolve) => {
          void engine.#enqueueMutation(async () => {
            resolve()
            await queuesReleased
          })
        }),
    )
    await Promise.all(reached)
    const participants = engines.map((engine) => engine.#participant())
    let released = false
    return {
      invalidate: (error) => {
        engines.forEach((engine, index) => {
          engine.#invalidated = {
            acknowledged: (participants[index] as GitDbEngineParticipant).candidateRevision(),
            error,
          }
        })
      },
      participants,
      promote: async (published, retirements = []) => {
        if (published.length !== participants.length) {
          throw new GitDbStorageError(
            `the group publication acknowledged ${published.length} revisions for ${participants.length} participants`,
          )
        }
        // A lifecycle participant (#39) is retired instead of installed: its
        // ref was deleted or moved away, so it acknowledges no revision.
        const retiring = participants.map((_, index) => retirements[index] ?? null)
        participants.forEach((_, index) => {
          if ((retiring[index] === null) !== (published[index] !== null)) {
            throw new GitDbStorageError(
              `the group publication acknowledged ${published[index] === null ? "no revision" : "a revision"} for participant ${index}, which ${retiring[index] === null ? "is" : "is not"} installed`,
            )
          }
        })
        const installed = participants.flatMap((participant, index) => {
          const revision = published[index]
          return revision === null || revision === undefined ? [] : [{ participant, revision }]
        })
        // Every participant is checked, and everything its install reads from
        // its acknowledgement (revision, manifest, segment identities) is
        // gathered, before any confirmation or install: a throwing check or
        // store callback leaves every handle on its installed base.
        for (const { participant, revision } of installed) participant.verify(revision)
        const payloads = installed.map(({ participant, revision }) =>
          participant.installPayload(revision),
        )
        await Promise.all(
          installed.map(
            async ({ revision }) =>
              await revision
                .confirm()
                .catch(async () => await revision.release().catch(() => undefined)),
          ),
        )
        for (const { participant, revision } of installed) participant.verify(revision)
        // One synchronous step without store calls: no query observes some
        // participants promoted (or retired) and others not.
        installed.forEach(({ participant }, index) => {
          participant.install(payloads[index] as InstallPayload)
        })
        engines.forEach((engine, index) => {
          const retired = retiring[index]
          if (retired !== null && retired !== undefined) engine.#retired = retired
        })
      },
      release: async () => {
        if (released) return
        released = true
        try {
          await Promise.all(participants.map(async (participant) => await participant.dispose()))
        } finally {
          for (const engine of engines) {
            if (engine.#groupHold === hold) engine.#groupHold = null
          }
          openQueues()
        }
      },
    }
  }

  /**
   * One claimed engine's part in a cross-database transaction (#30): a
   * pinned transaction on exactly the installed revision (its reads see its
   * own staged writes, ordinary queries keep the installed state), prepared
   * as a group candidate that its store refuses to publish individually, and
   * installed only by the group's `promote`. Runs inside the claim, never
   * through the write queue.
   */
  #participant(): GitDbEngineParticipant {
    const installed = this.#installed as InstalledRevision
    const installedManifest = this.#manifest
    const transaction = new PinnedTransaction({
      committed: () => this.#db,
      refuseWrite: null,
      stage: async () =>
        stageDatabase(await this.#writeBasis(), refuseQualifiedSql("staging the write basis")),
    })
    let finished: {
      readonly staged: AlaSqlDatabase | null
      readonly writes: readonly string[]
    } | null = null
    let prepared: PreparedWrites | null = null
    let disposed = false
    return {
      base: installed.revision,
      manifestPresent: installed.manifestPresent,
      dispose: async () => {
        if (disposed) return
        disposed = true
        const staged = transaction.abandon()
        if (prepared !== null) {
          await prepared.candidate.discard().catch(() => undefined)
        }
        if (staged !== null && this.#db !== staged) {
          disposeDatabase(staged)
        }
      },
      finish: () => {
        finished = transaction.finish()
        return finished.staged === null ? 0 : finished.writes.length
      },
      candidateRevision: () => prepared?.candidate.revision ?? null,
      install: (payload) => {
        this.#commitInstall(payload)
      },
      installPayload: (published) =>
        this.#installPayload(published, (prepared as PreparedWrites).staged),
      prepare: async (transactionId) => {
        if (finished === null) {
          throw new GitDbStorageError("a participant is prepared only after its work finished")
        }
        if (finished.staged === null || finished.writes.length === 0) {
          return null
        }
        const { manifest, mutations } = nextBatch(installedManifest, finished.writes)
        prepared = await prepareWrites({
          installed,
          installedManifest,
          manifest,
          mutations,
          snapshotDue:
            this.#publishesVisibleSnapshots &&
            shouldPersistVisibleSnapshot(this.#snapshotPolicy, manifest.sequence),
          state: finished.staged,
          transaction: { id: transactionId },
        })
        return {
          candidate: prepared.candidate,
          manifest,
          sequence: manifest.sequence,
          snapshot: prepared.staged.materialization.checkpoint !== undefined,
          writes: finished.writes.length,
        }
      },
      transaction,
      verify: (published) => {
        const candidate = prepared?.candidate
        const refuse = (reason: string) =>
          new GitDbStorageError(
            `the acknowledged revision of a participant built on ${installed.revision ?? "(absent)"} cannot be installed: ${reason}`,
          )
        if (candidate === undefined) {
          throw refuse("it has no prepared candidate")
        }
        if (this.#installed !== installed) {
          throw refuse("the handle installed another revision meanwhile")
        }
        if (published.revision !== candidate.revision) {
          throw refuse(
            `the group publication acknowledged ${published.revision ?? "(absent)"}, not the candidate ${candidate.revision}`,
          )
        }
        const manifest = published.manifest
        const expected = (prepared as PreparedWrites).staged.manifest
        if (
          manifest === null ||
          manifest.sequence !== expected.sequence ||
          manifest.logSegments.length !== expected.logSegments.length ||
          manifest.logSegments.some((segment, index) => segment !== expected.logSegments[index])
        ) {
          throw refuse("its manifest differs from the staged manifest")
        }
      },
    }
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
    // Everything the install reads from the acknowledgement is read first,
    // so a failing read leaves the previous state installed as a whole.
    let payload: InstallPayload
    try {
      payload = this.#installPayload(published, staged)
    } catch (error: unknown) {
      await published.release().catch(() => undefined)
      throw error
    }
    // The remote acknowledged the ref update, so the handle serves it.
    // Recording it as the cache's confirmed revision is bookkeeping that
    // cannot undo that; a later validating open or refresh records it.
    await published.confirm().catch(async () => await published.release().catch(() => undefined))
    this.#commitInstall(payload)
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

/** @internal A verified install, ready to be swapped in; see `GitDbEngine.#installPayload`. */
export type InstallPayload = {
  readonly installed: InstalledRevision
  readonly staged: StagedRevision
}

/** A participant candidate prepared for a group publication (#30). */
export type GitDbPreparedParticipant = {
  /** The checked candidate; its store refuses to `publish()` it individually. */
  readonly candidate: GitDbStagedRevision
  readonly manifest: GitDbManifest
  readonly sequence: number
  /** Whether the candidate carries its due visible snapshot. */
  readonly snapshot: boolean
  readonly writes: number
}

/** @internal One claimed engine of a cross-database transaction; see `GitDbEngine.#participant`. */
export type GitDbEngineParticipant = {
  /** The installed revision the participant is staged on. */
  readonly base: string | null
  /** Whether that revision holds a database (a manifest). */
  readonly manifestPresent: boolean
  readonly transaction: PinnedTransaction
  /** Ends the participant's work (throws the failure that poisoned it); returns its write count. */
  finish(): number
  /** Stages and checks the candidate of a participant with writes; `null` without writes. */
  prepare(transactionId: string): Promise<GitDbPreparedParticipant | null>
  /** Throws unless `published` can be installed as this participant's candidate. */
  verify(published: GitDbPinnedRevision): void
  /** The prepared candidate's revision, `null` before preparation. */
  candidateRevision(): string | null
  /** Reads everything installing `published` needs; may throw, changes nothing. */
  installPayload(published: GitDbPinnedRevision): InstallPayload
  /** Swaps in a payload; synchronous, no store call, cannot fail. */
  install(payload: InstallPayload): void
  /** Discards the candidate and any staged state that was not installed. Idempotent. */
  dispose(): Promise<void>
}

/** @internal A claim of several engines by one cross-database transaction. */
export type GitDbEngineGroupClaim = {
  /** In the order the engines were claimed. */
  readonly participants: readonly GitDbEngineParticipant[]
  /**
   * Installs every participant's acknowledged revision (same order) in one
   * synchronous step after checking all of them, or throws having installed
   * none.
   */
  promote(
    published: readonly (GitDbPinnedRevision | null)[],
    /**
     * Per participant: the error a lifecycle participant (#39) is retired
     * with instead of being installed (its acknowledgement is `null`).
     */
    retirements?: readonly (GitDbDatabaseNotFoundError | null)[],
  ): Promise<void>
  /** Invalidates every claimed handle as a group. */
  invalidate(error: GitDbHandleInvalidatedError): void
  /** Disposes of every participant and releases the claim; idempotent. */
  release(): Promise<void>
}

/** @internal Module access for cross-database transactions; not exported from the package. */
export type GitDbEngineGroupAccess = {
  claim(engines: readonly GitDbEngine[]): Promise<GitDbEngineGroupClaim>
  store(engine: GitDbEngine): GitDbStore
}

/** @internal See `GitDbEngineGroupAccess`. */
export function engineGroupAccess(): GitDbEngineGroupAccess {
  if (groupAccess === undefined) {
    throw new GitDbStorageError("engine group access is not initialized")
  }
  return groupAccess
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
