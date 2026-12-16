import { createHash } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ConfigError, GitDbStorageError } from "../errors.js"
import { redactCredentials } from "./native-git-config.js"
import { canonicalGitHubEndpoint, gitHubRoutingProblem } from "./native-git-github-atomic.js"
import {
  NativeGitProviderRefusedError,
  NativeGitPublicationUncertainError,
  NativeGitRefConflictError,
  type NativeGitRunner,
  providerRefusalReason,
} from "./native-git-publication.js"
import { resolveRemoteRepository } from "./native-git-remote-identity.js"

const DEFAULT_API_BASE_URL = "https://api.github.com"
const GITHUB_API_VERSION = "2022-11-28"
const ZERO_OID = "0000000000000000000000000000000000000000"
const SHA1_HEX = /^[0-9a-f]{40}$/

const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_MAX_DELTA_COMMITS = 4
const DEFAULT_MAX_DELTA_BLOBS = 16
const DEFAULT_MAX_DELTA_BYTES = 256 * 1024
const DEFAULT_MAX_PUBLISH_BLOBS = 64
const DEFAULT_MAX_PUBLISH_BYTES = 512 * 1024

/**
 * Opt-in pooled GitHub API transport for `remoteAuthoritative` native-Git
 * stores (#65). Keeps ordinary native and non-GitHub stores untouched.
 *
 * - Refresh: uses pooled authenticated conditional GET (`If-None-Match`) on
 *   the exact ref, binding each ETag to `(apiBaseUrl, canonicalRepo, fullRef,
 *   authFingerprint, oid)`. A `304 Not Modified` can only confirm the saved
 *   OID; it never bypasses pending, group, history, or `target` checks. When
 *   the tip advances by a small contiguous tail, an optional bounded REST
 *   delta import materializes and SHA-verifies the exact blobs, tree, and
 *   commit locally before handing off to the store's normal history checks,
 *   falling back to validated `git fetch` on any mismatch or limit.
 * - Publication: REST `PATCH /git/refs` with `force: false` checks
 *   fast-forward ancestry rather than an exact lease and is never used.
 *   GraphQL `updateRefs` (`publish: "graphqlUpdateRefs"`) is disabled by
 *   default (`publish: "disabled"`) because live probing on GitHub showed
 *   opaque internal server errors on `beforeOid` mismatches, making lease
 *   conflicts indistinguishable from uncertain server failures. When
 *   explicitly enabled, it verifies identical tree and commit OIDs against
 *   locally staged objects before touching the ref, falls back to `git push`
 *   only before `updateRefs` may have been sent, and never resubmits after
 *   uncertainty.
 */
export type NativeGitGitHubTransportConfig = {
  /**
   * GitHub token (or async/sync provider) scoped to this store's repository.
   * Never logged, persisted in refs, or included in error messages.
   */
  readonly token: string | (() => Promise<string> | string)
  /**
   * Override the GitHub REST API origin (default `https://api.github.com`).
   * Used for GitHub Enterprise Server or hermetic local API tests.
   */
  readonly apiBaseUrl?: string
  /**
   * Explicit `{ owner, repo }` target; allowed ONLY when `apiBaseUrl` is set
   * (for hermetic local-bare + local-HTTP test harnesses). Rejected with
   * `ConfigError` against default `https://api.github.com`, where repository
   * identity is always derived from the verified canonical GitHub remote URL.
   */
  readonly repository?: {
    readonly owner: string
    readonly repo: string
  }
  /**
   * Custom `fetch` implementation (default `globalThis.fetch`, which pools
   * HTTP keep-alive connections in Node).
   */
  readonly fetch?: typeof globalThis.fetch
  /**
   * Enable bounded validated REST delta import when conditional GET observes a
   * small contiguous advance (default `true`).
   */
  readonly deltaImport?: boolean
  /** Maximum commits to walk in one bounded delta import (default `4`). */
  readonly maxDeltaCommits?: number
  /** Maximum changed blobs to fetch in one bounded delta import (default `16`). */
  readonly maxDeltaBlobs?: number
  /** Maximum total blob bytes in one bounded delta import (default `262144`). */
  readonly maxDeltaBytes?: number
  /**
   * Single-ref publication mode:
   * - `"disabled"` (default): always use native `git push --force-with-lease`.
   * - `"graphqlUpdateRefs"`: opt-in exact-lease publication via REST
   *   `createTree` + `createCommit` (verified against local OIDs) and GraphQL
   *   `updateRefs` with explicit `beforeOid` and `afterOid`.
   */
  readonly publish?: "disabled" | "graphqlUpdateRefs"
  /** Request timeout in milliseconds (default `15_000`). */
  readonly timeoutMs?: number
}

/** Counters for observing real API usage vs fallback without misrepresenting fallbacks as API hits. */
export type NativeGitGitHubTransportStats = {
  readonly refChecks: number
  readonly refNotModified: number
  readonly refChanged: number
  readonly refFallbacks: number
  readonly deltaImportsSucceeded: number
  readonly deltaImportsFallback: number
  readonly apiPublishesSucceeded: number
  readonly apiPublishesFallbackBeforeSend: number
  readonly apiPublishesUncertain: number
  readonly apiPublishesConflict: number
  readonly apiPublishesRejected: number
  readonly restRequests: number
  readonly graphqlRequests: number
  readonly lastRateLimitRemaining: number | null
}

type MutableStats = {
  -readonly [K in keyof NativeGitGitHubTransportStats]: NativeGitGitHubTransportStats[K]
}

type ResolvedTarget = {
  readonly apiBaseUrl: string
  readonly canonicalRepo: string
  readonly graphqlUrl: string
  readonly owner: string
  readonly repo: string
}

type ValidatorEntry = {
  readonly etag: string
  readonly oid: string
}

export type GitHubRefCheckResult =
  | { readonly status: "notModified"; readonly oid: string }
  | { readonly status: "ok"; readonly oid: string }
  | { readonly status: "fallback"; readonly reason: string }

export type GitHubDeltaImportResult =
  | { readonly status: "imported"; readonly oid: string }
  | { readonly status: "fallback"; readonly reason: string }

export type GitHubPublishResult =
  | { readonly status: "published" }
  | { readonly status: "fallbackBeforeSend"; readonly reason: string }

type ParsedCommitHeader = {
  readonly tree: string
  readonly parents: readonly string[]
  readonly authorName: string
  readonly authorEmail: string
  readonly authorDateIso: string
  readonly committerName: string
  readonly committerEmail: string
  readonly committerDateIso: string
  readonly message: string
}

