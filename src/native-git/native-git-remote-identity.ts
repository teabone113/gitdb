import { ConfigError } from "../errors.js"
import { runGitAllowFailure } from "./git-cli.js"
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
