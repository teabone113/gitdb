import { mkdtemp, open, readdir, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GitDbStorageError } from "../errors.js"
import { readGitHubVisibleSnapshot } from "../github/github-visible-snapshot.js"
import { parsePlaintextManifest, parsePlaintextMutation } from "../storage/plaintext-codec.js"
import { type GitDbStore, storeCapabilities } from "../storage/store.js"
import type {
  GitDbManifest,
  PersistedMutation,
  SegmentId,
  VisibleDatabaseSnapshot,
} from "../types.js"
import { runGit, runGitAllowFailure } from "./git-cli.js"

const DEFAULT_BRANCH = "main"
const DEFAULT_PREFIX = "gitdb/v1"
const TRACKING_REF_NAMESPACE = "refs/gitdb/remotes"

export type NativeGitPlaintextStoreConfig = {
  /** Persistent bare Git cache for this database ref. No working tree is created. */
  readonly cacheDir: string
  /** Any URL `git fetch` accepts, such as `https://…`, `ssh://…` or `file://…`. */
  readonly remote: string
  readonly branch?: string
  readonly gitBinary?: string
  readonly prefix?: string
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
 * Node-only read adapter for a plaintext GitDB database stored on a Git ref.
 *
 * It fetches the database ref into a persistent bare cache with native Git and
 * reads the same manifest, journal and visible snapshot layout that
 * `GitHubPlaintextStore` writes. Publication is not implemented yet, so every
 * write operation rejects and visible snapshots are restored but never written.
 */
export class NativeGitPlaintextStore implements GitDbStore {
  readonly capabilities = storeCapabilities({ remote: true })
  readonly #branch: string
  readonly #cacheDir: string
  readonly #gitBinary: string
  readonly #prefix: string
  readonly #remote: string
  readonly #fetches: NativeGitFetchEvidence[] | null
  #cacheReady: Promise<void> | undefined
  #pinned: PinnedTree | null | undefined

  constructor(config: NativeGitPlaintextStoreConfig) {
    this.#branch = config.branch ?? DEFAULT_BRANCH
    this.#cacheDir = config.cacheDir
    this.#gitBinary = config.gitBinary ?? "git"
    this.#prefix = config.prefix ?? DEFAULT_PREFIX
    this.#remote = config.remote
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
    const mutations: PersistedMutation[] = []
    for (const segment of segments) {
      const payload = await this.#readNullable(tree, `${this.#prefix}/log/${segment}.json`)
      if (payload === null) {
        throw new GitDbStorageError(`missing native Git plaintext mutation segment ${segment}`)
      }
      mutations.push(parsePlaintextMutation(payload))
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

  async writeManifest(): Promise<void> {
    throw unsupportedWrite("writeManifest")
  }

  async appendMutation(): Promise<SegmentId> {
    throw unsupportedWrite("appendMutation")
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
      await this.#git(["init", "--bare", "--quiet", this.#cacheDir], false)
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
        this.#remote,
        `+refs/heads/${this.#branch}:${this.#trackingRef()}`,
      ],
      { env, gitBinary: this.#gitBinary },
    )
    if (result.exitCode !== 0) {
      if (!/couldn't find remote ref/i.test(result.stderr)) {
        throw new GitDbStorageError(
          `native Git fetch of ${this.#branch} failed: ${result.stderr.trim()}`,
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

function unsupportedWrite(operation: string): GitDbStorageError {
  return new GitDbStorageError(
    `NativeGitPlaintextStore is read-only: ${operation} is not supported until native publication lands`,
  )
}
