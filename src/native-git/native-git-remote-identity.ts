import { lstat, mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { ConfigError, GitDbStorageError } from "../errors.js"
import { type GitRunAllowFailureResult, runGitAllowFailure } from "./git-cli.js"
import { redactCredentials, remoteIdentityKey, validateRemote } from "./native-git-config.js"

export type NativeGitRemoteRepository =
  | {
      readonly status: "verified"
      /**
       * Credential-free key of the one repository Git fetches from and pushes
       * to for this remote in this cache, after `url.<base>.insteadOf` and
       * `pushInsteadOf` rewriting and named-remote resolution.
       */
      readonly key: string
      /**
       * The one URL (or path) Git fetches from and pushes to, as resolved.
       * It may contain credentials: never report it; the group publisher
       * (#31) uses it only once it is certified as a local path.
       */
      readonly endpoint: string
    }
  | {
      readonly status: "unverifiable"
      /** Credential-free explanation. */
      readonly reason: string
    }

/**
 * Resolves, without any network operation, the exact repository a cache's Git
 * would fetch from and push to for `remote`, from the cache's configuration
 * (local, global and system, as Git reads it for the cache): a configured
 * remote name is resolved by Git itself (`git remote get-url --all` and
 * `--push --all`, rewrites applied); a URL or path is rewritten with Git's
 * `url.<base>.insteadOf`/`pushInsteadOf` longest-prefix rule read from `git
 * config`. A relative local path is keyed against the process working
 * directory, as Git resolves it. The result is verified only
 * when there is exactly one fetch URL and exactly one push URL and they are
 * identical; otherwise it is `unverifiable` (several URLs, a fetch/push
 * split, a configuration that cannot be read).
 *
 * The key never contains credentials. It reflects the cache's Git
 * configuration at the moment of the call only; callers resolve it again at
 * every boundary where it matters.
 */
export async function resolveRemoteRepository(input: {
  readonly cacheDir: string
  readonly remote: string
  readonly gitBinary: string
}): Promise<NativeGitRemoteRepository> {
  const remote = validateRemote(input.remote)
  const query = (args: readonly string[], env?: NodeJS.ProcessEnv) =>
    runGitAllowFailure(["--git-dir", input.cacheDir, ...args], {
      gitBinary: input.gitBinary,
      ...(env === undefined ? {} : { env }),
    })
  const lines = (stdout: Buffer) =>
    stdout
      .toString("utf8")
      .split("\n")
      .filter((line) => line.length > 0)
  const unverifiable = (reason: string): NativeGitRemoteRepository => ({
    reason: redactCredentials(reason),
    status: "unverifiable",
  })
  try {
    let fetchUrls: readonly string[]
    let pushUrls: readonly string[]
    const named = await query(["remote", "get-url", "--all", remote])
    if (named.exitCode === 0) {
      // A configured remote name: Git's own resolution, with its rewrites applied.
      const pushed = await query(["remote", "get-url", "--push", "--all", remote])
      if (pushed.exitCode !== 0) {
        return unverifiable(
          `Git could not resolve the push URL of the remote: ${pushed.stderr.trim() || `exit code ${pushed.exitCode}`}`,
        )
      }
      fetchUrls = lines(named.stdout)
      pushUrls = lines(pushed.stdout)
    } else if (/No such remote/i.test(named.stderr)) {
      // Not a configured remote name: Git uses the value itself as the URL, rewritten as configured.
      // `GIT_CONFIG` redirects only `git config` itself (fetch and push
      // ignore it), so it is unset here: the rules read are the rules Git
      // applies when it fetches from and pushes to this value.
      const rewrites = await query(["config", "--null", "--get-regexp", "^url\\..*insteadof$"], {
        GIT_CONFIG: undefined,
      })
      if (rewrites.signal !== null) {
        return unverifiable(
          `Git was terminated by signal ${rewrites.signal} while reading configuration of ${input.cacheDir}`,
        )
      }
      if (rewrites.exitCode !== 0 && rewrites.exitCode !== 1) {
        return unverifiable(
          `the Git configuration of ${input.cacheDir} cannot be read: ${rewrites.stderr.trim() || `exit code ${rewrites.exitCode}`}`,
        )
      }
      const parsed = parseRewrites(rewrites.exitCode === 1 ? "" : rewrites.stdout.toString("utf8"))
      const fetchUrl = rewriteUrl(remote, parsed.insteadOf)
      const pushRewrite = rewriteUrl(remote, parsed.pushInsteadOf)
      // Git pushes through a matching pushInsteadOf rule, otherwise through insteadOf.
      const pushUrl = pushRewrite === null ? fetchUrl : pushRewrite
      if (fetchUrl === undefined || pushUrl === undefined) {
        return unverifiable(
          "two url.<base>.insteadOf or pushInsteadOf rules for the remote match equally",
        )
      }
      fetchUrls = [fetchUrl ?? remote]
      pushUrls = [pushUrl ?? remote]
    } else {
      return unverifiable(
        `the Git configuration of ${input.cacheDir} cannot be read: ${named.stderr.trim() || `exit code ${named.exitCode}`}`,
      )
    }
    if (fetchUrls.length !== 1 || pushUrls.length !== 1) {
      return unverifiable(
        `the remote resolves to ${fetchUrls.length} fetch URL(s) and ${pushUrls.length} push URL(s) in ${input.cacheDir}; exactly one of each is required`,
      )
    }
    const [fetchUrl] = fetchUrls as [string]
    const [pushUrl] = pushUrls as [string]
    const fetchKey = remoteIdentityKey(fetchUrl)
    if (remoteIdentityKey(pushUrl) !== fetchKey) {
      return unverifiable(
        `the remote fetches from and pushes to different repositories in ${input.cacheDir} (pushurl or pushInsteadOf)`,
      )
    }
    return { endpoint: fetchUrl, key: fetchKey, status: "verified" }
  } catch (error: unknown) {
    return unverifiable(error instanceof Error ? error.message : String(error))
  }
}

/** `resolveRemoteRepository`, throwing `ConfigError` with `context` when it is unverifiable. */
export async function requireRemoteRepository(
  input: { readonly cacheDir: string; readonly remote: string; readonly gitBinary: string },
  context: string,
): Promise<string> {
  const resolved = await resolveRemoteRepository(input)
  if (resolved.status === "verified") return resolved.key
  throw new ConfigError(
    `${context}: the repository of this native Git remote cannot be verified: ${resolved.reason}`,
  )
}

type Rewrite = { readonly base: string; readonly prefix: string }

function parseRewrites(output: string): {
  readonly insteadOf: readonly Rewrite[]
  readonly pushInsteadOf: readonly Rewrite[]
} {
  const insteadOf: Rewrite[] = []
  const pushInsteadOf: Rewrite[] = []
  for (const entry of output.split("\0")) {
    const newline = entry.indexOf("\n")
    if (newline < 0) continue
    const key = entry.slice(0, newline)
    const prefix = entry.slice(newline + 1)
    const dot = key.lastIndexOf(".")
    // `url.<base>.<variable>`: the base keeps its case and may contain dots.
    const base = key.slice("url.".length, dot)
    const variable = key.slice(dot + 1).toLowerCase()
    if (prefix.length === 0) continue
    if (variable === "insteadof") insteadOf.push({ base, prefix })
    else if (variable === "pushinsteadof") pushInsteadOf.push({ base, prefix })
  }
  return { insteadOf, pushInsteadOf }
}

/**
 * Git's `url.<base>.insteadOf` rule: the longest matching prefix wins and is
 * replaced by its base. `null`: no rule matches. `undefined`: two different
 * bases claim the same longest prefix, which GitDB does not try to order.
 */
function rewriteUrl(url: string, rules: readonly Rewrite[]): string | null | undefined {
  let best: Rewrite | undefined
  let tie = false
  for (const rule of rules) {
    if (!url.startsWith(rule.prefix)) continue
    if (best === undefined || rule.prefix.length > best.prefix.length) {
      best = rule
      tie = false
    } else if (rule.prefix.length === best.prefix.length && rule.base !== best.base) {
      tie = true
    }
  }
  if (best === undefined) return null
  if (tie) return undefined
  return best.base + url.slice(best.prefix.length)
}

/**
 * The filesystem path of a local-transport endpoint, or `null` for any
 * other transport (`<scheme>://`, scp-like `host:path`, remote helpers).
 */
export function localTransportPath(endpoint: string): string | null {
  if (/^file:\/\//i.test(endpoint)) {
    try {
      return fileURLToPath(endpoint)
    } catch {
      return null
    }
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(endpoint) || endpoint.includes("::")) return null
  // Git treats `<host>:<path>` (a colon before any slash) as scp-like SSH.
  const colon = endpoint.indexOf(":")
  const slash = endpoint.indexOf("/")
  if (colon >= 0 && (slash < 0 || colon < slash)) return null
  return isAbsolute(endpoint) ? endpoint : resolve(endpoint)
}

/** Whether Git and Node interpret this local path or URL without divergent normalization. */
export function isDirectLocalEndpoint(endpoint: string, local: string): boolean {
  if (endpoint.startsWith("~") || endpoint.split("/").includes("..")) return false
  return (
    !/^file:\/\//i.test(endpoint) ||
    (!local.startsWith("/~") && pathToFileURL(local).href === endpoint)
  )
}

/**
 * Whether `remote`, resolved now exactly as the cache's Git would fetch from
 * and push to it (and, when `endpoint` is given, to exactly that endpoint),
 * is Git's local transport to the physical repository `at` (real path,
 * device and inode). Local only: no network operation, nothing written.
 */
export async function reachesRepositoryAt(
  input: { readonly cacheDir: string; readonly remote: string; readonly gitBinary: string },
  at: { readonly path: string; readonly device: string; readonly inode: string },
  endpoint?: string,
): Promise<boolean> {
  if (process.env["GIT_NAMESPACE"]) return false
  const resolved = await resolveRemoteRepository(input)
  if (resolved.status !== "verified") return false
  if (endpoint !== undefined && resolved.endpoint !== endpoint) return false
  const local = localTransportPath(resolved.endpoint)
  if (local === null || !isDirectLocalEndpoint(resolved.endpoint, local)) return false
  try {
    const path = await realpath(local)
    const info = await stat(path, { bigint: true })
    if (path !== at.path || info.dev.toString() !== at.device || info.ino.toString() !== at.inode) {
      return false
    }
    // Git can prefer this alternate repository over the bare endpoint.
    return await lstat(join(path, ".git")).then(
      () => false,
      (error: NodeJS.ErrnoException) => error.code === "ENOENT",
    )
  } catch {
    return false
  }
}

export type NativeGitLocalRepositoryIdentity = {
  readonly device: string
  readonly inode: string
  readonly path: string
}

type GitConfigEntry = readonly [key: string, value: string]

/**
 * A verified remote bound to one concrete endpoint and one snapshot of the
 * cache's transport configuration (#62). `withPinnedTransport` runs Git with
 * exactly these, so no routing configuration is read again after they were
 * verified.
 */
export type NativeGitPinnedRemoteEndpoint = {
  /** Verified credential-free repository key (`resolveRemoteRepository().key`). */
  readonly repository: string
  readonly objectFormat: "sha1" | "sha256"
  /**
   * Transport settings (authentication, TLS, proxy) as read when the endpoint
   * was pinned. May contain credentials: never report or store it.
   */
  readonly transportConfig: readonly GitConfigEntry[]
} & (
  | {
      readonly kind: "local"
      /** Canonical `file://` URL of `local.path`. */
      readonly endpoint: string
      readonly local: NativeGitLocalRepositoryIdentity
    }
  | {
      readonly kind: "http"
      /** The exact resolved `https://` or `http://` URL, without userinfo. */
      readonly endpoint: string
    }
)

function parseConfigList(output: string): readonly GitConfigEntry[] {
  return output
    .split("\0")
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      const newline = entry.indexOf("\n")
      // A variable without `=` is Git's implicit boolean true.
      return newline < 0 ? [entry, "true"] : [entry.slice(0, newline), entry.slice(newline + 1)]
    })
}

