import { mkdtemp, open, readdir, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ConfigError, GitDbStorageError } from "../errors.js"
import {
  githubVisibleSnapshotEntries,
  readGitHubVisibleSnapshot,
} from "../github/github-visible-snapshot.js"
import {
  parsePlaintextManifest,
  parsePlaintextMutation,
  segmentIdForSequence,
  stringifyPlaintext,
} from "../storage/plaintext-codec.js"
import {
  type GitDbCommitBatch,
  type GitDbCommitResult,
  type GitDbStoreCapabilities,
  type GitDbStoreV2,
  storeCapabilities,
} from "../storage/store.js"
import { DEFAULT_VISIBLE_SNAPSHOT_PAGE_SIZE_BYTES } from "../storage/visible-pages.js"
import type {
  GitDbManifest,
  PersistedMutation,
  SegmentId,
  VisibleDatabaseSnapshot,
} from "../types.js"
import { readGitBlobs } from "./git-blob-batch.js"
import { runGit, runGitAllowFailure } from "./git-cli.js"
import {
  type NativeGitIdentity,
  redactCredentials,
  remoteIdentityKey,
  resolveCacheDir,
  validateBranch,
  validateGitBinary,
  validateIdentity,
  validatePageSize,
  validatePrefix,
  validateRemote,
} from "./native-git-config.js"
import {
  advanceLocalRef,
  isRefLockContention,
  lockRefAt,
  NativeGitLocalRefConflictError,
  NativeGitModeConflictError,
  type NativeGitTreeEntry,
  pushWithLease,
  type RefLock,
  writeCandidateCommit,
} from "./native-git-publication.js"
import {
  type NativeGitSyncRefs,
  NativeGitSyncState,
  type NativeGitSyncStatus,
  nativeGitSyncRefs,
} from "./native-git-sync-state.js"

export type { NativeGitIdentity } from "./native-git-config.js"
export {
  NativeGitLocalRefConflictError,
  NativeGitModeConflictError,
  NativeGitPublicationRejectedError,
  NativeGitPublicationUncertainError,
  NativeGitRefConflictError,
} from "./native-git-publication.js"

const DEFAULT_BRANCH = "main"
const DEFAULT_PREFIX = "gitdb/v1"
const TRACKING_REF_NAMESPACE = "refs/gitdb/remotes"
/**
 * Git configuration for every command that writes local-first objects or the
 * local committed ref: loose objects and the ref are fsynced before Git reports
 * success (Git 2.36 or later; older Git ignores these keys).
 */
const DURABLE_WRITE_CONFIG = ["-c", "core.fsync=committed", "-c", "core.fsyncMethod=fsync"]
/**
 * How long a synchronous publication waits for a local-first commit's lock on
 * the local committed ref before it is rejected. Local commits are short ref
 * updates, so a brief wait lets a sync write proceed once they finish.
 */
const REF_LOCK_TIMEOUT_MS = 500
const REF_LOCK_CONFIG = ["-c", `core.filesRefLockTimeout=${REF_LOCK_TIMEOUT_MS}`]
/**
 * A local-first ref update never waits for a lock held by another writer on
 * this cache (another handle's compare-and-swap, or a synchronous publication
 * guarding the ref for the length of its push): it is rejected immediately.
 */
const LOCAL_WRITE_CONFIG = [...DURABLE_WRITE_CONFIG, "-c", "core.filesRefLockTimeout=0"]

/**
 * - `sync` (default, Phase 1): every commit is pushed to the remote with a lease
 *   before it is acknowledged.
 * - `localFirst`: every commit is acknowledged once the local committed ref in
 *   the persistent bare cache has advanced to it. No network operation runs on
 *   the write or query path of an open database. Commits are not published;
 *   the remote-tracking ref keeps recording only the confirmed upstream revision.
 */
export type NativeGitPublicationMode = "sync" | "localFirst"

/** The two revisions a local-first store keeps distinct. */
export type NativeGitRevisions = {
  /** Authoritative local committed tip (`localCommittedRef`); `null` before the first commit. */
  readonly local: string | null
  /**
   * Last upstream revision this cache confirmed for this remote and branch: by
   * fetch or push in `sync` mode, by the seeding fetch in `localFirst` mode.
   */
  readonly upstream: string | null
}

