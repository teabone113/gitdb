import { GitDbStorageError } from "../errors.js"
import type { GitDbDatabaseIdentity } from "../multi-ref/conflict.js"
import type {
  GitDbManifest,
  PersistedMutation,
  SegmentId,
  VisibleDatabaseSnapshot,
} from "../types.js"

export interface GitDbStore {
  readonly capabilities?: GitDbStoreCapabilities
  /**
   * Resolves the exact repository, ref and prefix of the database this store
   * serves, when the store can state it, from its current configuration and
   * without any network operation; rejects when the repository the store
   * actually fetches from and publishes to cannot be verified. Multi-ref
   * conflict handling (`refreshConflictedHandles`) matches handles to
   * participants by it and refuses handles without one. Absent for stores
   * that cannot identify their database exactly.
   */
  resolveDatabaseIdentity?(): Promise<GitDbDatabaseIdentity>
  readManifest(): Promise<GitDbManifest | null>
  writeManifest(manifest: GitDbManifest): Promise<void>
  appendMutation(mutation: PersistedMutation): Promise<SegmentId>
  readMutations(segments: readonly SegmentId[]): Promise<readonly PersistedMutation[]>
  readVisibleSnapshot?(): Promise<VisibleDatabaseSnapshot | null>
  writeVisibleSnapshot?(snapshot: VisibleDatabaseSnapshot): Promise<void>
  commitBatch?(batch: GitDbCommitBatch): Promise<GitDbCommitResult>
  compareAndSwapManifest?(input: ManifestCompareAndSwap): Promise<boolean>
  acquireLock?(input?: GitDbLockInput): Promise<GitDbLock>
  writeCheckpoint?(checkpoint: GitDbCheckpoint): Promise<void>
  compact?(input: GitDbCompactionInput): Promise<GitDbCompactionResult>
  /**
   * Revision-aware reads (`capabilities.pinnedRevisions`): resolves one
   * immutable revision of the database ref and returns a view whose manifest,
   * journal and visible snapshot all belong to it. See `GitDbPinnedRevision`.
   */
  pinRevision?(input: GitDbPinRevisionInput): Promise<GitDbPinnedRevision>
  /**
   * Structured-journal stores (`capabilities.structuredJournal`, #35): reads
   * the database prefix as it is now (as `readManifest` would, pinning the
   * same state for the next publication) and returns its stored manifest
   * bytes, or `null` when the prefix holds no file at all. A prefix holding
   * files but no manifest is refused, never reported as empty.
   */
  readStructuredLayout?(): Promise<GitDbStructuredLayout>
  /**
   * Structured-journal stores: publishes the canonical documents of one
   * structured publication in one atomic commit of the store, conditioned on
   * the base manifest's sequence (`expectedSequence`; `null`: the prefix holds
   * no file). Nothing is written when the condition fails.
   */
  commitStructured?(publication: GitDbStructuredPublication): Promise<void>
}

export interface GitDbStoreV2 extends GitDbStore {
  readonly capabilities: GitDbStoreCapabilities
  commitBatch(batch: GitDbCommitBatch): Promise<GitDbCommitResult>
}