/** Validates user-supplied `githubTransport` config eagerly in the store constructor. */
export function validateGitHubTransportConfig(
  config: NativeGitGitHubTransportConfig,
): NativeGitGitHubTransportConfig {
  if (typeof config.token !== "string" && typeof config.token !== "function") {
    throw new ConfigError("native Git githubTransport.token must be a non-empty string or function")
  }
  if (typeof config.token === "string" && config.token.trim().length === 0) {
    throw new ConfigError("native Git githubTransport.token must be a non-empty string")
  }
  if (config.apiBaseUrl !== undefined) {
    let parsed: URL
    try {
      parsed = new URL(config.apiBaseUrl)
    } catch {
      throw new ConfigError("native Git githubTransport.apiBaseUrl must be a valid http(s) URL")
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new ConfigError("native Git githubTransport.apiBaseUrl must use http or https")
    }
    if (parsed.username !== "" || parsed.password !== "") {
      throw new ConfigError("native Git githubTransport.apiBaseUrl must not embed credentials")
    }
  }
  if (config.repository !== undefined) {
    if (config.apiBaseUrl === undefined) {
      throw new ConfigError(
        "native Git githubTransport.repository is only allowed when apiBaseUrl is explicitly set; for github.com, repository identity is always derived from the verified remote URL",
      )
    }
    if (
      config.repository.owner.trim().length === 0 ||
      config.repository.repo.trim().length === 0 ||
      /[/?#\\]/.test(config.repository.owner) ||
      /[/?#\\]/.test(config.repository.repo)
    ) {
      throw new ConfigError(
        "native Git githubTransport.repository owner and repo must be non-empty path segments",
      )
    }
  }
  if (
    config.publish !== undefined &&
    config.publish !== "disabled" &&
    config.publish !== "graphqlUpdateRefs"
  ) {
    throw new ConfigError(
      'native Git githubTransport.publish must be "disabled" or "graphqlUpdateRefs"',
    )
  }
  for (const [name, value] of [
    ["maxDeltaCommits", config.maxDeltaCommits],
    ["maxDeltaBlobs", config.maxDeltaBlobs],
    ["maxDeltaBytes", config.maxDeltaBytes],
    ["timeoutMs", config.timeoutMs],
  ] as const) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
      throw new ConfigError(`native Git githubTransport.${name} must be a positive integer`)
    }
  }
  return config
}

/**
 * Pooled GitHub API transport bound to one `NativeGitPlaintextStore`.
 */