export type NativeGitPlaintextStoreConfig = {
  /** Persistent bare Git cache for this database ref. No working tree is created. */
  readonly cacheDir: string
  /**
   * Any URL `git fetch`/`git push` accept, such as `https://…`, `ssh://…`,
   * `file://…` or an scp-like address. Remote-helper `<transport>::<address>`
   * syntax and option-like values are rejected. Supply credentials through Git
   * credential helpers or SSH configuration rather than embedding them here.
   */
  readonly remote: string
  /** Database branch, published as `refs/heads/<branch>`. Defaults to `main`. */
  readonly branch?: string
  readonly gitBinary?: string
  /** Author and committer for published commits. Defaults to Git's own configuration. */
  readonly identity?: NativeGitIdentity
  readonly prefix?: string
  readonly visibleSnapshotPageSizeBytes?: number
  /**
   * Records per-fetch transfer diagnostics, retrieved with `fetchEvidence()`.
   * Off by default: ordinary reads run a single `git fetch` without pack tracing
   * or object counting. When on, Git copies each received pack to a temporary
   * file; only its header is read and its size is taken from the file system.
   */
  readonly transferDiagnostics?: boolean
  /**
   * Publication policy; defaults to `sync`. `localFirst` makes the cache
   * directory authoritative storage for unpublished commits on this ref; see
   * `NativeGitPublicationMode`.
   */
  readonly publication?: NativeGitPublicationMode
}

/** Git object transfer observed for one `git fetch` into the persistent bare cache. */
export type NativeGitFetchEvidence = {
  readonly cachedObjectsAfter: number
  readonly cachedObjectsBefore: number
  readonly commit: string | null
  readonly previousCommit: string | null
  /** Objects in the pack received over the transport; zero when the ref was current. */
  readonly receivedObjects: number
  /** Size of that pack as transferred, before thin-pack completion in the cache. */
  readonly receivedPackBytes: number
}

type PinnedTree = {
  readonly blobs: ReadonlyMap<string, string>
  readonly commit: string
}

/**
 * Node-only plaintext GitDB store on a single Git ref, using native Git.
 *
 * It fetches the database ref into a persistent bare cache and reads and writes
 * the same manifest, journal and visible snapshot layout as
 * `GitHubPlaintextStore`. Each publication builds one commit on the exact ref
 * commit this store last read or published, preserves every unrelated tree
 * entry, and pushes it only if the remote ref still points at that commit.
 * Rejected or uncertain pushes are surfaced, never retried or forced.
 *
 * Phase 1 supports one active writer per database ref.
 *
 * With `publication: "localFirst"` the store reads and commits the local
 * committed ref instead. Manifest, journal segments and any due visible
 * snapshot are staged into one candidate commit on the pinned local tip, and
 * the ref is advanced with a compare-and-swap on that tip before the commit is
 * acknowledged. A handle whose pinned tip is stale (another handle on the same
 * cache committed first) is rejected with `NativeGitLocalRefConflictError`.
 */
export class NativeGitPlaintextStore implements GitDbStoreV2 {
  readonly capabilities: GitDbStoreCapabilities
  readonly #mode: NativeGitPublicationMode
  readonly #branch: string
  readonly #cacheDir: string
  readonly #commitEnv: NodeJS.ProcessEnv
  readonly #gitBinary: string
  readonly #pageSizeBytes: number
  readonly #prefix: string
  readonly #remote: string
  readonly #remoteKey: string
  readonly #fetches: NativeGitFetchEvidence[] | null
  readonly #syncRefs: NativeGitSyncRefs
  readonly #syncState: NativeGitSyncState
  #cacheReady: Promise<void> | undefined
  #pinned: PinnedTree | null | undefined
  #publications: Promise<unknown> = Promise.resolve()
  #modeChecked = false