export type GitDbStoreCapabilities = {
  readonly atomicLocal: boolean
  /**
   * The store commits `GitDbCommitBatch.visibleSnapshot` in the same atomic
   * revision as the batch's journal segments and manifest. With
   * `conditionalPublication`, it means a staged candidate's
   * `GitDbRevisionCandidate.visibleSnapshot` is part of the candidate revision
   * and is published by the same single ref update. Absent means false.
   */
  readonly atomicVisibleSnapshots?: boolean
  readonly compaction: boolean
  readonly encrypted: boolean
  readonly locks: boolean
  readonly remote: boolean
  readonly treeCommits: boolean
  readonly visibleSnapshots: boolean
  /**
   * The store implements `pinRevision`, and `GitDb.open` uses it instead of the
   * legacy reads: the database is pinned to one verified immutable revision
   * and changes only through `refresh()` or a write the remote acknowledged.
   * Absent means false.
   */
  readonly pinnedRevisions?: boolean
  /**
   * The store's pinned revisions implement `stage`: a candidate built on the
   * pinned revision is published only while the database ref still holds
   * exactly that revision (create-if-absent for an absent ref). `GitDb`
   * routes every SQL, CRUD and transaction write through it. Absent means
   * false: writes are refused with `GitDbRevisionWriteUnavailableError`.
   */
  readonly conditionalPublication?: boolean
  /**
   * The store was opted in to structured mutation journals (#35,
   * docs/structured-journal/SPEC.md): it reads and writes only version 3
   * (structured) databases through `readStructuredLayout`/`commitStructured`
   * or, with `pinnedRevisions`, `GitDbPinnedRevision.stageStructured`, and
   * refuses every SQL-journal read and write. `GitDb` then records resolved
   * effects instead of SQL text. Absent means false: SQL-text journals.
   */
  readonly structuredJournal?: boolean
  /**
   * The store's pinned revisions stage migration creations (#37): a
   * `GitDbRevisionCandidate` or `GitDbStructuredPublication` carrying
   * `migration` is accepted only as the creation of a database on a freshly
   * verified absent ref (published create-if-absent; an existing ref, even one
   * with no file under the prefix, is refused), never through the legacy
   * `commitStructured` path, and
   * the candidate commit records the provenance as `GitDB-Migration-*`
   * trailers. Absent means false: `migrateSqlToStructured` and
   * `migrateStructuredToSql` refuse the store.
   */
  readonly migrationPublication?: boolean
}

/**
 * Provenance of a migration publication (#37, SPEC.md §18), recorded by the
 * store in the candidate commit as trailers:
 *
 * ```text
 * GitDB-Migration-Source-Format: sql | gitdb.structured-journal
 * GitDB-Migration-Source-Revision: <full object id>
 * GitDB-Migration-Source-Sequence: <n>
 * GitDB-Migration-State-Digest: sha256:<hex>
 * GitDB-Migration-History: checkpoint | reconstruction
 * ```
 *
 * For a structured target the same facts are in the manifest
 * (`journal.origin`); for a SQL target, whose manifest format is unchanged,
 * the trailers are the only record.
 */
export type GitDbMigrationProvenance = {
  readonly sourceFormat: "sql" | "gitdb.structured-journal"
  /** Full Git object id of the source revision. */
  readonly sourceRevision: string
  readonly sourceSequence: number
  /** The logical-state digest (SPEC.md §13) of source and target, verified equal. */
  readonly stateDigest: string
  /**
   * `checkpoint`: a structured checkpoint at the source sequence;
   * `reconstruction`: SQL statements that rebuild the state, not the
   * source's historical statements.
   */
  readonly history: "checkpoint" | "reconstruction"
}

/** A journal document of a structured publication, by path relative to the database prefix. */
export type GitDbStructuredFile = {
  readonly path: string
  /** Exact stored bytes (canonical JSON, SPEC.md §3). */
  readonly content: string
}

/**
 * One structured-journal publication (#35): everything one logical
 * transaction adds, written exactly as given. A structured store publishes it
 * in one atomic commit (or, staged, one candidate revision).
 */
export type GitDbStructuredPublication = {
  /** Canonical bytes of the version 3 manifest the publication installs. */
  readonly manifest: string
  /**
   * The sequence of the manifest the publication is built on; `null` creates
   * the database, which requires a prefix holding no file at all.
   */
  readonly expectedSequence: number | null
  /** New journal documents, all under `log/`: at most one transaction envelope, and any checkpoint. */
  readonly files: readonly GitDbStructuredFile[]
  /** Superseded checkpoint pages (paths under `log/checkpoint/`) the publication removes. */
  readonly removals?: readonly string[]
  /** A due visible snapshot at the new manifest sequence, in its SQL-mode format. */
  readonly visibleSnapshot?: VisibleDatabaseSnapshot
  /** Staged candidates only: a participant of cross-database transaction `id` (see `GitDbRevisionCandidate`). */
  readonly transaction?: { readonly id: string }
  /**
   * Staged candidates only (`capabilities.migrationPublication`): the
   * creation of a migrated database (#37). With it, and only on an absent ref
   * (`expectedSequence: null`, pinned revision `null`), the publication may hold
   * no envelope: a checkpoint at the manifest sequence and no listed
   * segment, or nothing at sequence 0, under a migrated manifest origin.
   */
  readonly migration?: GitDbMigrationProvenance
}