export class NativeGitGitHubTransport {
  readonly #config: NativeGitGitHubTransportConfig
  readonly #cacheDir: string
  readonly #gitBinary: string
  readonly #remote: string
  readonly #ref: string
  readonly #fetchImpl: typeof globalThis.fetch
  readonly #validators = new Map<string, ValidatorEntry>()
  readonly #repositoryIds = new Map<string, string>()
  readonly #stats: MutableStats = {
    apiPublishesConflict: 0,
    apiPublishesFallbackBeforeSend: 0,
    apiPublishesRejected: 0,
    apiPublishesSucceeded: 0,
    apiPublishesUncertain: 0,
    deltaImportsFallback: 0,
    deltaImportsSucceeded: 0,
    graphqlRequests: 0,
    lastRateLimitRemaining: null,
    refChanged: 0,
    refChecks: 0,
    refFallbacks: 0,
    refNotModified: 0,
    restRequests: 0,
  }

  constructor(input: {
    readonly cacheDir: string
    readonly config: NativeGitGitHubTransportConfig
    readonly gitBinary: string
    readonly ref: string
    readonly remote: string
  }) {
    this.#config = validateGitHubTransportConfig(input.config)
    this.#cacheDir = input.cacheDir
    this.#gitBinary = input.gitBinary
    this.#remote = input.remote
    this.#ref = input.ref
    this.#fetchImpl = input.config.fetch ?? globalThis.fetch
  }

  get publishEnabled(): boolean {
    return this.#config.publish === "graphqlUpdateRefs"
  }

  get deltaImportEnabled(): boolean {
    return this.#config.deltaImport !== false
  }

  stats(): NativeGitGitHubTransportStats {
    return { ...this.#stats }
  }

  /** Clears any saved ETag validator for this ref (for example after local publication). */
  invalidateValidators(): void {
    this.#validators.clear()
  }

  /**
   * Conditional GET on the exact ref. Returns `{ status: "notModified", oid }`
   * ONLY when the server returned `304 Not Modified` for a validator bound to
   * `(apiBaseUrl, canonicalRepo, fullRef, authFingerprint, oid)`.
   */
  async checkRef(): Promise<GitHubRefCheckResult> {
    this.#stats.refChecks += 1
    const target = await this.#resolveTarget()
    if (target === null) {
      this.#stats.refFallbacks += 1
      return { reason: "remote is not a verified GitHub endpoint", status: "fallback" }
    }
    let token: string
    try {
      token = await this.#resolveToken()
    } catch (error: unknown) {
      this.#stats.refFallbacks += 1
      return {
        reason: error instanceof Error ? redactCredentials(error.message) : "token unavailable",
        status: "fallback",
      }
    }
    const key = this.#validatorKey(target, token)
    const saved = this.#validators.get(key)
    const refPath = encodeRefPath(this.#ref)
    const response = await this.#rest(
      target,
      token,
      "GET",
      `/repos/${target.owner}/${target.repo}/git/ref/${refPath}`,
      undefined,
      saved === undefined ? {} : { "if-none-match": saved.etag },
    )
    if (response.kind === "error") {
      this.#stats.refFallbacks += 1
      return { reason: response.reason, status: "fallback" }
    }
    if (response.status === 304) {
      if (saved === undefined) {
        this.#stats.refFallbacks += 1
        return { reason: "unexpected 304 without saved validator", status: "fallback" }
      }
      this.#stats.refNotModified += 1
      return { oid: saved.oid, status: "notModified" }
    }
    if (response.status === 404) {
      this.#validators.delete(key)
      this.#stats.refFallbacks += 1
      return { reason: "ref not found via API", status: "fallback" }
    }
    if (response.status !== 200) {
      this.#stats.refFallbacks += 1
      return { reason: `HTTP ${response.status}`, status: "fallback" }
    }
    const obj = (response.json as { object?: { sha?: unknown; type?: unknown } } | null)?.object
    const sha = typeof obj?.sha === "string" ? obj.sha : null
    const type = typeof obj?.type === "string" ? obj.type : null
    if (sha === null || !SHA1_HEX.test(sha) || type !== "commit") {
      this.#stats.refFallbacks += 1
      return { reason: "unexpected ref payload", status: "fallback" }
    }
    if (response.etag !== null) {
      this.#validators.set(key, { etag: response.etag, oid: sha })
    }
    if (saved === undefined || saved.oid !== sha) {
      this.#stats.refChanged += 1
    }
    return { oid: sha, status: "ok" }
  }

  /**
   * Bounded, SHA-verified REST delta import for a small contiguous advance from
   * `confirmed` to `targetOid`. Materializes blobs, trees, and commits locally
   * and verifies every locally computed tree and commit SHA equals the remote
   * SHA before succeeding. Any mismatch, limit, or API error falls back cleanly
   * to `git fetch`.
   */
  async importDeltaCommit(input: {
    readonly confirmed: string
    readonly git: NativeGitRunner
    readonly hasLocalCommit: (oid: string) => Promise<boolean>
    readonly targetOid: string
  }): Promise<GitHubDeltaImportResult> {
    if (!this.deltaImportEnabled) {
      this.#stats.deltaImportsFallback += 1
      return { reason: "deltaImport disabled", status: "fallback" }
    }
    const target = await this.#resolveTarget()
    if (target === null) {
      this.#stats.deltaImportsFallback += 1
      return { reason: "remote is not a verified GitHub endpoint", status: "fallback" }
    }
    let token: string
    try {
      token = await this.#resolveToken()
    } catch {
      this.#stats.deltaImportsFallback += 1
      return { reason: "token unavailable", status: "fallback" }
    }
    const maxCommits = this.#config.maxDeltaCommits ?? DEFAULT_MAX_DELTA_COMMITS
    const maxBlobs = this.#config.maxDeltaBlobs ?? DEFAULT_MAX_DELTA_BLOBS
    const maxBytes = this.#config.maxDeltaBytes ?? DEFAULT_MAX_DELTA_BYTES

    type RemoteCommitData = {
      readonly sha: string
      readonly treeSha: string
      readonly parentSha: string
      readonly authorName: string
      readonly authorEmail: string
      readonly authorDate: string
      readonly committerName: string
      readonly committerEmail: string
      readonly committerDate: string
      readonly message: string
      readonly treeEntries?: readonly RemoteTreeEntry[]
    }
    type RemoteTreeEntry = {
      readonly mode: string
      readonly path: string
      readonly sha: string
      readonly size: number
      readonly type: string
    }

    const chain: RemoteCommitData[] = []
    let cursor = input.targetOid
    let baseOid: string | null = null

    for (let step = 0; step < maxCommits; step++) {
      if (await input.hasLocalCommit(cursor)) {
        baseOid = cursor
        break
      }
      // For the tip commit, fetch commit metadata and recursive tree in parallel (1 RTT).
      const commitPromise = this.#rest(
        target,
        token,
        "GET",
        `/repos/${target.owner}/${target.repo}/git/commits/${cursor}`,
      )
      const treePromise =
        step === 0
          ? this.#rest(
              target,
              token,
              "GET",
              `/repos/${target.owner}/${target.repo}/git/trees/${cursor}?recursive=1`,
            )
          : null
      const [commitRes, treeRes] = await Promise.all([commitPromise, treePromise])
      if (commitRes.kind === "error" || commitRes.status !== 200) {
        this.#stats.deltaImportsFallback += 1
        return { reason: `commit ${cursor} fetch failed`, status: "fallback" }
      }
      const parsedCommit = parseRemoteCommit(commitRes.json, cursor)
      if (parsedCommit === null) {
        this.#stats.deltaImportsFallback += 1
        return { reason: `commit ${cursor} unsupported shape`, status: "fallback" }
      }
      let treeEntries: readonly RemoteTreeEntry[] | undefined
      if (treeRes !== null) {
        if (treeRes.kind === "error" || treeRes.status !== 200) {
          this.#stats.deltaImportsFallback += 1
          return { reason: `tree ${cursor} fetch failed`, status: "fallback" }
        }
        const parsedTree = parseRemoteTree(treeRes.json)
        if (parsedTree === null) {
          this.#stats.deltaImportsFallback += 1
          return { reason: `tree ${cursor} truncated or unsupported`, status: "fallback" }
        }
        treeEntries = parsedTree
      }
      chain.push({ ...parsedCommit, ...(treeEntries === undefined ? {} : { treeEntries }) })
      cursor = parsedCommit.parentSha
      if (await input.hasLocalCommit(cursor)) {
        baseOid = cursor
        break
      }
    }

    if (baseOid === null || chain.length === 0) {
      this.#stats.deltaImportsFallback += 1
      return { reason: `advance exceeds maxDeltaCommits (${maxCommits})`, status: "fallback" }
    }

    // Materialize oldest -> newest.
    chain.reverse()
    let totalFetchedBlobs = 0
    let totalFetchedBytes = 0
    let currentBase = baseOid

    const scratch = await mkdtemp(join(tmpdir(), "gitdb-gh-delta-"))
    try {
      for (const remoteCommit of chain) {
        let treeEntries = remoteCommit.treeEntries
        if (treeEntries === undefined) {
          const treeRes = await this.#rest(
            target,
            token,
            "GET",
            `/repos/${target.owner}/${target.repo}/git/trees/${remoteCommit.treeSha}?recursive=1`,
          )
          if (treeRes.kind === "error" || treeRes.status !== 200) {
            this.#stats.deltaImportsFallback += 1
            return { reason: `tree ${remoteCommit.treeSha} fetch failed`, status: "fallback" }
          }
          const parsedTree = parseRemoteTree(treeRes.json)
          if (parsedTree === null) {
            this.#stats.deltaImportsFallback += 1
            return {
              reason: `tree ${remoteCommit.treeSha} truncated or unsupported`,
              status: "fallback",
            }
          }
          treeEntries = parsedTree
        }

        const baseFiles = await listFullTree(input.git, currentBase)
        if (baseFiles === null) {
          this.#stats.deltaImportsFallback += 1
          return { reason: `could not list local base tree ${currentBase}`, status: "fallback" }
        }

        const remoteBlobs = new Map<
          string,
          { readonly mode: string; readonly sha: string; readonly size: number }
        >()
        for (const entry of treeEntries) {
          if (entry.type === "tree") continue
          if (entry.type !== "blob" || (entry.mode !== "100644" && entry.mode !== "100755")) {
            this.#stats.deltaImportsFallback += 1
            return {
              reason: `unsupported tree entry ${entry.type} ${entry.mode}`,
              status: "fallback",
            }
          }
          remoteBlobs.set(entry.path, { mode: entry.mode, sha: entry.sha, size: entry.size })
        }

        const removals: string[] = []
        for (const path of baseFiles.keys()) {
          if (!remoteBlobs.has(path)) removals.push(path)
        }

        const updates: { readonly path: string; readonly mode: string; readonly sha: string }[] = []
        const blobsToFetch = new Map<string, number>()
        for (const [path, info] of remoteBlobs) {
          const existing = baseFiles.get(path)
          if (existing?.sha === info.sha && existing.mode === info.mode) continue
          updates.push({ mode: info.mode, path, sha: info.sha })
          if (!blobsToFetch.has(info.sha)) {
            totalFetchedBlobs += 1
            totalFetchedBytes += info.size
            if (totalFetchedBlobs > maxBlobs || totalFetchedBytes > maxBytes) {
              this.#stats.deltaImportsFallback += 1
              return { reason: "delta exceeds blob or byte budget", status: "fallback" }
            }
            blobsToFetch.set(info.sha, info.size)
          }
        }

        // Fetch unique changed blobs in parallel (1 RTT).
        const fetched = await Promise.all(
          [...blobsToFetch.keys()].map(async (blobSha) => {
            const res = await this.#rest(
              target,
              token,
              "GET",
              `/repos/${target.owner}/${target.repo}/git/blobs/${blobSha}`,
            )
            if (res.kind === "error" || res.status !== 200) return null
            const data = res.json as { content?: unknown; encoding?: unknown; sha?: unknown } | null
            if (
              data?.encoding !== "base64" ||
              typeof data.content !== "string" ||
              data.sha !== blobSha
            ) {
              return null
            }
            return { bytes: Buffer.from(data.content, "base64"), sha: blobSha }
          }),
        )

        const blobFiles: string[] = []
        const expectedShas: string[] = []
        let actualBytes = 0
        for (let i = 0; i < fetched.length; i++) {
          const item = fetched[i]
          if (item === null || item === undefined) {
            this.#stats.deltaImportsFallback += 1
            return { reason: "blob fetch failed", status: "fallback" }
          }
          actualBytes += item.bytes.length
          if (actualBytes > maxBytes) {
            this.#stats.deltaImportsFallback += 1
            return { reason: "decoded blobs exceed byte budget", status: "fallback" }
          }
          const file = join(scratch, `blob-${remoteCommit.sha}-${i}`)
          await writeFile(file, item.bytes)
          blobFiles.push(file)
          expectedShas.push(item.sha)
        }

        if (blobFiles.length > 0) {
          const hashed = await input.git(["hash-object", "-w", "--no-filters", "--stdin-paths"], {
            input: blobFiles.join("\n"),
          })
          if (hashed.exitCode !== 0) {
            this.#stats.deltaImportsFallback += 1
            return { reason: "local hash-object failed", status: "fallback" }
          }
          const writtenShas = hashed.stdout
            .toString("utf8")
            .split("\n")
            .filter((line) => line.length > 0)
          if (
            writtenShas.length !== expectedShas.length ||
            writtenShas.some((sha, index) => sha !== expectedShas[index])
          ) {
            this.#stats.deltaImportsFallback += 1
            return { reason: "written blob SHA mismatch", status: "fallback" }
          }
        }

        const indexEnv = { GIT_INDEX_FILE: join(scratch, `idx-${remoteCommit.sha}`) }
        const readTree = await input.git(["read-tree", currentBase], { env: indexEnv })
        if (readTree.exitCode !== 0) {
          this.#stats.deltaImportsFallback += 1
          return { reason: "local read-tree failed", status: "fallback" }
        }
        if (removals.length > 0 || updates.length > 0) {
          const indexInfo = [
            ...removals.map((path) => `0 ${ZERO_OID}\t${path}\0`),
            ...updates.map((u) => `${u.mode} ${u.sha}\t${u.path}\0`),
          ].join("")
          const updIdx = await input.git(["update-index", "-z", "--index-info"], {
            env: indexEnv,
            input: indexInfo,
          })
          if (updIdx.exitCode !== 0) {
            this.#stats.deltaImportsFallback += 1
            return { reason: "local update-index failed", status: "fallback" }
          }
        }
        const writeTree = await input.git(["write-tree"], { env: indexEnv })
        const writtenTree = writeTree.stdout.toString("utf8").trim()
        if (writeTree.exitCode !== 0 || writtenTree !== remoteCommit.treeSha) {
          this.#stats.deltaImportsFallback += 1
          return { reason: "materialized tree SHA mismatch", status: "fallback" }
        }

        const commitEnv: NodeJS.ProcessEnv = {
          GIT_AUTHOR_DATE: remoteCommit.authorDate,
          GIT_AUTHOR_EMAIL: remoteCommit.authorEmail,
          GIT_AUTHOR_NAME: remoteCommit.authorName,
          GIT_COMMITTER_DATE: remoteCommit.committerDate,
          GIT_COMMITTER_EMAIL: remoteCommit.committerEmail,
          GIT_COMMITTER_NAME: remoteCommit.committerName,
        }
        const commitTree = await input.git(
          ["commit-tree", writtenTree, "-p", currentBase, "-F", "-"],
          { env: commitEnv, input: remoteCommit.message },
        )
        const writtenCommit = commitTree.stdout.toString("utf8").trim()
        if (commitTree.exitCode !== 0 || writtenCommit !== remoteCommit.sha) {
          this.#stats.deltaImportsFallback += 1
          return { reason: "materialized commit SHA mismatch", status: "fallback" }
        }
        currentBase = writtenCommit
      }
      this.#stats.deltaImportsSucceeded += 1
      return { oid: input.targetOid, status: "imported" }
    } finally {
      await rm(scratch, { force: true, recursive: true })
    }
  }

  /**
   * Exact-lease single-ref publication via REST `createTree` + `createCommit`
   * (verifying identical tree and commit OIDs against locally staged objects)
   * followed by GraphQL `updateRefs` with explicit `beforeOid` and `afterOid`.
   *
   * - Before `updateRefs` is sent: any OID mismatch, budget limit, or API
   *   failure returns `{ status: "fallbackBeforeSend" }` so the caller falls
   *   back cleanly to native `git push --force-with-lease`.
   * - Once `updateRefs` may have been sent: NEVER falls back. Throws
   *   `NativeGitRefConflictError` only on an explicit lease-conflict verdict,
   *   `NativeGitProviderRefusedError` only on an explicit provider refusal,
   *   and `NativeGitPublicationUncertainError` on any timeout, transport error,
   *   or opaque GraphQL error (such as GitHub's `"Something went wrong..."`).
   */
  async publishExact(input: {
    readonly commit: string
    readonly expected: string | null
    readonly git: NativeGitRunner
    readonly label: string
  }): Promise<GitHubPublishResult> {
    if (!this.publishEnabled) {
      return { reason: "API publication disabled", status: "fallbackBeforeSend" }
    }
    const target = await this.#resolveTarget()
    if (target === null) {
      this.#stats.apiPublishesFallbackBeforeSend += 1
      return { reason: "remote is not a verified GitHub endpoint", status: "fallbackBeforeSend" }
    }
    let token: string
    try {
      token = await this.#resolveToken()
    } catch {
      this.#stats.apiPublishesFallbackBeforeSend += 1
      return { reason: "token unavailable", status: "fallbackBeforeSend" }
    }

    // 1. Inspect locally staged commit bytes (exact candidate already built & recorded).
    const rawCommitRes = await input.git(["cat-file", "commit", input.commit])
    if (rawCommitRes.exitCode !== 0) {
      this.#stats.apiPublishesFallbackBeforeSend += 1
      return { reason: "could not read local candidate commit", status: "fallbackBeforeSend" }
    }
    const parsed = parseLocalCommitObject(rawCommitRes.stdout.toString("utf8"))
    if (parsed === null) {
      this.#stats.apiPublishesFallbackBeforeSend += 1
      return {
        reason: "local candidate commit has unsupported headers or signature",
        status: "fallbackBeforeSend",
      }
    }
    if (input.expected === null) {
      if (parsed.parents.length !== 0) {
        this.#stats.apiPublishesFallbackBeforeSend += 1
        return { reason: "expected root commit for creation", status: "fallbackBeforeSend" }
      }
    } else if (parsed.parents.length !== 1 || parsed.parents[0] !== input.expected) {
      this.#stats.apiPublishesFallbackBeforeSend += 1
      return { reason: "commit parent does not match expected lease", status: "fallbackBeforeSend" }
    }

    // 2. Compute tree delta & verify size/blob budget before touching GitHub.
    let baseTreeSha: string | null = null
    let deltaEntries: {
      readonly mode: string
      readonly path: string
      readonly content?: string
      readonly sha?: null
    }[]
    if (input.expected !== null) {
      const baseCommitRes = await input.git(["cat-file", "commit", input.expected])
      if (baseCommitRes.exitCode !== 0) {
        this.#stats.apiPublishesFallbackBeforeSend += 1
        return { reason: "could not read local base commit", status: "fallbackBeforeSend" }
      }
      const parsedBase = parseLocalCommitObject(baseCommitRes.stdout.toString("utf8"))
      if (parsedBase === null) {
        this.#stats.apiPublishesFallbackBeforeSend += 1
        return { reason: "could not parse local base commit", status: "fallbackBeforeSend" }
      }
      baseTreeSha = parsedBase.tree
      const diff = await computeTreeDelta(input.git, baseTreeSha, parsed.tree)
      if (diff === null) {
        this.#stats.apiPublishesFallbackBeforeSend += 1
        return {
          reason: "tree delta exceeds budget or has unsupported entry",
          status: "fallbackBeforeSend",
        }
      }
      deltaEntries = diff
    } else {
      const full = await computeFullTreeEntries(input.git, parsed.tree)
      if (full === null) {
        this.#stats.apiPublishesFallbackBeforeSend += 1
        return {
          reason: "initial tree exceeds budget or has unsupported entry",
          status: "fallbackBeforeSend",
        }
      }
      deltaEntries = full
    }

    // 3. Resolve GraphQL repository node_id (cached per repo + auth).
    const repositoryId = await this.#resolveRepositoryId(target, token)
    if (repositoryId === null) {
      this.#stats.apiPublishesFallbackBeforeSend += 1
      return { reason: "could not resolve GitHub repository node_id", status: "fallbackBeforeSend" }
    }

    // 4. Stage tree via REST and verify exact SHA match with local candidate tree.
    const treeBody: Record<string, unknown> = {
      tree: deltaEntries.map((entry) =>
        entry.sha === null
          ? { mode: entry.mode, path: entry.path, sha: null, type: "blob" }
          : { content: entry.content, mode: entry.mode, path: entry.path, type: "blob" },
      ),
    }
    if (baseTreeSha !== null) {
      treeBody["base_tree"] = baseTreeSha
    }
    const ghTree = await this.#rest(
      target,
      token,
      "POST",
      `/repos/${target.owner}/${target.repo}/git/trees`,
      treeBody,
    )
    const ghTreeSha =
      ghTree.kind === "ok" && ghTree.status === 201
        ? (ghTree.json as { sha?: unknown } | null)?.sha
        : null
    if (typeof ghTreeSha !== "string" || ghTreeSha !== parsed.tree) {
      this.#stats.apiPublishesFallbackBeforeSend += 1
      return {
        reason:
          ghTree.kind === "error"
            ? `createTree failed: ${ghTree.reason}`
            : `createTree OID mismatch or HTTP ${ghTree.status}`,
        status: "fallbackBeforeSend",
      }
    }

    // 5. Stage commit via REST and verify exact SHA match with local candidate commit.
    const ghCommit = await this.#rest(
      target,
      token,
      "POST",
      `/repos/${target.owner}/${target.repo}/git/commits`,
      {
        author: {
          date: parsed.authorDateIso,
          email: parsed.authorEmail,
          name: parsed.authorName,
        },
        committer: {
          date: parsed.committerDateIso,
          email: parsed.committerEmail,
          name: parsed.committerName,
        },
        message: parsed.message,
        parents: [...parsed.parents],
        tree: ghTreeSha,
      },
    )
    const ghCommitSha =
      ghCommit.kind === "ok" && ghCommit.status === 201
        ? (ghCommit.json as { sha?: unknown } | null)?.sha
        : null
    if (typeof ghCommitSha !== "string" || ghCommitSha !== input.commit) {
      this.#stats.apiPublishesFallbackBeforeSend += 1
      return {
        reason:
          ghCommit.kind === "error"
            ? `createCommit failed: ${ghCommit.reason}`
            : `createCommit OID mismatch or HTTP ${ghCommit.status}`,
        status: "fallbackBeforeSend",
      }
    }

    // 6. POINT OF NO RETURN: submit exact-lease ref update via GraphQL updateRefs.
    //    NEVER fall back to git push after this point!
    const UPDATE_REFS_MUTATION = `
      mutation UpdateRef($input: UpdateRefsInput!) {
        updateRefs(input: $input) {
          clientMutationId
        }
      }
    `
    const gql = await this.#graphql(target, token, UPDATE_REFS_MUTATION, {
      input: {
        refUpdates: [
          {
            afterOid: input.commit,
            beforeOid: input.expected ?? ZERO_OID,
            force: false,
            name: this.#ref,
          },
        ],
        repositoryId,
      },
    })
    if (gql.kind === "error") {
      this.#stats.apiPublishesUncertain += 1
      throw new NativeGitPublicationUncertainError(
        `GitHub GraphQL updateRefs for ${input.label} had no definite outcome: ${gql.reason}`,
      )
    }
    if (gql.status !== 200 || gql.json === null || typeof gql.json !== "object") {
      this.#stats.apiPublishesUncertain += 1
      throw new NativeGitPublicationUncertainError(
        `GitHub GraphQL updateRefs for ${input.label} returned HTTP ${gql.status}`,
      )
    }
    const payload = gql.json as {
      readonly data?: { readonly updateRefs?: unknown } | null
      readonly errors?: readonly { readonly message?: unknown; readonly type?: unknown }[]
    }
    const errors = Array.isArray(payload.errors) ? payload.errors : []
    if (
      errors.length === 0 &&
      payload.data?.updateRefs !== undefined &&
      payload.data.updateRefs !== null
    ) {
      this.#stats.apiPublishesSucceeded += 1
      this.invalidateValidators()
      return { status: "published" }
    }
    const messages = errors
      .map((entry) => (typeof entry?.message === "string" ? entry.message : ""))
      .filter((msg) => msg.length > 0)
    const combined = redactCredentials(messages.join("; ") || "unknown GraphQL error")

    // Classify ONLY unambiguous structured conflict or provider refusal messages.
    // Opaque internal server errors ("Something went wrong while executing your query")
    // MUST stay uncertain so lost-ACK recovery resolves them safely.
    if (isExplicitLeaseConflictMessage(combined)) {
      this.#stats.apiPublishesConflict += 1
      throw new NativeGitRefConflictError(
        `GitHub GraphQL updateRefs rejected ${input.label} because the remote ref no longer holds ${input.expected ?? "(absent)"}: ${combined}`,
      )
    }
    if (isExplicitProviderRefusalMessage(combined)) {
      this.#stats.apiPublishesRejected += 1
      throw new NativeGitProviderRefusedError(
        `GitHub GraphQL updateRefs refused ${input.label}: ${combined}`,
        { reason: providerRefusalReason(combined), ref: this.#ref },
      )
    }
    this.#stats.apiPublishesUncertain += 1
    throw new NativeGitPublicationUncertainError(
      `GitHub GraphQL updateRefs for ${input.label} returned an inconclusive error: ${combined}`,
    )
  }

  async #resolveTarget(): Promise<ResolvedTarget | null> {
    if (this.#config.apiBaseUrl !== undefined && this.#config.repository !== undefined) {
      const apiBaseUrl = this.#config.apiBaseUrl.replace(/\/+$/, "")
      const owner = this.#config.repository.owner.toLowerCase()
      const repo = this.#config.repository.repo.toLowerCase()
      return {
        apiBaseUrl,
        canonicalRepo: `${apiBaseUrl}/repos/${owner}/${repo}`,
        graphqlUrl: `${apiBaseUrl}/graphql`,
        owner,
        repo,
      }
    }
    const resolved = await resolveRemoteRepository({
      cacheDir: this.#cacheDir,
      gitBinary: this.#gitBinary,
      remote: this.#remote,
    })
    if (resolved.status !== "verified") return null
    const canonical = canonicalGitHubEndpoint(resolved.endpoint)
    if (canonical === null) return null
    const routing = await gitHubRoutingProblem({
      cacheDir: this.#cacheDir,
      canonical,
      gitBinary: this.#gitBinary,
    })
    if (routing !== null) return null
    const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\.git$/.exec(canonical)
    if (match?.[1] === undefined || match[2] === undefined) return null
    const apiBaseUrl = (this.#config.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, "")
    return {
      apiBaseUrl,
      canonicalRepo: canonical,
      graphqlUrl: `${apiBaseUrl}/graphql`,
      owner: match[1],
      repo: match[2],
    }
  }

  async #resolveToken(): Promise<string> {
    const raw =
      typeof this.#config.token === "function" ? await this.#config.token() : this.#config.token
    const token = raw.trim()
    if (token.length === 0) {
      throw new GitDbStorageError("GitHub transport token provider returned an empty token")
    }
    return token
  }

  #validatorKey(target: ResolvedTarget, token: string): string {
    const authFingerprint = createHash("sha256").update(token, "utf8").digest("hex").slice(0, 16)
    return `${target.apiBaseUrl}\0${target.canonicalRepo}\0${this.#ref}\0${authFingerprint}`
  }

  async #resolveRepositoryId(target: ResolvedTarget, token: string): Promise<string | null> {
    const authFingerprint = createHash("sha256").update(token, "utf8").digest("hex").slice(0, 16)
    const cacheKey = `${target.canonicalRepo}\0${authFingerprint}`
    const cached = this.#repositoryIds.get(cacheKey)
    if (cached !== undefined) return cached
    const res = await this.#rest(target, token, "GET", `/repos/${target.owner}/${target.repo}`)
    if (res.kind !== "ok" || res.status !== 200) return null
    const data = res.json as { full_name?: unknown; node_id?: unknown } | null
    if (
      typeof data?.node_id !== "string" ||
      data.node_id.length === 0 ||
      typeof data.full_name !== "string" ||
      data.full_name.toLowerCase() !== `${target.owner}/${target.repo}`
    ) {
      return null
    }
    this.#repositoryIds.set(cacheKey, data.node_id)
    return data.node_id
  }

  async #rest(
    target: ResolvedTarget,
    token: string,
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<
    | {
        readonly kind: "ok"
        readonly status: number
        readonly etag: string | null
        readonly json: unknown
      }
    | { readonly kind: "error"; readonly reason: string }
  > {
    this.#stats.restRequests += 1
    const timeoutMs = this.#config.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref?.()
    try {
      const response = await this.#fetchImpl(`${target.apiBaseUrl}${path}`, {
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          "user-agent": "gitdb-native-transport",
          "x-github-api-version": GITHUB_API_VERSION,
          ...extraHeaders,
        },
        method,
        redirect: "manual",
        signal: controller.signal,
      })
      this.#recordRateLimit(response.headers)
      if (response.status >= 300 && response.status < 400 && response.status !== 304) {
        return { kind: "error", reason: `refused HTTP redirect (${response.status})` }
      }
      if (response.status === 304) {
        return { etag: response.headers.get("etag"), json: null, kind: "ok", status: 304 }
      }
      const text = await response.text()
      let json: unknown = null
      if (text.length > 0) {
        try {
          json = JSON.parse(text)
        } catch {
          json = null
        }
      }
      return { etag: response.headers.get("etag"), json, kind: "ok", status: response.status }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      return { kind: "error", reason: redactCredentials(msg) }
    } finally {
      clearTimeout(timer)
    }
  }

  async #graphql(
    target: ResolvedTarget,
    token: string,
    query: string,
    variables: Record<string, unknown>,
  ): Promise<
    | { readonly kind: "ok"; readonly status: number; readonly json: unknown }
    | { readonly kind: "error"; readonly reason: string }
  > {
    this.#stats.graphqlRequests += 1
    const timeoutMs = this.#config.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref?.()
    try {
      const response = await this.#fetchImpl(target.graphqlUrl, {
        body: JSON.stringify({ query, variables }),
        headers: {
          accept: "application/json",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "user-agent": "gitdb-native-transport",
        },
        method: "POST",
        redirect: "manual",
        signal: controller.signal,
      })
      this.#recordRateLimit(response.headers)
      if (response.status >= 300 && response.status < 400) {
        return { kind: "error", reason: `refused HTTP redirect (${response.status})` }
      }
      const text = await response.text()
      let json: unknown = null
      if (text.length > 0) {
        try {
          json = JSON.parse(text)
        } catch {
          json = null
        }
      }
      return { json, kind: "ok", status: response.status }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      return { kind: "error", reason: redactCredentials(msg) }
    } finally {
      clearTimeout(timer)
    }
  }

  #recordRateLimit(headers: Headers): void {
    const remaining = headers.get("x-ratelimit-remaining")
    if (remaining !== null) {
      const parsed = Number.parseInt(remaining, 10)
      if (Number.isFinite(parsed)) {
        this.#stats.lastRateLimitRemaining = parsed
      }
    }
  }
}

