import { GitDbStorageError } from "../errors.js"
import type {
  GitDbManifest,
  PersistedMutation,
  SegmentId,
  VisibleDatabaseSnapshot,
} from "../types.js"

export interface GitDbStore {
  readonly capabilities?: GitDbStoreCapabilities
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
}

export interface GitDbStoreV2 extends GitDbStore {
  readonly capabilities: GitDbStoreCapabilities
  commitBatch(batch: GitDbCommitBatch): Promise<GitDbCommitResult>
}

export type GitDbStoreCapabilities = {
  readonly atomicLocal: boolean
  /**
   * The store commits `GitDbCommitBatch.visibleSnapshot` in the same atomic
   * revision as the batch's journal segments and manifest. Absent means false.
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
   * and changes only through `refresh()`. Absent means false.
   */
  readonly pinnedRevisions?: boolean
}

/**
 * - `validate` (default): observe the current remote revision and verify it
 *   before it is installed.
 * - `cached`: use the last revision confirmed in the local cache, with no
 *   network operation; fails with `GitDbRevisionCacheMissError` without one.
 */
export type GitDbRevisionFreshness = "validate" | "cached"

export type GitDbPinRevisionInput = {
  readonly freshness: GitDbRevisionFreshness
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
}

/**
 * One immutable revision held for reading. Its reads never observe a later
 * movement of the database ref. The caller materializes it, then either
 * `confirm()`s it (records it as the last usable revision for cached opens)
 * or `release()`s it; exactly one of the two must be called.
 */
export interface GitDbPinnedRevision {
  /** Immutable revision identifier; `null` when the database ref is absent. */
  readonly revision: string | null
  readonly manifest: GitDbManifest | null
  readMutations(segments: readonly SegmentId[]): Promise<readonly PersistedMutation[]>
  readVisibleSnapshot(): Promise<VisibleDatabaseSnapshot | null>
  /** A content identity of a journal segment at this revision, `undefined` when absent. */
  segmentIdentity(segment: SegmentId): string | undefined
  confirm(): Promise<void>
  release(): Promise<void>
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