export type GitDbStructuredLayout = {
  /** Stored manifest bytes; `null` when the prefix holds no file. */
  readonly manifest: string | null
  /**
   * Stored bytes of database files of exactly the state `manifest` was read
   * from (paths relative to the prefix, `null` when absent), in request
   * order, so structured replay (#36) reads one consistent state. Text is
   * strict UTF-8: invalid bytes are refused, a byte-order mark is kept.
   */
  readFiles?(paths: readonly string[]): Promise<readonly (string | null)[]>
}

/** Options of a batched structured read (`GitDbStructuredRevisionView.readFiles`). */
export type GitDbReadFilesOptions = {
  /**
   * The most stored bytes the requested files may hold together. A store
   * that honours it refuses the read (it rejects) before buffering past it.
   */
  readonly maxBytes?: number
}

/** The structured-journal documents of one revision (structured stores only). */
export type GitDbStructuredRevisionView = {
  /** Stored manifest bytes; `null` when the revision holds no database. */
  readonly manifest: string | null
  /** Stored bytes of a database file by path relative to the prefix; `null` when absent. */
  readFile(path: string): Promise<string | null>
  /**
   * Batched `readFile` (#36): the stored bytes of several files of this
   * revision in request order, read in one pass where the store can.
   * `options.maxBytes` (#41) asks the store to refuse, rather than buffer,
   * files that together hold more stored bytes; a store may ignore it, so a
   * caller still treats the result as unchecked.
   */
  readFiles?(
    paths: readonly string[],
    options?: GitDbReadFilesOptions,
  ): Promise<readonly (string | null)[]>
  /**
   * An immutable content identity of a database file of this revision (path
   * relative to the prefix; native Git: its blob id), `undefined` when the
   * file is absent. Equal identities at two revisions mean equal bytes; an
   * incremental structured refresh (#36) reuses an installed checkpoint only
   * when its head and every page keep their identities, and otherwise
   * replays the revision in full. A store without it never refreshes a
   * checkpoint-backed structured state incrementally.
   */
  fileIdentity?(path: string): string | undefined
}

/**
 * - `validate` (default): observe the current remote revision and verify it
 *   before it is installed.
 * - `cached`: use the last revision confirmed in the local cache, with no
 *   network operation; fails with `GitDbRevisionCacheMissError` without one.
 */
export type GitDbRevisionFreshness = "validate" | "cached"

/**
 * What a revision-aware open does when the verified revision holds no
 * database (the ref is absent, or holds no files under the database prefix).
 *
 * - `never` (default): open it as an empty, uninitialized database; nothing is
 *   written.
 * - `ifMissing`: publish a new empty database on exactly that revision (a root
 *   commit with a create-if-absent condition when the ref is absent), then
 *   open it. An initialized database is opened without any write. Requires
 *   `freshness: "validate"`: a cache-only open never initializes.
 */
export type GitDbInitialization = "never" | "ifMissing"

