import { mkdtemp, open, readdir, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GitDbStorageError } from "../errors.js"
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
  resolveCacheDir,
  validateBranch,
  validateGitBinary,
  validateIdentity,
  validatePageSize,
  validatePrefix,
  validateRemote,
} from "./native-git-config.js"
import {
  type NativeGitTreeEntry,
  pushWithLease,
  writeCandidateCommit,
} from "./native-git-publication.js"

export type { NativeGitIdentity } from "./native-git-config.js"
export {
  NativeGitPublicationRejectedError,
  NativeGitPublicationUncertainError,
  NativeGitRefConflictError,
} from "./native-git-publication.js"

const DEFAULT_BRANCH = "main"
const DEFAULT_PREFIX = "gitdb/v1"
const TRACKING_REF_NAMESPACE = "refs/gitdb/remotes"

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
 */
export class NativeGitPlaintextStore implements GitDbStoreV2 {
  readonly capabilities = storeCapabilities({
    remote: true,
    treeCommits: true,
    visibleSnapshots: true,
  })
  readonly #branch: string
  readonly #cacheDir: string
  readonly #commitEnv: NodeJS.ProcessEnv
  readonly #gitBinary: string
  readonly #pageSizeBytes: number
  readonly #prefix: string
  readonly #remote: string
  readonly #fetches: NativeGitFetchEvidence[] | null
  #cacheReady: Promise<void> | undefined
  #pinned: PinnedTree | null | undefined
  #publications: Promise<unknown> = Promise.resolve()

  constructor(config: NativeGitPlaintextStoreConfig) {
    this.#branch = validateBranch(config.branch ?? DEFAULT_BRANCH)
    this.#cacheDir = resolveCacheDir(config.cacheDir)
    this.#gitBinary = validateGitBinary(config.gitBinary ?? "git")
    this.#prefix = validatePrefix(config.prefix ?? DEFAULT_PREFIX)
    this.#remote = validateRemote(config.remote)
    this.#pageSizeBytes = validatePageSize(
      config.visibleSnapshotPageSizeBytes ?? DEFAULT_VISIBLE_SNAPSHOT_PAGE_SIZE_BYTES,
    )
    this.#commitEnv = identityEnv(config.identity)
    this.#fetches = config.transferDiagnostics === true ? [] : null
  }

  /**
   * Transfer evidence for each fetch this store instance ran, oldest first.
   * Always empty unless the store was created with `transferDiagnostics: true`.
   */
  fetchEvidence(): readonly NativeGitFetchEvidence[] {
    return this.#fetches === null ? [] : [...this.#fetches]
  }

  /** Fetches the database ref and pins its commit for subsequent reads. */
  async readManifest(): Promise<GitDbManifest | null> {
    const tree = await this.#sync()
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
      message: "gitdb sync plaintext manifest",
    }))
  }

  async appendMutation(mutation: PersistedMutation): Promise<SegmentId> {
    const id = segmentIdForSequence(mutation.sequence)
    await this.#publish(async () => ({
      entries: [this.#entry(`log/${id}.json`, mutation)],
      message: "gitdb sync plaintext segment",
    }))
    return id
  }

  /**
   * Publishes the batch's journal segments and manifest in one commit. With
   * `compareAndSwap`, the manifest sequence is compared at the same ref commit
   * the candidate is built on, and the push is conditioned on that commit.
   */
  async commitBatch(batch: GitDbCommitBatch): Promise<GitDbCommitResult> {
    const segments = batch.mutations.map((mutation) => segmentIdForSequence(mutation.sequence))
    await this.#publish(async (base) => {
      if (batch.compareAndSwap !== undefined) {
        await this.#assertManifestSequence(base, batch.compareAndSwap.expectedSequence)
      }
      return {
        entries: [
          ...batch.mutations.map((mutation, index) =>
            this.#entry(`log/${segments[index]}.json`, mutation),
          ),
          this.#entry("manifest.json", batch.manifest),
        ],
        message: `gitdb sync plaintext batch ${batch.manifest.sequence}`,
      }
    })
    return { manifest: batch.manifest, segments }
  }

  async writeVisibleSnapshot(snapshot: VisibleDatabaseSnapshot): Promise<void> {
    await this.#publish(async () => ({
      entries: githubVisibleSnapshotEntries(this.#prefix, snapshot, this.#pageSizeBytes),
      message: `gitdb sync plaintext snapshot ${snapshot.sequence ?? "latest"}`,
    }))
  }

  #entry(path: string, value: unknown): NativeGitTreeEntry {
    return { content: stringifyPlaintext(value), path: `${this.#prefix}/${path}` }
  }

  /**
   * Serializes publications from this store instance. The base is the pinned
   * commit (fetched only if this store has not read the ref yet). Once the push
   * is confirmed the pinned tree advances to the published commit, and local
   * tracking-ref bookkeeping afterwards cannot fail the publication. On any
   * failure before or during the push it stays on the base, so later
   * publications remain conditioned on that ref state.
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
      const commit = await writeCandidateCommit(this.#gitRunner(), {
        base: base?.commit ?? null,
        entries,
        env: this.#commitEnv,
        message,
      })
      // The next readable tree is prepared before the push, so a confirmed push
      // can advance in-memory state without any further fallible step.
      const next = await this.#listTree(commit)
      await pushWithLease(this.#gitRunner(), {
        branch: this.#branch,
        commit,
        expected: base?.commit ?? null,
        remote: this.#remote,
      })
      this.#pinned = next
      await this.#recordPublished(commit)
    }
    const queued = this.#publications.then(run, run)
    this.#publications = queued.catch(() => undefined)
    await queued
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
    return this.#pinned === undefined ? await this.#sync() : this.#pinned
  }

  async #sync(): Promise<PinnedTree | null> {
    await this.#ensureCache()
    const commit = await this.#fetch()
    this.#pinned = commit === null ? null : await this.#listTree(commit)
    return this.#pinned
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
      return await this.#resolveTrackingRef()
    }
    return await this.#fetchWithDiagnostics(this.#fetches)
  }

  async #fetchWithDiagnostics(fetches: NativeGitFetchEvidence[]): Promise<string | null> {
    const previousCommit = await this.#resolveTrackingRef()
    const cachedObjectsBefore = await this.#countCachedObjects()
    const traceDir = await mkdtemp(join(tmpdir(), "gitdb-native-fetch-"))
    const packTrace = join(traceDir, "received.pack")
    try {
      // Git copies the pack exactly as received from the transport into this file.
      await this.#fetchRef({ GIT_TRACE_PACKFILE: packTrace })
      const received = await receivedPackStats(packTrace)
      const commit = await this.#resolveTrackingRef()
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
        `+refs/heads/${this.#branch}:${this.#trackingRef()}`,
      ],
      { env, gitBinary: this.#gitBinary },
    )
    if (result.exitCode !== 0) {
      if (!/couldn't find remote ref/i.test(result.stderr)) {
        throw new GitDbStorageError(
          `native Git fetch of ${this.#branch} failed: ${redactCredentials(result.stderr.trim())}`,
        )
      }
      await this.#git(["update-ref", "-d", this.#trackingRef()])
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

  async #resolveTrackingRef(): Promise<string | null> {
    const result = await runGitAllowFailure(
      ["--git-dir", this.#cacheDir, "rev-parse", "--verify", "--quiet", this.#trackingRef()],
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

  #gitRunner() {
    return async (
      args: readonly string[],
      options: { readonly env?: NodeJS.ProcessEnv; readonly input?: string } = {},
    ) =>
      await runGitAllowFailure(["--git-dir", this.#cacheDir, ...args], {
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