/** Non-routing `core` settings a transport needs: authentication and object-store permissions. */
const TRANSPORT_CORE_KEYS = new Set(["core.askpass", "core.sharedrepository"])

/**
 * The settings a pinned invocation keeps. Everything else is dropped, notably
 * `url.*`, `remote.*` and `include*`. Every `http.<url>.followRedirects` is
 * dropped too, because Git lets any URL-specific value override the general
 * one, so the appended `false` is the only value left for every URL.
 */
function pinnedTransportConfig(entries: readonly GitConfigEntry[]): readonly GitConfigEntry[] {
  const kept = entries.filter(([key]) => {
    const section = key.slice(0, key.indexOf("."))
    const variable = key.slice(key.lastIndexOf(".") + 1)
    return (
      section === "credential" ||
      section === "protocol" ||
      (section === "http" && variable !== "followredirects") ||
      TRANSPORT_CORE_KEYS.has(key)
    )
  })
  return [...kept, ["http.followredirects", "false"]]
}

/**
 * Requires a network endpoint whose URL alone names the repository. SSH is
 * refused: the login user can select the repository, and `ssh` resolves
 * hosts, users and proxies from its own live configuration (or a custom
 * command), which GitDB can neither verify nor hold still.
 */
function requirePinnableHttp(endpoint: string, context: string): void {
  if (!/^https?:\/\//i.test(endpoint)) {
    throw new ConfigError(
      `${context}: this remote's transport cannot be pinned for external pending-publication recovery; use https:// (SSH and other transports are not supported) or a local path`,
    )
  }
  if (/^https?:\/\/[^/?#]*@/i.test(endpoint)) {
    throw new ConfigError(
      `${context}: an HTTP(S) remote with embedded userinfo cannot be pinned for external pending-publication recovery; remove it from the URL and use a Git credential helper`,
    )
  }
}

/**
 * Resolves `remote` in `cacheDir` to the one endpoint and transport
 * configuration `withPinnedTransport` uses. Fails closed with `ConfigError`
 * when routing cannot be pinned: an unverifiable remote, an endpoint that is
 * itself rewritten by `insteadOf` or `pushInsteadOf`, an indirect local path,
 * a nested `.git`, `GIT_NAMESPACE`, HTTP(S) userinfo, or a transport other
 * than local and HTTP(S).
 */
export async function pinRemoteEndpoint(
  input: { readonly cacheDir: string; readonly remote: string; readonly gitBinary: string },
  context: string,
): Promise<NativeGitPinnedRemoteEndpoint> {
  if (process.env["GIT_NAMESPACE"]) {
    throw new ConfigError(
      `${context}: remote routing cannot be pinned while GIT_NAMESPACE is set in the environment`,
    )
  }
  const resolved = await resolveRemoteRepository(input)
  if (resolved.status !== "verified") {
    throw new ConfigError(
      `${context}: the repository of this native Git remote cannot be verified: ${resolved.reason}`,
    )
  }
  const configList = await runGitAllowFailure(
    ["--git-dir", input.cacheDir, "config", "--list", "--null"],
    { env: { GIT_CONFIG: undefined }, gitBinary: input.gitBinary },
  )
  if (configList.signal !== null || configList.exitCode !== 0) {
    throw new ConfigError(
      `${context}: the effective Git configuration of ${input.cacheDir} could not be snapshotted for pinned transport`,
    )
  }
  const entries = parseConfigList(configList.stdout.toString("utf8"))
  const bound = {
    objectFormat: entries.some(
      ([key, value]) => key === "extensions.objectformat" && value.toLowerCase() === "sha256",
    )
      ? ("sha256" as const)
      : ("sha1" as const),
    repository: resolved.key,
    transportConfig: pinnedTransportConfig(entries),
  }
  const localPath = localTransportPath(resolved.endpoint)
  if (localPath !== null) {
    if (!isDirectLocalEndpoint(resolved.endpoint, localPath)) {
      throw new ConfigError(
        `${context}: local remote endpoint cannot be pinned; use a direct local path or canonical file:// URL without parent components`,
      )
    }
    let realPath: string
    let info: { readonly dev: bigint; readonly ino: bigint }
    try {
      if (!(await stat(localPath)).isDirectory()) {
        throw new Error("not a directory")
      }
      realPath = await realpath(localPath)
      info = await stat(realPath, { bigint: true })
    } catch (error: unknown) {
      throw new GitDbStorageError(
        `${context}: local remote endpoint is not an accessible directory and cannot be pinned`,
        { cause: error },
      )
    }
    const hasNestedGit = await lstat(join(realPath, ".git")).then(
      () => true,
      (error: NodeJS.ErrnoException) => error.code !== "ENOENT",
    )
    if (hasNestedGit) {
      throw new ConfigError(
        `${context}: local remote endpoint ${realPath} contains a nested .git entry and cannot be pinned`,
      )
    }
    const canonicalUrl = pathToFileURL(realPath).href
    const again = await resolveRemoteRepository({ ...input, remote: canonicalUrl })
    if (again.status !== "verified" || again.endpoint !== canonicalUrl) {
      throw new ConfigError(
        `${context}: the pinned local endpoint is rewritten by url.<base>.insteadOf or pushInsteadOf and cannot be pinned`,
      )
    }
    return {
      ...bound,
      endpoint: canonicalUrl,
      kind: "local",
      local: {
        device: info.dev.toString(),
        inode: info.ino.toString(),
        path: realPath,
      },
    }
  }
  requirePinnableHttp(resolved.endpoint, context)
  const again = await resolveRemoteRepository({ ...input, remote: resolved.endpoint })
  if (
    again.status !== "verified" ||
    again.endpoint !== resolved.endpoint ||
    again.key !== resolved.key
  ) {
    throw new ConfigError(
      `${context}: the resolved remote endpoint is rewritten by url.<base>.insteadOf or pushInsteadOf and cannot be pinned`,
    )
  }
  return { ...bound, endpoint: resolved.endpoint, kind: "http" }
}

/**
 * Runs one push or fetch bound to `pinned`. Git runs in a private, otherwise
 * empty Git directory that shares only the cache's object store, with the
 * snapshot as its whole configuration: the cache's own configuration and the
 * global, system and environment ones are not read, so changing them after
 * the endpoint was verified cannot redirect the operation, and a fetch cannot
 * touch a ref of the cache. The snapshot is passed in the environment, never
 * written to disk: it may hold credentials, and a crash leaves the directory.
 *
 * `known`, a commit whose history the cache holds, lets a fetch negotiate
 * from it. Client hooks and `push.*`/`fetch.*` settings do not apply.
 */
export async function withPinnedTransport<T>(
  input: {
    readonly cacheDir: string
    readonly gitBinary: string
    readonly known?: string | null
    readonly pinned: NativeGitPinnedRemoteEndpoint
  },
  run: (
    git: (args: readonly string[]) => Promise<GitRunAllowFailureResult>,
    /** The option (`--receive-pack` or `--upload-pack`) that runs a local remote's side normally. */
    server: (command: "receive-pack" | "upload-pack") => readonly string[],
  ) => Promise<T>,
): Promise<T> {
  const { pinned } = input
  const gitDir = await mkdtemp(join(tmpdir(), "gitdb-pinned-"))
  try {
    const globalConfig = join(gitDir, "gitdb-global-config")
    await mkdir(join(gitDir, "refs", "gitdb"), { recursive: true })
    await writeFile(join(gitDir, "HEAD"), "ref: refs/heads/main\n")
    await writeFile(globalConfig, "[gitdb]\n\tpinned = true\n")
    await writeFile(
      join(gitDir, "config"),
      pinned.objectFormat === "sha256"
        ? "[core]\n\trepositoryformatversion = 1\n\tbare = true\n[extensions]\n\tobjectformat = sha256\n"
        : "[core]\n\trepositoryformatversion = 0\n\tbare = true\n",
    )
    if (input.known !== undefined && input.known !== null) {
      await writeFile(join(gitDir, "refs", "gitdb", "known"), `${input.known}\n`)
    }
    const env: NodeJS.ProcessEnv = {
      GIT_COMMON_DIR: undefined,
      GIT_CONFIG: undefined,
      GIT_CONFIG_COUNT: String(pinned.transportConfig.length),
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_PARAMETERS: undefined,
      GIT_OBJECT_DIRECTORY: resolve(input.cacheDir, "objects"),
      GIT_SHALLOW_FILE: undefined,
    }
    for (const [index, [key, value]] of pinned.transportConfig.entries()) {
      env[`GIT_CONFIG_KEY_${index}`] = key
      env[`GIT_CONFIG_VALUE_${index}`] = value
    }
    const git = async (args: readonly string[]) =>
      await runGitAllowFailure(["--git-dir", gitDir, ...args], { env, gitBinary: input.gitBinary })
    // Proves this Git honors the isolation (Git 2.32 or later): an older one
    // would ignore GIT_CONFIG_GLOBAL and read the live global configuration.
    const effective = await git(["config", "--list", "--null"])
    const expected: readonly GitConfigEntry[] = [
      ["gitdb.pinned", "true"],
      ["core.repositoryformatversion", pinned.objectFormat === "sha256" ? "1" : "0"],
      ["core.bare", "true"],
      ...(pinned.objectFormat === "sha256" ? [["extensions.objectformat", "sha256"] as const] : []),
      ...pinned.transportConfig,
    ]
    if (
      effective.exitCode !== 0 ||
      JSON.stringify(parseConfigList(effective.stdout.toString("utf8"))) !==
        JSON.stringify(expected)
    ) {
      throw new GitDbStorageError(
        "native Git could not isolate the transport configuration of a pinned remote (Git 2.32 or later is required); nothing was sent",
      )
    }
    return await run(git, (command) =>
      pinned.kind === "local" ? [`--${command}=${callerConfigCommand(command)}`] : [],
    )
  } finally {
    await rm(gitDir, { force: true, recursive: true }).catch(() => undefined)
  }
}

/**
 * Git's local transport passes the client's environment to the remote side.
 * Restores the caller's own configuration scopes there, so the repository's
 * owner checks (`safe.directory`), hooks and receive policy apply as in any
 * other push. The path is fixed by then; that side resolves no URL.
 */
function callerConfigCommand(command: "receive-pack" | "upload-pack"): string {
  const restore = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"].map((name) => {
    const value = process.env[name]
    return value === undefined
      ? `unset ${name}`
      : `export ${name}='${value.replaceAll("'", "'\\''")}'`
  })
  return `${restore.join("; ")}; git-${command}`
}