export type GitDbPinRevisionInput = {
  readonly freshness: GitDbRevisionFreshness
  /** Allow explicit initialization after freshly verifying that a previously confirmed ref is absent. */
  readonly recreateIfDeleted?: true
  /**
   * The revision the caller has installed (`null`: the absent ref), when
   * refreshing a handle. The pinned revision must be an append-only
   * continuation of it, or `pinRevision` fails with `GitDbRevisionHistoryError`.
   */
  readonly installed?: string | null
  /**
   * A revision that must be the pinned revision or one of its ancestors (for
   * example the observed revision of a transaction conflict); otherwise
   * `pinRevision` fails with `GitDbRevisionTargetError`.
   */
  readonly target?: string
  /**
   * Serve only a freshly verified revision (#37 migrations): while a
   * publication attempt of this authority (or an unresolved cross-database
   * group including its ref) has no terminal outcome, the pin fails with its
   * typed pending error (`GitDbPublicationPendingError`, or the group's)
   * instead of serving the last confirmed view. Nothing is fetched,
   * installed or changed. Absent: an open serves the last confirmed view
   * while an attempt is pending, as before.
   */
  readonly requireVerified?: true
}

/** The database at one immutable revision, read entirely from that revision. */
export interface GitDbRevisionView {
  /** Immutable revision identifier; `null` when the database ref is absent. */
  readonly revision: string | null
  /**
   * The revision's manifest; `null` when the revision holds no database files
   * at all (uninitialized). A partial or malformed layout is never reported as
   * `null`: pinning or staging it fails with `GitDbDatabaseLayoutError`.
   */
  readonly manifest: GitDbManifest | null
  readMutations(segments: readonly SegmentId[]): Promise<readonly PersistedMutation[]>
  readVisibleSnapshot(): Promise<VisibleDatabaseSnapshot | null>
  /** A content identity of a journal segment at this revision, `undefined` when absent. */
  segmentIdentity(segment: SegmentId): string | undefined
  /**
   * An immutable content identity of the revision's visible snapshot
   * (`snapshot.json` and every table snapshot file: `schema.json`,
   * `pages.json`, `data.json`, and `pages/*`), `undefined` when absent or
   * unavailable. Equal non-undefined identities at two revisions prove the
   * visible snapshot bytes are identical, allowing an incremental refresh on
   * a compacted SQL database (#61) to reuse its installed checkpoint safely.
   */
  visibleSnapshotIdentity?(): string | undefined
  /**
   * Structured-journal stores only (#35). `manifest` above is then the
   * journal position of the version 3 manifest (sequence and listed
   * segments) and `readMutations` refuses; the stored documents are read here.
   */
  readonly structured?: GitDbStructuredRevisionView
}

/**
 * One immutable revision held for reading. Its reads never observe a later
 * movement of the database ref. The caller materializes it, then either
 * `confirm()`s it (records it as the last usable revision for cached opens)
 * or `release()`s it; exactly one of the two must be called. `release()` may
 * be called again after either and does nothing.
 */
export interface GitDbPinnedRevision extends GitDbRevisionView {
  confirm(): Promise<void>
  release(): Promise<void>
  /**
   * Conditional publication (`capabilities.conditionalPublication`): builds a
   * candidate revision whose parent is exactly this revision (a root commit
   * when the ref is absent), preserving every file outside the database. The
   * candidate must be the next batch of this revision's database: an
   * initialization (no mutations, empty journal at sequence 0) of a revision
   * without one, or mutations numbered on from its manifest sequence whose
   * segments the candidate manifest appends to its journal. The candidate is
   * readable before it is published, so the caller can validate it. Staging
   * never touches the database ref. It may be called again, also after
   * `confirm()` or `release()`; every call builds an independent attempt,
   * distinct even for identical inputs. The revision a successful
   * `publish()` resolves with implements `stage` too, so a handle's next
   * write builds on exactly the revision it published.
   */
  stage?(candidate: GitDbRevisionCandidate): Promise<GitDbStagedRevision>
  /**
   * Structured-journal stores with conditional publication (#35): like
   * `stage`, for a structured publication built on exactly this revision.
   */
  stageStructured?(publication: GitDbStructuredPublication): Promise<GitDbStagedRevision>
}