  constructor(config: NativeGitPlaintextStoreConfig) {
    this.#branch = validateBranch(config.branch ?? DEFAULT_BRANCH)
    this.#cacheDir = resolveCacheDir(config.cacheDir)
    this.#gitBinary = validateGitBinary(config.gitBinary ?? "git")
    this.#prefix = validatePrefix(config.prefix ?? DEFAULT_PREFIX)
    this.#remote = validateRemote(config.remote)
    this.#remoteKey = remoteIdentityKey(this.#remote)
    this.#syncRefs = nativeGitSyncRefs(this.#remoteKey, this.#branch)
    this.#syncState = new NativeGitSyncState({
      branch: this.#branch,
      cacheDir: this.#cacheDir,
      gitBinary: this.#gitBinary,
      ready: () => this.#ensureCache(),
      remoteKey: this.#remoteKey,
    })
    this.#pageSizeBytes = validatePageSize(
      config.visibleSnapshotPageSizeBytes ?? DEFAULT_VISIBLE_SNAPSHOT_PAGE_SIZE_BYTES,
    )
    this.#commitEnv = identityEnv(config.identity)
    this.#fetches = config.transferDiagnostics === true ? [] : null
    this.#mode = validatePublicationMode(config.publication ?? "sync")
    this.capabilities =
      this.#mode === "localFirst"
        ? storeCapabilities({
            atomicLocal: true,
            atomicVisibleSnapshots: true,
            remote: true,
            treeCommits: true,
            visibleSnapshots: true,
          })
        : storeCapabilities({ remote: true, treeCommits: true, visibleSnapshots: true })
  }

  get publication(): NativeGitPublicationMode {
    return this.#mode
  }

  /**
   * The cache ref holding the authoritative local committed state for this
   * remote and branch: `refs/gitdb/local/<remote key>/heads/<branch>`. The key
   * is a hash of the remote with any URL credentials removed, so caches shared
   * by several remotes keep each remote's unpublished commits apart and no
   * credential is stored in the cache.
   */
  get localCommittedRef(): string {
    return this.#syncRefs.local
  }

  /**
   * Durable synchronization state of this local-first remote and branch: the
   * publication attempt primitives the synchronization layer builds on. Runs
   * no network operation. Only available with `publication: "localFirst"`.
   */
  get syncState(): NativeGitSyncState {
    if (this.#mode !== "localFirst") {
      throw new ConfigError('native Git synchronization state requires publication "localFirst"')
    }
    return this.#syncState
  }

  /**
   * Local revision, last confirmed published revision, pending and in-flight
   * work and the last synchronization error, read from durable local state
   * only. Never uses the network. Only available with `publication: "localFirst"`.
   */
  async readSyncStatus(): Promise<NativeGitSyncStatus> {
    return await this.syncState.readStatus()
  }

  /** Reads the local committed ref and the confirmed upstream revision. Never uses the network. */
  async readRevisions(): Promise<NativeGitRevisions> {
    await this.#ensureCache()
    return {
      local: await this.#resolveRef(this.#localRef()),
      upstream: await this.#resolveRef(this.#upstreamRef()),
    }
  }

  /**
   * Transfer evidence for each fetch this store instance ran, oldest first.
   * Always empty unless the store was created with `transferDiagnostics: true`.
   */
  fetchEvidence(): readonly NativeGitFetchEvidence[] {
    return this.#fetches === null ? [] : [...this.#fetches]
  }

  /**
   * Pins the commit later reads use and returns its manifest. In `sync` mode
   * this fetches the database ref. In `localFirst` mode it pins the local
   * committed ref without network access; only a cache with no local ref yet
   * fetches once to start from the confirmed upstream revision.
   */
  async readManifest(): Promise<GitDbManifest | null> {
    const tree = await this.#load()
    const payload = await this.#readNullable(tree, `${this.#prefix}/manifest.json`)
    return payload === null ? null : parsePlaintextManifest(payload)
  }

  async readMutations(segments: readonly SegmentId[]): Promise<readonly PersistedMutation[]> {
    const tree = await this.#pinnedTree()
    // Segments resolve to blob IDs in the pinned tree, so a concurrent ref update
    // cannot change which objects replay reads. As in the per-segment reader, the
    // first failure in request order wins: the available prefix up to the first
    // missing entry is read and decoded, and the missing segment is reported only
    // if that prefix succeeded. A missing first segment starts no Git process.
    const blobs: string[] = []
    let missing: SegmentId | undefined
    for (const segment of segments) {
      const blob = tree?.blobs.get(`${this.#prefix}/log/${segment}.json`)
      if (blob === undefined) {
        missing = segment
        break
      }
      blobs.push(blob)
    }
    const mutations = await readGitBlobs(
      blobs,
      (content) => parsePlaintextMutation(content.toString("utf8")),
      { gitBinary: this.#gitBinary, gitDir: this.#cacheDir },
    )
    if (missing !== undefined) {
      throw new GitDbStorageError(`missing native Git plaintext mutation segment ${missing}`)
    }
    return mutations
  }

  async readVisibleSnapshot(): Promise<VisibleDatabaseSnapshot | null> {
    const tree = await this.#pinnedTree()
    return await readGitHubVisibleSnapshot({
      prefix: this.#prefix,
      readNullable: (path) => this.#readNullable(tree, path),
      readTableNames: async () => tableNames(tree, this.#prefix),
    })
  }

  async writeManifest(manifest: GitDbManifest): Promise<void> {
    await this.#publish(async () => ({
      entries: [this.#entry("manifest.json", manifest)],
      message: `gitdb ${this.#messageMode()} plaintext manifest`,
    }))
  }

  async appendMutation(mutation: PersistedMutation): Promise<SegmentId> {
    const id = segmentIdForSequence(mutation.sequence)
    await this.#publish(async () => ({
      entries: [this.#entry(`log/${id}.json`, mutation)],
      message: `gitdb ${this.#messageMode()} plaintext segment`,
    }))
    return id
  }

  /**
   * Commits the batch's journal segments and manifest (and, in `localFirst`
   * mode, its due visible snapshot) in one commit. With `compareAndSwap`, the
   * manifest sequence is compared at the same commit the candidate is built
   * on, and the ref update is conditioned on that commit.
   */
  async commitBatch(batch: GitDbCommitBatch): Promise<GitDbCommitResult> {
    if (batch.visibleSnapshot !== undefined && this.#mode !== "localFirst") {
      throw new GitDbStorageError(
        "native Git sync publication writes visible snapshots in a separate commit",
      )
    }
    const segments = batch.mutations.map((mutation) => segmentIdForSequence(mutation.sequence))
    await this.#publish(async (base) => {
      if (batch.compareAndSwap !== undefined) {
        await this.#assertManifestSequence(base, batch.compareAndSwap.expectedSequence)
      }
      return {
        entries: this.#batchEntries(batch, segments),
        message: `gitdb ${this.#messageMode()} plaintext batch ${batch.manifest.sequence}`,
      }
    })
    return { manifest: batch.manifest, segments }
  }

  async writeVisibleSnapshot(snapshot: VisibleDatabaseSnapshot): Promise<void> {
    await this.#publish(async () => ({
      entries: githubVisibleSnapshotEntries(this.#prefix, snapshot, this.#pageSizeBytes),
      message: `gitdb ${this.#messageMode()} plaintext snapshot ${snapshot.sequence ?? "latest"}`,
    }))
  }

  /**
   * Candidate tree entries for a batch: journal segments, the manifest, and
   * the visible snapshot when one is due. Independent of how the candidate is
   * then published, so every publication mode stages the same layout.
   */
  #batchEntries(
    batch: GitDbCommitBatch,
    segments: readonly SegmentId[],
  ): readonly NativeGitTreeEntry[] {
    return [
      ...batch.mutations.map((mutation, index) =>
        this.#entry(`log/${segments[index]}.json`, mutation),
      ),
      this.#entry("manifest.json", batch.manifest),
      ...(batch.visibleSnapshot === undefined
        ? []
        : githubVisibleSnapshotEntries(this.#prefix, batch.visibleSnapshot, this.#pageSizeBytes)),
    ]
  }

  #messageMode(): string {
    return this.#mode === "localFirst" ? "local" : "sync"
  }

  #entry(path: string, value: unknown): NativeGitTreeEntry {
    return { content: stringifyPlaintext(value), path: `${this.#prefix}/${path}` }
  }

  /**
   * Serializes publications from this store instance. The base is the pinned
   * commit (loaded only if this store has not read the ref yet). Once the ref
   * update is confirmed the pinned tree advances to the new commit; on any
   * failure before or during it the pinned tree stays on the base, so later
   * publications remain conditioned on that ref state.
   *
   * `sync` confirms by a leased push to the remote; tracking-ref bookkeeping
   * afterwards cannot fail the publication. `localFirst` confirms by a durable
   * compare-and-swap of the local committed ref and never touches the network.
   */
  async #publish(
    prepare: (base: PinnedTree | null) => Promise<{
      readonly entries: readonly NativeGitTreeEntry[]
      readonly message: string
    }>,
  ): Promise<void> {
    const run = async () => {
      const base = await this.#pinnedTree()
      const { entries, message } = await prepare(base)
      if (entries.length === 0) {
        return
      }
      const git =
        this.#mode === "localFirst" ? this.#gitRunner(LOCAL_WRITE_CONFIG) : this.#gitRunner()
      const commit = await writeCandidateCommit(git, {
        base: base?.commit ?? null,
        entries,
        env: this.#commitEnv,
        message,
      })
      // The next readable tree is prepared before the ref update, so a confirmed
      // update can advance in-memory state without any further fallible step.
      const next = await this.#listTree(commit)
      if (this.#mode === "localFirst") {
        await advanceLocalRef(git, {
          commit,
          expected: base?.commit ?? null,
          ref: this.#localRef(),
        })
        this.#pinned = next
        return
      }
      await this.#whileLocalRefPublished(base, async () => {
        await pushWithLease(git, {
          branch: this.#branch,
          commit,
          expected: base?.commit ?? null,
          remote: this.#remote,
        })
      })
      this.#pinned = next
      await this.#recordPublished(commit)
    }
    const queued = this.#publications.then(run, run)
    this.#publications = queued.catch(() => undefined)
    await queued
  }

  /**
   * The same-cache mode boundary for synchronous publication. A push is only
   * allowed while every local-first commit on this remote and branch is in the
   * history it builds on, and the local committed ref stays locked (verified,
   * never changed) until the push has finished. A local-first handle therefore
   * cannot commit on the same cache between this check and the push: its ref
   * update finds the lock held and is rejected immediately. The push runs only
   * under a successfully prepared ref transaction; any failure to prepare one
   * rejects the publication before anything is pushed.
   */
  async #whileLocalRefPublished(
    base: PinnedTree | null,
    publish: () => Promise<void>,
  ): Promise<void> {
    const ref = this.#localRef()
    const local = await this.#resolveRef(ref)
    if (local !== null && (base === null || !(await this.#isAncestor(local, base.commit)))) {
      throw this.#unpublishedLocalCommits()
    }
    await this.#assertNoPublicationAttempt()
    let lock: RefLock
    try {
      lock = await lockRefAt(this.#gitRunnerProcess(REF_LOCK_CONFIG), { expected: local, ref })
    } catch (error: unknown) {
      if (error instanceof NativeGitLocalRefConflictError) {
        throw new NativeGitModeConflictError(
          `native Git sync publication was rejected because a local-first handle is committing to ${ref} on cache ${this.#cacheDir}; nothing was published`,
          { cause: error },
        )
      }
      // Without a prepared ref transaction nothing stops a local-first commit
      // between the check above and the push, so the publication fails closed.
      const detail = error instanceof Error ? error.message : String(error)
      throw new GitDbStorageError(
        `native Git sync publication was rejected because ${ref} could not be locked on cache ${this.#cacheDir}; nothing was published: ${detail}`,
        { cause: error },
      )
    }
    try {
      await publish()
    } finally {
      // Releasing only aborts a transaction that changes nothing; it never
      // turns a confirmed push into a failed acknowledgement.
      await lock.release().catch(() => undefined)
    }
  }

  /**
   * An unresolved local-first publication attempt must be settled in
   * local-first mode, whose reconciliation checks the recorded candidate and
   * expected upstream; sync publication never clears or bypasses it.
   */
  async #assertNoPublicationAttempt(): Promise<void> {
    if ((await this.#resolveRef(this.#syncRefs.inFlight)) !== null) {
      throw new NativeGitModeConflictError(
        `native Git cache ${this.#cacheDir} holds an unresolved local-first publication attempt on ${this.#branch} in ${this.#syncRefs.inFlight}; reopen it with publication "localFirst" to settle it`,
      )
    }
  }

  #unpublishedLocalCommits(): NativeGitModeConflictError {
    return new NativeGitModeConflictError(
      `native Git cache ${this.#cacheDir} holds local-first commits on ${this.#branch} that are not published upstream; reopen it with publication "localFirst"`,
    )
  }

  /**
   * Best-effort cache bookkeeping after a confirmed push. The remote ref already
   * points at `commit` and the pinned tree has advanced, so a failure here must
   * not reject the publication; the next fetch refreshes the tracking ref.
   */
  async #recordPublished(commit: string): Promise<void> {
    await runGitAllowFailure(
      ["--git-dir", this.#cacheDir, "update-ref", this.#trackingRef(), commit],
      { gitBinary: this.#gitBinary },
    ).catch(() => undefined)
  }

  async #assertManifestSequence(
    base: PinnedTree | null,
    expectedSequence: number | null,
  ): Promise<void> {
    const payload = await this.#readNullable(base, `${this.#prefix}/manifest.json`)
    const currentSequence = payload === null ? null : parsePlaintextManifest(payload).sequence
    if (currentSequence === null && expectedSequence === 0) {
      return
    }
    if (currentSequence !== expectedSequence) {
      throw new GitDbStorageError(
        `manifest compare-and-swap failed: expected sequence ${expectedSequence}, got ${currentSequence}`,
      )
    }
  }

  async #pinnedTree(): Promise<PinnedTree | null> {
    return this.#pinned === undefined ? await this.#load() : this.#pinned
  }

  async #load(): Promise<PinnedTree | null> {
    await this.#ensureCache()
    const commit = this.#mode === "localFirst" ? await this.#localTip() : await this.#syncTip()
    this.#pinned = commit === null ? null : await this.#listTree(commit)
    return this.#pinned
  }

  /**
   * Fetches the remote ref. Before the first sync read of an instance, refuses
   * a cache whose local committed ref holds commits that are not in the
   * confirmed upstream history, and retires a local ref that holds none, so
   * switching a cache back to sync publication never strands local work.
   */
  async #syncTip(): Promise<string | null> {
    const upstream = await this.#fetch()
    if (this.#modeChecked) {
      return upstream
    }
    const local = await this.#resolveRef(this.#localRef())
    await this.#assertNoPublicationAttempt()
    if (local !== null) {
      if (upstream === null || !(await this.#isAncestor(local, upstream))) {
        throw this.#unpublishedLocalCommits()
      }
      await this.#git(["update-ref", "-d", this.#localRef(), local])
    }
    this.#modeChecked = true
    return upstream
  }

  /**
   * The local committed tip. A cache without one starts from the confirmed
   * upstream revision (one fetch); the local ref is created from it only if
   * still absent, so a concurrent handle's first commit is never replaced.
   */
  async #localTip(): Promise<string | null> {
    const local = await this.#resolveRef(this.#localRef())
    if (local !== null) {
      return local
    }
    const upstream = await this.#fetch()
    if (upstream === null) {
      return null
    }
    const seeded = await runGitAllowFailure(
      [
        ...LOCAL_WRITE_CONFIG,
        "--git-dir",
        this.#cacheDir,
        "update-ref",
        this.#localRef(),
        upstream,
        "0".repeat(upstream.length),
      ],
      { gitBinary: this.#gitBinary },
    )
    if (seeded.exitCode === 0) {
      return upstream
    }
    const winner = await this.#resolveRef(this.#localRef())
    if (winner === null) {
      if (isRefLockContention(seeded.stderr)) {
        throw new NativeGitLocalRefConflictError(
          `native Git could not create ${this.#localRef()} because another writer on this cache holds its lock (for example a synchronous publication in progress); reopen the database`,
        )
      }
      throw new GitDbStorageError(
        `native Git could not create the local committed ref for ${this.#branch}: ${seeded.stderr.trim()}`,
      )
    }
    return winner
  }

  async #isAncestor(commit: string, descendant: string): Promise<boolean> {
    const result = await runGitAllowFailure(
      ["--git-dir", this.#cacheDir, "merge-base", "--is-ancestor", commit, descendant],
      { gitBinary: this.#gitBinary },
    )
    if (result.exitCode > 1) {
      throw new GitDbStorageError(
        `native Git could not compare ${commit} with ${descendant}: ${result.stderr.trim()}`,
      )
    }
    return result.exitCode === 0
  }

  async #ensureCache(): Promise<void> {
    this.#cacheReady ??= this.#initCache()
    await this.#cacheReady
  }

  async #initCache(): Promise<void> {
    if (await isMissingOrEmptyDirectory(this.#cacheDir)) {
      await this.#git(["init", "--bare", "--quiet", "--", this.#cacheDir], false)
      return
    }
    // An existing path is only reused when it is itself a bare repository, so a
    // working repository (or its .git directory) is never converted or written.
    const isBare = await runGitAllowFailure(
      ["--git-dir", this.#cacheDir, "rev-parse", "--is-bare-repository"],
      { gitBinary: this.#gitBinary },
    )
    if (isBare.exitCode !== 0 || isBare.stdout.toString("utf8").trim() !== "true") {
      throw new GitDbStorageError(
        `native Git cacheDir ${this.#cacheDir} must be a bare Git repository or an empty directory`,
      )
    }
  }

  async #fetch(): Promise<string | null> {
    if (this.#fetches === null) {
      await this.#fetchRef()
      return await this.#resolveRef(this.#upstreamRef())
    }
    return await this.#fetchWithDiagnostics(this.#fetches)
  }

  async #fetchWithDiagnostics(fetches: NativeGitFetchEvidence[]): Promise<string | null> {
    const previousCommit = await this.#resolveRef(this.#upstreamRef())
    const cachedObjectsBefore = await this.#countCachedObjects()
    const traceDir = await mkdtemp(join(tmpdir(), "gitdb-native-fetch-"))
    const packTrace = join(traceDir, "received.pack")
    try {
      // Git copies the pack exactly as received from the transport into this file.
      await this.#fetchRef({ GIT_TRACE_PACKFILE: packTrace })
      const received = await receivedPackStats(packTrace)
      const commit = await this.#resolveRef(this.#upstreamRef())
      fetches.push({
        cachedObjectsAfter: await this.#countCachedObjects(),
        cachedObjectsBefore,
        commit,
        previousCommit,
        receivedObjects: received.objects,
        receivedPackBytes: received.bytes,
      })
      return commit
    } finally {
      await rm(traceDir, { force: true, recursive: true })
    }
  }

  async #fetchRef(env: NodeJS.ProcessEnv = {}): Promise<void> {
    const result = await runGitAllowFailure(
      [
        "--git-dir",
        this.#cacheDir,
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "--quiet",
        "--",
        this.#remote,
        `+refs/heads/${this.#branch}:${this.#upstreamRef()}`,
      ],
      { env, gitBinary: this.#gitBinary },
    )
    if (result.exitCode !== 0) {
      if (!/couldn't find remote ref/i.test(result.stderr)) {
        throw new GitDbStorageError(
          `native Git fetch of ${this.#branch} failed: ${redactCredentials(result.stderr.trim())}`,
        )
      }
      await this.#git(["update-ref", "-d", this.#upstreamRef()])
    }
  }

  async #listTree(commit: string): Promise<PinnedTree> {
    const { stdout } = await this.#git([
      "ls-tree",
      "-r",
      "-z",
      "--full-tree",
      commit,
      "--",
      this.#prefix,
    ])
    const blobs = new Map<string, string>()
    for (const record of stdout.toString("utf8").split("\0")) {
      const match = /^\d+ blob ([0-9a-f]+)\t(.+)$/s.exec(record)
      if (match?.[1] !== undefined && match[2] !== undefined) {
        blobs.set(match[2], match[1])
      }
    }
    return { blobs, commit }
  }

  async #readNullable(tree: PinnedTree | null, path: string): Promise<string | null> {
    const blob = tree?.blobs.get(path)
    if (blob === undefined) {
      return null
    }
    return (await this.#git(["cat-file", "blob", blob])).stdout.toString("utf8")
  }

  async #resolveRef(ref: string): Promise<string | null> {
    const result = await runGitAllowFailure(
      ["--git-dir", this.#cacheDir, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
      { gitBinary: this.#gitBinary },
    )
    return result.exitCode === 0 ? result.stdout.toString("utf8").trim() : null
  }

  async #countCachedObjects(): Promise<number> {
    const { stdout } = await this.#git(["count-objects", "-v"])
    let total = 0
    for (const line of stdout.toString("utf8").split("\n")) {
      const [key, value] = line.split(": ")
      if (key === "count" || key === "in-pack") {
        total += Number.parseInt(value ?? "0", 10)
      }
    }
    return total
  }

  #trackingRef(): string {
    return `${TRACKING_REF_NAMESPACE}/${this.#branch}`
  }

  #localRef(): string {
    return this.localCommittedRef
  }

  /**
   * Where fetches record the confirmed upstream revision. Sync publication
   * keeps the Phase 1 tracking ref. Local-first keeps it beside the local
   * committed ref, scoped to the same remote, so a fetch of another remote
   * through a shared cache never changes what this database was seeded from.
   */
  #upstreamRef(): string {
    return this.#mode === "localFirst" ? this.#syncRefs.upstream : this.#trackingRef()
  }

  #gitRunnerProcess(config: readonly string[]) {
    return { args: [...config, "--git-dir", this.#cacheDir], gitBinary: this.#gitBinary }
  }

  #gitRunner(config: readonly string[] = []) {
    return async (
      args: readonly string[],
      options: { readonly env?: NodeJS.ProcessEnv; readonly input?: string } = {},
    ) =>
      await runGitAllowFailure([...config, "--git-dir", this.#cacheDir, ...args], {
        ...options,
        gitBinary: this.#gitBinary,
      })
  }

  async #git(args: readonly string[], inCache = true): Promise<{ readonly stdout: Buffer }> {
    return await runGit(inCache ? ["--git-dir", this.#cacheDir, ...args] : args, {
      gitBinary: this.#gitBinary,
    })
  }
}