function encodeRefPath(fullRef: string): string {
  const stripped = fullRef.startsWith("refs/") ? fullRef.slice("refs/".length) : fullRef
  return stripped
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/")
}

function parseRemoteCommit(
  json: unknown,
  expectedSha: string,
): {
  readonly sha: string
  readonly treeSha: string
  readonly parentSha: string
  readonly authorName: string
  readonly authorEmail: string
  readonly authorDate: string
  readonly committerName: string
  readonly committerEmail: string
  readonly committerDate: string
  readonly message: string
} | null {
  if (json === null || typeof json !== "object") return null
  const c = json as Record<string, unknown>
  if (c["sha"] !== expectedSha) return null
  const tree = c["tree"] as { sha?: unknown } | undefined
  if (typeof tree?.sha !== "string" || !SHA1_HEX.test(tree.sha)) return null
  const parents = Array.isArray(c["parents"]) ? (c["parents"] as { sha?: unknown }[]) : null
  if (parents === null || parents.length !== 1) return null
  const parentSha = parents[0]?.sha
  if (typeof parentSha !== "string" || !SHA1_HEX.test(parentSha)) return null
  const author = c["author"] as { name?: unknown; email?: unknown; date?: unknown } | undefined
  const committer = c["committer"] as
    | { name?: unknown; email?: unknown; date?: unknown }
    | undefined
  if (
    typeof author?.name !== "string" ||
    typeof author.email !== "string" ||
    typeof author.date !== "string" ||
    typeof committer?.name !== "string" ||
    typeof committer.email !== "string" ||
    typeof committer.date !== "string" ||
    typeof c["message"] !== "string"
  ) {
    return null
  }
  const verification = c["verification"] as { signature?: unknown } | undefined
  if (typeof verification?.signature === "string" && verification.signature.length > 0) {
    return null
  }
  return {
    authorDate: author.date,
    authorEmail: author.email,
    authorName: author.name,
    committerDate: committer.date,
    committerEmail: committer.email,
    committerName: committer.name,
    message: c["message"],
    parentSha,
    sha: expectedSha,
    treeSha: tree.sha,
  }
}