/** Database files a staged revision adds on top of its base revision. */
export type GitDbRevisionCandidate = {
  readonly manifest: GitDbManifest
  readonly mutations: readonly PersistedMutation[]
  /**
   * A due visible snapshot of the state after `mutations`, at the candidate
   * manifest's sequence. Only passed to stores advertising
   * `capabilities.atomicVisibleSnapshots`; it becomes the candidate's whole
   * visible snapshot in the same revision as its journal and manifest.
   */
  readonly visibleSnapshot?: VisibleDatabaseSnapshot
  /**
   * Cross-database transactions (#30): the candidate is one participant of
   * the group transaction `id` (32 lowercase hexadecimal characters), staged
   * to be published only together with the other participants by one group
   * publication. A store that supports it records the identity in the
   * candidate revision and refuses the candidate's own single-ref
   * `publish()`, so a participant can never be published individually; a
   * store that does not support it refuses to stage it. Absent: an ordinary
   * single-ref candidate.
   */
  readonly transaction?: { readonly id: string }
  /**
   * `capabilities.migrationPublication` only: the candidate creates a
   * migrated database (#37) on an absent ref (pinned revision `null`); its mutations are
   * numbered from 1. The store records the provenance in the candidate.
   */
  readonly migration?: GitDbMigrationProvenance
  /**
   * Exact-base compaction of a SQL-journal database (#61): the candidate keeps
   * the base manifest sequence, empties `logSegments`, writes a faithful
   * checkpoint (`visibleSnapshot`) at that sequence, and removes the listed
   * obsolete journal segments from the tree in the same commit.
   */
  readonly compaction?: {
    readonly obsoleteSegments: readonly SegmentId[]
  }
}

/**
 * A candidate revision built on `base`, not yet visible anywhere. Call
 * `publish()` at most once, and `discard()` when done with it (after a
 * publication too; it never undoes one).
 */
export interface GitDbStagedRevision extends GitDbRevisionView {
  /**
   * The candidate's visible snapshot, read as a cold open reads it, except
   * that a checkpoint without tables reads back as `{ sequence, tables: [] }`
   * instead of as no snapshot, so the writer can verify a due snapshot of a
   * state without tables, sequence included. `null`: no readable snapshot
   * and no checkpoint.
   */
  readVisibleSnapshot(): Promise<VisibleDatabaseSnapshot | null>
  readonly revision: string
  /** The exact revision the candidate is built on and conditioned on; `null`: absent ref. */
  readonly base: string | null
  /**
   * Updates the database ref from `base` to the candidate in one
   * compare-and-swap, with one attempt: never forced, never retried. Resolves
   * with the published revision (to `confirm()` or `release()`) only once the
   * remote acknowledged an actual update of the ref (a remote that already
   * holds the candidate is a conflict, not a success). Fails with
   * `GitDbRevisionConflictError` when the ref no longer holds `base`,
   * `GitDbPublicationRejectedError` for another definite refusal, and
   * `GitDbPublicationUncertainError` when the outcome is unknown, and
   * `GitDbPublicationPendingError` (nothing pushed) when the store holds an
   * earlier publication of the same authority without a terminal outcome. A
   * successful publication runs no network operation beyond the push;
   * observing the ref for a conflict report happens only after a refusal.
   */
  publish(): Promise<GitDbPinnedRevision>
  discard(): Promise<void>
}

export type ManifestCompareAndSwap = {
  readonly expectedSequence: number | null
  readonly manifest: GitDbManifest
}

export type GitDbCommitBatch = {
  readonly compareAndSwap?: Pick<ManifestCompareAndSwap, "expectedSequence">
  readonly manifest: GitDbManifest
  readonly mutations: readonly PersistedMutation[]
  /**
   * A due visible snapshot of the state after `mutations`, at the batch
   * manifest's sequence. Only passed to stores advertising
   * `capabilities.atomicVisibleSnapshots`.
   */
  readonly visibleSnapshot?: VisibleDatabaseSnapshot
}

export type GitDbCommitResult = {
  readonly manifest: GitDbManifest
  readonly segments: readonly SegmentId[]
}

export type GitDbLockInput = {
  readonly heartbeatMs?: number
  readonly staleAfterMs?: number
  readonly timeoutMs?: number
}