function tableNames(tree: PinnedTree | null, prefix: string): readonly string[] {
  if (tree === null) {
    return []
  }
  const names = new Set<string>()
  for (const path of tree.blobs.keys()) {
    const [name, ...rest] = path.slice(prefix.length + 1).split("/")
    if (name !== undefined && name !== "log" && rest.length > 0) {
      names.add(name)
    }
  }
  return [...names].sort()
}

async function isMissingOrEmptyDirectory(path: string): Promise<boolean> {
  try {
    const info = await stat(path)
    return info.isDirectory() && (await readdir(path)).length === 0
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return true
    }
    throw error
  }
}

const PACK_HEADER_BYTES = 12

/**
 * Reads the object count from the header of the pack Git received over the
 * transport and its size from the file system, without loading the pack.
 */
async function receivedPackStats(
  path: string,
): Promise<{ readonly bytes: number; readonly objects: number }> {
  let file: Awaited<ReturnType<typeof open>>
  try {
    file = await open(path, "r")
  } catch {
    return { bytes: 0, objects: 0 }
  }
  try {
    const { size } = await file.stat()
    if (size === 0) {
      return { bytes: 0, objects: 0 }
    }
    const header = Buffer.alloc(PACK_HEADER_BYTES)
    const { bytesRead } = await file.read(header, 0, PACK_HEADER_BYTES, 0)
    if (bytesRead < PACK_HEADER_BYTES || header.toString("latin1", 0, 4) !== "PACK") {
      throw new GitDbStorageError("native Git fetch received an unrecognized pack stream")
    }
    return { bytes: size, objects: header.readUInt32BE(8) }
  } finally {
    await file.close()
  }
}

function validatePublicationMode(mode: string): NativeGitPublicationMode {
  if (mode !== "sync" && mode !== "localFirst") {
    throw new ConfigError(
      `native Git publication must be "sync" or "localFirst", got ${JSON.stringify(mode)}`,
    )
  }
  return mode
}

function identityEnv(identity: NativeGitIdentity | undefined): NodeJS.ProcessEnv {
  if (identity === undefined) {
    return {}
  }
  const { email, name } = validateIdentity(identity)
  return {
    GIT_AUTHOR_EMAIL: email,
    GIT_AUTHOR_NAME: name,
    GIT_COMMITTER_EMAIL: email,
    GIT_COMMITTER_NAME: name,
  }
}
