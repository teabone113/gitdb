import { ConfigError } from "../errors.js"
import { runGitAllowFailure } from "./git-cli.js"
import { validateDatabaseRef } from "./native-git-ref.js"
import { resolveRemoteRepository } from "./native-git-remote-identity.js"

/**
 * GitHub atomic custom-ref groups (Phase 4 follow-up of #31/#32/#39): the
 * pure rules and the few GitHub-specific Git operations the group publisher
 * and group recovery use when a group is sent to GitHub. See
 * docs/multi-ref/GITHUB-GROUPS.md for the evidence and every assumption.
 *
 * GitHub is used only under an explicit, caller-owned ref namespace
 * (`githubAtomicRefPrefix`, the same on every store of the group), only
 * through the exact direct `https://github.com/<owner>/<repo>` endpoint, and
 * only with GitDB's push fence. Its per-ref push report is never trusted on
 * its own: a group is acknowledged only after an exact batched read-back of
 * every participant from the server.
 */

/** The longest ref GitHub stores (GH005: "refs longer than 255 bytes are not allowed"). */
export const GITHUB_MAX_REF_BYTES = 255

/**
 * Configuration for every network command GitDB runs against GitHub for a
 * group: an HTTP redirect (a renamed or transferred repository, or any other
 * redirect) is never followed, so a push, a read-back or an observation can
 * only reach the exact recorded endpoint.
 */
export function githubNetworkConfig(endpoint: string): readonly string[] {
  // Git's URL-specific config takes precedence over a generic `-c http...`
  // option, even when the latter came from the command line.
  return ["-c", "http.followRedirects=false", "-c", `http.${endpoint}.followRedirects=false`]
}

const SLUG = /^gitdb-[a-z0-9]+(?:-[a-z0-9]+)*$/
const NESTED = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/

/**
 * Validates a `githubAtomicRefPrefix`: a caller-owned ref namespace
 * `refs/gitdb-<slug>/`, optionally scoped deeper (`refs/gitdb-<slug>/<a>/`),
 * spelled in lowercase ASCII (so no case variant of it exists), ending in
 * `/`, under which a valid writable database ref exists (Git's ref rules and
 * every reserved or provider-managed namespace of `validateDatabaseRef`).
 * `refs/gitdb/` (GitDB's own bookkeeping), branches, tags, `refs/pull/` and
 * every other managed namespace are therefore outside it by construction.
 */
export function validateGitHubAtomicRefPrefix(prefix: string): string {
  const invalid = (reason: string) =>
    new ConfigError(
      `native Git githubAtomicRefPrefix ${JSON.stringify(prefix)} is invalid: ${reason}`,
    )
  if (typeof prefix !== "string" || prefix.length === 0) throw invalid("it is empty")
  if (!prefix.endsWith("/")) {
    throw invalid("it must be a ref namespace ending in '/', such as refs/gitdb-<slug>/")
  }
  const components = prefix.slice(0, -1).split("/")
  if (components[0] !== "refs" || components.length < 2 || !SLUG.test(components[1] as string)) {
    throw invalid(
      "it must be rooted in refs/gitdb-<slug>/ (lowercase letters, digits and single '-' in <slug>)",
    )
  }
  for (const component of components.slice(2)) {
    if (!NESTED.test(component)) {
      throw invalid(
        `its component ${JSON.stringify(component)} is not lowercase letters, digits, '.', '_' or '-' (starting and ending with a letter or digit)`,
      )
    }
  }
  if (Buffer.byteLength(prefix, "utf8") >= GITHUB_MAX_REF_BYTES) {
    throw invalid(`no ref of at most ${GITHUB_MAX_REF_BYTES} bytes fits under it`)
  }
  try {
    validateDatabaseRef(`${prefix}x`)
  } catch (error: unknown) {
    throw invalid(
      `no database ref can be under it (${error instanceof Error ? error.message : String(error)})`,
    )
  }
  return prefix
}

/**
 * Why `ref` cannot be a participant of a GitHub group under `prefix`, or
 * `null`: it must be a valid database ref strictly under the prefix (a full,
 * case-exact match of the prefix and at least one more component) and at
 * most 255 UTF-8 bytes long.
 */