/**
 * Verifies that a previously pinned endpoint is still unrewritten in the
 * cache's Git configuration and (for local transport) still reaches the exact
 * same physical repository (`path`, `device`, `inode`) with no nested `.git`.
 * Returns `null` when valid, or a credential-free reason string when invalid.
 */
export async function verifyPinnedRemoteEndpoint(
  input: { readonly cacheDir: string; readonly gitBinary: string },
  pinned: NativeGitPinnedRemoteEndpoint,
): Promise<string | null> {
  if (process.env["GIT_NAMESPACE"]) {
    return "GIT_NAMESPACE is set in the environment"
  }
  const again = await resolveRemoteRepository({
    cacheDir: input.cacheDir,
    gitBinary: input.gitBinary,
    remote: pinned.endpoint,
  })
  if (again.status !== "verified" || again.endpoint !== pinned.endpoint) {
    return "the pinned endpoint is now rewritten by Git configuration or unverifiable"
  }
  return await verifyPinnedLocalRepository(pinned)
}

/**
 * For a local endpoint, whether it still is the same physical repository;
 * run after an operation, whose endpoint and configuration cannot change but
 * whose directory can be replaced. `null` when valid (always for HTTP(S)).
 */
export async function verifyPinnedLocalRepository(
  pinned: NativeGitPinnedRemoteEndpoint,
): Promise<string | null> {
  if (pinned.kind !== "local") return null
  try {
    const currentReal = await realpath(pinned.local.path)
    const info = await stat(currentReal, { bigint: true })
    if (
      currentReal !== pinned.local.path ||
      info.dev.toString() !== pinned.local.device ||
      info.ino.toString() !== pinned.local.inode
    ) {
      return "the pinned local repository changed physical identity (path, device, or inode)"
    }
    const hasNestedGit = await lstat(join(currentReal, ".git")).then(
      () => true,
      (error: NodeJS.ErrnoException) => error.code !== "ENOENT",
    )
    if (hasNestedGit) {
      return "the pinned local repository now contains a nested .git entry"
    }
    return null
  } catch {
    return "the pinned local repository is no longer accessible"
  }
}