function parseRemoteTree(json: unknown):
  | readonly {
      readonly mode: string
      readonly path: string
      readonly sha: string
      readonly size: number
      readonly type: string
    }[]
  | null {
  if (json === null || typeof json !== "object") return null
  const data = json as { truncated?: unknown; tree?: unknown }
  if (data.truncated === true || !Array.isArray(data.tree)) return null
  const entries: {
    readonly mode: string
    readonly path: string
    readonly sha: string
    readonly size: number
    readonly type: string
  }[] = []
  for (const item of data.tree) {
    if (item === null || typeof item !== "object") return null
    const e = item as Record<string, unknown>
    if (
      typeof e["mode"] !== "string" ||
      typeof e["path"] !== "string" ||
      typeof e["sha"] !== "string" ||
      !SHA1_HEX.test(e["sha"]) ||
      typeof e["type"] !== "string"
    ) {
      return null
    }
    const size = typeof e["size"] === "number" && Number.isFinite(e["size"]) ? e["size"] : 0
    entries.push({ mode: e["mode"], path: e["path"], sha: e["sha"], size, type: e["type"] })
  }
  return entries
}

async function listFullTree(
  git: NativeGitRunner,
  commit: string,
): Promise<Map<string, { readonly mode: string; readonly sha: string }> | null> {
  const res = await git(["ls-tree", "-r", "-z", "--full-tree", commit])
  if (res.exitCode !== 0) return null
  const map = new Map<string, { readonly mode: string; readonly sha: string }>()
  for (const record of res.stdout.toString("utf8").split("\0")) {
    if (record.length === 0) continue
    const match = /^(\d+) blob ([0-9a-f]{40})\t(.+)$/s.exec(record)
    if (match?.[1] !== undefined && match[2] !== undefined && match[3] !== undefined) {
      map.set(match[3], { mode: match[1], sha: match[2] })
    }
  }
  return map
}