export function gitHubRefProblem(prefix: string, ref: string): string | null {
  try {
    validateDatabaseRef(ref)
  } catch (error: unknown) {
    return error instanceof Error ? error.message : String(error)
  }
  if (!ref.startsWith(prefix) || ref.length === prefix.length) {
    return `${ref} is outside the group's githubAtomicRefPrefix ${prefix}`
  }
  const bytes = Buffer.byteLength(ref, "utf8")
  if (bytes > GITHUB_MAX_REF_BYTES) {
    return `${ref} is ${bytes} bytes long; GitHub refuses refs longer than ${GITHUB_MAX_REF_BYTES} bytes`
  }
  return null
}

/**
 * Why the refs of one GitHub group cannot be sent together, or `null`: two
 * names equal ignoring case, or one a directory of another (also ignoring
 * case), for example `X` and `X/y`. GitHub refused every such group (an
 * in-group directory/file conflict came back as `Internal Server Error`),
 * and a deletion of `X` with a creation of `X/y` in one push was refused as
 * well, so GitDB never sends one.
 */
export function gitHubGroupNestingProblem(refs: readonly string[]): string | null {
  const folded = refs.map((ref) => ({ folded: ref.toLowerCase(), ref }))
  for (const [index, a] of folded.entries()) {
    for (const b of folded.slice(index + 1)) {
      if (a.folded === b.folded) {
        return `${a.ref} and ${b.ref} differ only in case`
      }
      if (b.folded.startsWith(`${a.folded}/`) || a.folded.startsWith(`${b.folded}/`)) {
        return `${a.ref} and ${b.ref} are nested (one is a directory of the other), which GitHub refuses within one push`
      }
    }
  }
  return null
}

/**
 * The refs of `advertised` (the server's refs, outside the group) that make
 * creating `ref` a directory/file conflict: a proper directory of it, or a
 * ref under it. Compared ignoring case, conservatively.
 */
export function gitHubCollisions(ref: string, advertised: Iterable<string>): readonly string[] {
  const folded = ref.toLowerCase()
  const found: string[] = []
  for (const other of advertised) {
    const lower = other.toLowerCase()
    if (folded.startsWith(`${lower}/`) || lower.startsWith(`${folded}/`)) found.push(other)
  }
  return found
}

/**
 * The canonical form `https://github.com/<owner>/<repo>.git` (owner and
 * repository lowercased: GitHub names are case-insensitive) of an exact,
 * direct GitHub.com HTTPS endpoint, or `null` for anything else: another
 * scheme or host, a port, credentials or any user part, a query, fragment,
 * trailing slash, extra path component or percent-encoding.
 */
export function canonicalGitHubEndpoint(endpoint: string): string | null {
  const match =
    /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+?)(\.git)?$/.exec(
      endpoint,
    )
  if (match === null) return null
  const owner = (match[1] as string).toLowerCase()
  const repo = (match[2] as string).toLowerCase()
  if (repo === "." || repo === ".." || repo.endsWith(".git")) return null
  return `https://github.com/${owner}/${repo}.git`
}

/** Whether an endpoint names GitHub at all (any scheme or spelling). */
export function namesGitHub(endpoint: string): boolean {
  return /(^|[/@.])github\.com([:/]|$)/i.test(endpoint)
}

/**
 * Why the cache's Git would not reach the canonical GitHub endpoint exactly
 * and with verified TLS, or `null`: the canonical URL must not be rewritten
 * by `insteadOf`/`pushInsteadOf`, and TLS verification must not be disabled
 * for it (`http.sslVerify`, `GIT_SSL_NO_VERIFY`). Local only.
 */