export type GitDbLock = {
  readonly release: () => Promise<void>
  readonly token: string
}

export type GitDbCheckpoint = {
  readonly sequence: number
  readonly snapshot?: VisibleDatabaseSnapshot
}

export type GitDbCompactionInput = {
  readonly compactThroughSequence: number
  readonly obsoleteSegments: readonly SegmentId[]
}

export type GitDbCompactionResult = {
  readonly deletedSegments: readonly SegmentId[]
  readonly manifest: GitDbManifest
}

export function storeCapabilities(
  overrides: Partial<GitDbStoreCapabilities> = {},
): GitDbStoreCapabilities {
  return {
    atomicLocal: false,
    compaction: false,
    encrypted: false,
    locks: false,
    remote: false,
    treeCommits: false,
    visibleSnapshots: false,
    ...overrides,
  }
}

export function asGitDbStoreV2(store: GitDbStore): GitDbStoreV2 {
  if (isGitDbStoreV2(store)) {
    return store
  }
  const capabilities = store.capabilities ?? storeCapabilities()
  const readVisibleSnapshot = store.readVisibleSnapshot?.bind(store)
  const writeVisibleSnapshot = store.writeVisibleSnapshot?.bind(store)
  const compareAndSwapManifest = store.compareAndSwapManifest?.bind(store)
  const acquireLock = store.acquireLock?.bind(store)
  const writeCheckpoint = store.writeCheckpoint?.bind(store)
  const compact = store.compact?.bind(store)
  return {
    capabilities,
    readManifest: () => store.readManifest(),
    writeManifest: (manifest) => store.writeManifest(manifest),
    appendMutation: (mutation) => store.appendMutation(mutation),
    readMutations: (segments) => store.readMutations(segments),
    commitBatch: (batch) => commitBatchWithV1Store(store, batch),
    ...(readVisibleSnapshot === undefined ? {} : { readVisibleSnapshot }),
    ...(writeVisibleSnapshot === undefined ? {} : { writeVisibleSnapshot }),
    ...(compareAndSwapManifest === undefined ? {} : { compareAndSwapManifest }),
    ...(acquireLock === undefined ? {} : { acquireLock }),
    ...(writeCheckpoint === undefined ? {} : { writeCheckpoint }),
    ...(compact === undefined ? {} : { compact }),
  }
}

export async function commitBatchThroughStore(
  store: GitDbStore,
  batch: GitDbCommitBatch,
): Promise<GitDbCommitResult> {
  return await asGitDbStoreV2(store).commitBatch(batch)
}

function isGitDbStoreV2(store: GitDbStore): store is GitDbStoreV2 {
  return store.capabilities !== undefined && store.commitBatch !== undefined
}

export async function commitBatchWithV1Store(
  store: GitDbStore,
  batch: GitDbCommitBatch,
): Promise<GitDbCommitResult> {
  if (batch.visibleSnapshot !== undefined) {
    throw new GitDbStorageError("store cannot commit a visible snapshot atomically with a batch")
  }
  await assertManifestCompareAndSwap(store, batch.compareAndSwap)
  const segments: SegmentId[] = []
  for (const mutation of batch.mutations) {
    segments.push(await store.appendMutation(mutation))
  }
  await store.writeManifest(batch.manifest)
  return { manifest: batch.manifest, segments }
}

async function assertManifestCompareAndSwap(
  store: GitDbStore,
  compareAndSwap: Pick<ManifestCompareAndSwap, "expectedSequence"> | undefined,
): Promise<void> {
  if (compareAndSwap === undefined) {
    return
  }
  const manifest = await store.readManifest()
  const currentSequence = manifest?.sequence ?? null
  if (currentSequence !== compareAndSwap.expectedSequence) {
    throw new GitDbStorageError(
      `manifest compare-and-swap failed: expected sequence ${compareAndSwap.expectedSequence}, got ${currentSequence}`,
    )
  }
}