/** Parses raw `git cat-file commit <oid>` output into structured fields for exact API replay. */
export function parseLocalCommitObject(raw: string): ParsedCommitHeader | null {
  const split = raw.indexOf("\n\n")
  if (split < 0) return null
  const headerText = raw.slice(0, split)
  const message = raw.slice(split + 2)
  let tree: string | null = null
  const parents: string[] = []
  let author: { name: string; email: string; dateIso: string } | null = null
  let committer: { name: string; email: string; dateIso: string } | null = null
  for (const line of headerText.split("\n")) {
    if (line.startsWith("tree ")) {
      tree = line.slice("tree ".length)
    } else if (line.startsWith("parent ")) {
      parents.push(line.slice("parent ".length))
    } else if (line.startsWith("author ")) {
      author = parseGitPersonLine(line.slice("author ".length))
      if (author === null) return null
    } else if (line.startsWith("committer ")) {
      committer = parseGitPersonLine(line.slice("committer ".length))
      if (committer === null) return null
    } else {
      // Any extra header (e.g. gpgsig, encoding, mergetag) cannot be reproduced via REST createCommit.
      return null
    }
  }
  if (tree === null || !SHA1_HEX.test(tree) || author === null || committer === null) return null
  return {
    authorDateIso: author.dateIso,
    authorEmail: author.email,
    authorName: author.name,
    committerDateIso: committer.dateIso,
    committerEmail: committer.email,
    committerName: committer.name,
    message,
    parents,
    tree,
  }
}