export async function gitHubRoutingProblem(input: {
  readonly cacheDir: string
  readonly gitBinary: string
  readonly canonical: string
}): Promise<string | null> {
  const again = await resolveRemoteRepository({ ...input, remote: input.canonical })
  if (again.status !== "verified" || again.endpoint !== input.canonical) {
    return "the canonical GitHub endpoint is rewritten by the cache's Git configuration (insteadOf or pushInsteadOf)"
  }
  const noVerify = process.env["GIT_SSL_NO_VERIFY"]
  if (noVerify !== undefined && noVerify !== "") {
    return "GIT_SSL_NO_VERIFY is set: TLS verification of GitHub is disabled"
  }
  const ssl = await runGitAllowFailure(
    [
      "--git-dir",
      input.cacheDir,
      "config",
      "--type=bool",
      "--get-urlmatch",
      "http.sslVerify",
      input.canonical,
    ],
    { env: { GIT_CONFIG: undefined }, gitBinary: input.gitBinary },
  )
  if (ssl.exitCode === 0 && ssl.stdout.toString("utf8").trim() === "false") {
    return "http.sslVerify is false for GitHub: TLS verification is disabled"
  }
  if (ssl.exitCode !== 0 && ssl.exitCode !== 1) {
    return `the cache's http.sslVerify configuration cannot be read (${ssl.stderr.trim() || `exit code ${ssl.exitCode}`})`
  }
  return null
}

/**
 * Why `remote`, resolved now as the cache's Git would fetch from and push to
 * it, is not the exact direct GitHub endpoint a group may be sent to, or its
 * canonical form: the remote must be spelled as the GitHub URL itself (no
 * remote name, no rewrite), and the canonical URL must reach GitHub
 * unrewritten with TLS verification on. Local only.
 */
export async function directGitHubEndpoint(input: {
  readonly cacheDir: string
  readonly remote: string
  readonly gitBinary: string
}): Promise<{ readonly canonical: string } | { readonly problem: string }> {
  const resolved = await resolveRemoteRepository(input)
  if (resolved.status !== "verified") {
    return { problem: `the remote's repository cannot be verified (${resolved.reason})` }
  }
  const canonical = canonicalGitHubEndpoint(resolved.endpoint)
  if (canonical === null) {
    return {
      problem:
        "only the exact direct HTTPS endpoint https://github.com/<owner>/<repo>[.git] is supported for GitHub groups (no SSH, credentials or user part, port, query, trailing slash or extra path)",
    }
  }
  if (resolved.endpoint !== input.remote) {
    return {
      problem:
        "the store's remote must be the GitHub URL itself: a remote name or an insteadOf/pushInsteadOf rewrite that resolves to GitHub is not used for a group",
    }
  }
  const routing = await gitHubRoutingProblem({ ...input, canonical })
  return routing === null ? { canonical } : { problem: routing }
}

/** Whether `remote` is now the exact direct GitHub endpoint whose canonical form is `canonical`. Local only. */
export async function reachesGitHubEndpoint(
  input: { readonly cacheDir: string; readonly remote: string; readonly gitBinary: string },
  canonical: string,
): Promise<boolean> {
  const direct = await directGitHubEndpoint(input).catch(() => ({ problem: "unreadable" }))
  return "canonical" in direct && direct.canonical === canonical
}

/**
 * Exactly the server's refs named `refs` (all advertised refs when `refs` is
 * omitted), read with one `git ls-remote` of the canonical endpoint, with no
 * redirect followed: `null` for an absent ref. `undefined` when the server
 * could not be read or reported a ref twice. No object is fetched and the
 * cache is not changed.
 */
export async function readGitHubRefs(
  target: { readonly cacheDir: string; readonly gitBinary: string },
  endpoint: string,
  refs?: readonly string[],
): Promise<ReadonlyMap<string, string | null> | undefined> {
  const listed = await runGitAllowFailure(
    [
      ...githubNetworkConfig(endpoint),
      "--git-dir",
      target.cacheDir,
      "ls-remote",
      "--refs",
      "--",
      endpoint,
      ...(refs ?? []),
    ],
    { env: { GIT_NAMESPACE: undefined }, gitBinary: target.gitBinary },
  ).catch(() => undefined)
  if (listed === undefined || listed.exitCode !== 0) return undefined
  const wanted = refs === undefined ? null : new Set(refs)
  const found = new Map<string, string | null>((refs ?? []).map((ref) => [ref, null]))
  const seen = new Set<string>()
  for (const line of listed.stdout.toString("utf8").split("\n")) {
    if (line === "") continue
    const tab = line.indexOf("\t")
    const oid = line.slice(0, tab)
    const name = line.slice(tab + 1)
    if (tab < 0 || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(oid)) return undefined
    if (wanted !== null && !wanted.has(name)) continue
    if (seen.has(name)) return undefined
    seen.add(name)
    found.set(name, oid)
  }
  return found
}