function parseGitPersonLine(
  value: string,
): { name: string; email: string; dateIso: string } | null {
  const match = /^(.+) <([^<>]+)> (\d+) ([+-]\d{4})$/.exec(value)
  if (
    match?.[1] === undefined ||
    match[2] === undefined ||
    match[3] === undefined ||
    match[4] === undefined
  ) {
    return null
  }
  const unixSec = Number.parseInt(match[3], 10)
  const tz = match[4]
  if (!Number.isSafeInteger(unixSec)) return null
  // Convert unix timestamp + tz offset to exact ISO-8601 string with matching offset.
  const sign = tz[0] === "-" ? -1 : 1
  const hours = Number.parseInt(tz.slice(1, 3), 10)
  const minutes = Number.parseInt(tz.slice(3, 5), 10)
  const offsetSec = sign * (hours * 3600 + minutes * 60)
  const shifted = new Date((unixSec + offsetSec) * 1000)
  const isoBody = shifted.toISOString().slice(0, 19)
  const suffix = tz === "+0000" ? "Z" : `${tz.slice(0, 3)}:${tz.slice(3, 5)}`
  return { dateIso: `${isoBody}${suffix}`, email: match[2], name: match[1] }
}

async function computeTreeDelta(
  git: NativeGitRunner,
  baseTree: string,
  candidateTree: string,
): Promise<
  | {
      readonly mode: string
      readonly path: string
      readonly content?: string
      readonly sha?: null
    }[]
  | null
> {
  const diffRes = await git(["diff-tree", "-r", "-z", "--no-renames", baseTree, candidateTree])
  if (diffRes.exitCode !== 0) return null
  const tokens = diffRes.stdout.toString("utf8").split("\0")
  const entries: {
    readonly mode: string
    readonly path: string
    readonly content?: string
    readonly sha?: null
  }[] = []
  let totalBytes = 0
  let i = 0
  while (i < tokens.length) {
    const meta = tokens[i]
    if (meta === undefined || meta.length === 0) {
      i += 1
      continue
    }
    const path = tokens[i + 1]
    if (path === undefined) return null
    i += 2
    // Format: :<oldMode> <newMode> <oldSha> <newSha> <status>
    const match = /^:(\d{6}) (\d{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) ([AMD])$/.exec(meta)
    if (match === null) return null
    const newMode = match[2] as string
    const newSha = match[4] as string
    const status = match[5] as string
    if (status === "D") {
      entries.push({ mode: "100644", path, sha: null })
      continue
    }
    if (newMode !== "100644" && newMode !== "100755") return null
    if (entries.length >= DEFAULT_MAX_PUBLISH_BLOBS) return null
    const blobRes = await git(["cat-file", "blob", newSha])
    if (blobRes.exitCode !== 0) return null
    totalBytes += blobRes.stdout.length
    if (totalBytes > DEFAULT_MAX_PUBLISH_BYTES) return null
    const content = blobRes.stdout.toString("utf8")
    // Verify lossless UTF-8 round-trip; binary blobs must fall back to git push.
    if (!Buffer.from(content, "utf8").equals(blobRes.stdout)) return null
    entries.push({ content, mode: newMode, path })
  }
  return entries
}

async function computeFullTreeEntries(
  git: NativeGitRunner,
  tree: string,
): Promise<{ readonly mode: string; readonly path: string; readonly content: string }[] | null> {
  const listRes = await git(["ls-tree", "-r", "-z", "--full-tree", tree])
  if (listRes.exitCode !== 0) return null
  const entries: { readonly mode: string; readonly path: string; readonly content: string }[] = []
  let totalBytes = 0
  for (const record of listRes.stdout.toString("utf8").split("\0")) {
    if (record.length === 0) continue
    const match = /^(\d{6}) blob ([0-9a-f]{40})\t(.+)$/s.exec(record)
    if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) return null
    if (match[1] !== "100644" && match[1] !== "100755") return null
    if (entries.length >= DEFAULT_MAX_PUBLISH_BLOBS) return null
    const blobRes = await git(["cat-file", "blob", match[2]])
    if (blobRes.exitCode !== 0) return null
    totalBytes += blobRes.stdout.length
    if (totalBytes > DEFAULT_MAX_PUBLISH_BYTES) return null
    const content = blobRes.stdout.toString("utf8")
    if (!Buffer.from(content, "utf8").equals(blobRes.stdout)) return null
    entries.push({ content, mode: match[1], path: match[3] })
  }
  return entries
}

function isExplicitLeaseConflictMessage(message: string): boolean {
  return /beforeOid|expected .* (?:oid|sha)|does not match|stale info|already exists|non-fast-forward|not a fast forward/i.test(
    message,
  )
}

function isExplicitProviderRefusalMessage(message: string): boolean {
  return /hidden ref|protected|GH006|GH013|ruleset|hook declined|pre-receive|update hook|funny refname|invalid ref/i.test(
    message,
  )
}
