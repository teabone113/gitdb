// Live-target safety for the baseline harness: run-ID validation, binding the Git
// transport to the configured GitHub owner/repo, and publishing a fixture to a
// fresh dedicated ref with pre-push checks, lease-protected creation and read-back.
// No dist imports, so the checks are testable hermetically.
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const run = promisify(execFile)

// One path component and one ref component: no separators, dots, or ref
// metacharacters, so it cannot escape the scratch root or form `..`/`.lock`.
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const REPO = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/

export function validateRunId(runId) {
  if (typeof runId !== "string" || !RUN_ID.test(runId)) {
    throw new Error(
      `invalid run id ${JSON.stringify(runId)}: use 1-64 characters [A-Za-z0-9_-], starting alphanumeric`,
    )
  }
  return runId
}

// Accepts only github.com SSH/HTTPS remotes without embedded credentials.
export function parseGitHubRemote(url) {
  const match =
    /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url) ??
    /^ssh:\/\/git@github\.com(?::22)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url) ??
    /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url)
  if (match === null) return null
  return { owner: match[1], repo: match[2] }
}

function sameName(left, right) {
  return left.toLowerCase() === right.toLowerCase()
}

// Resolves the live target from the environment. The push URL defaults to the
// SSH URL of OWNER/REPO; an override must name the same GitHub repository.
export function resolveGitHubTarget(env) {
  const owner = env.GITDB_BASELINE_OWNER?.trim() ?? ""
  const repo = env.GITDB_BASELINE_REPO?.trim() ?? ""
  if (owner.length === 0 || repo.length === 0) {
    throw new Error("GITDB_BASELINE_OWNER and GITDB_BASELINE_REPO are required for --target github")
  }
  if (!OWNER.test(owner)) throw new Error(`invalid GITDB_BASELINE_OWNER ${JSON.stringify(owner)}`)
  if (!REPO.test(repo) || repo.endsWith(".git") || repo === "." || repo === "..") {
    throw new Error(`invalid GITDB_BASELINE_REPO ${JSON.stringify(repo)}`)
  }
  const override = env.GITDB_BASELINE_PUSH_URL?.trim()
  const pushUrl =
    override === undefined || override.length === 0
      ? `git@github.com:${owner}/${repo}.git`
      : override
  const parsed = parseGitHubRemote(pushUrl)
  if (parsed === null) {
    throw new Error(
      "GITDB_BASELINE_PUSH_URL must be a github.com SSH or HTTPS URL without credentials",
    )
  }
  if (!sameName(parsed.owner, owner) || !sameName(parsed.repo, repo)) {
    throw new Error(
      `GITDB_BASELINE_PUSH_URL targets ${parsed.owner}/${parsed.repo}, not the configured ${owner}/${repo}`,
    )
  }
  return { owner, pushUrl, repo }
}

function githubHeaders(token) {
  return {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "x-github-api-version": "2022-11-28",
  }
}

// Repository identity must be exactly the configured owner/repo (no rename
// redirect to another name) and private.
export async function checkRepository({ owner, repo, token, fetchImpl = globalThis.fetch }) {
  const response = await fetchImpl(`https://api.github.com/repos/${owner}/${repo}`, {
    headers: githubHeaders(token),
  })
  if (!response.ok) throw new Error(`repository read-back failed with ${response.status}`)
  const body = await response.json()
  const expected = `${owner}/${repo}`
  if (typeof body.full_name !== "string" || !sameName(body.full_name, expected)) {
    throw new Error(`repository identity mismatch: expected ${expected}, got ${body.full_name}`)
  }
  if (body.private !== true) {
    throw new Error(`refusing to benchmark against non-private repository ${body.full_name}`)
  }
  return { fullName: body.full_name, private: body.private }
}

export async function readRestRef({ owner, repo, branch, token, fetchImpl = globalThis.fetch }) {
  const response = await fetchImpl(
    `https://api.github.com/repos/${owner}/${repo}/git/ref/heads/${branch}`,
    { headers: githubHeaders(token) },
  )
  if (response.status === 404) return { sha: null, status: 404 }
  if (!response.ok) throw new Error(`ref read-back for ${branch} failed with ${response.status}`)
  const body = await response.json()
  // A prefix match returns an array; only an exact object counts as the ref.
  if (Array.isArray(body) || body?.ref !== `refs/heads/${branch}`) {
    throw new Error(`ref read-back for ${branch} returned a different ref`)
  }
  return { sha: body.object?.sha ?? null, status: response.status }
}

async function git(cwd, args) {
  const { stdout } = await run("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    maxBuffer: 64 * 1024 * 1024,
  })
  return stdout.trim()
}

export async function lsRemoteRef({ directory, pushUrl, branch }) {
  const out = await git(directory, ["ls-remote", pushUrl, `refs/heads/${branch}`])
  const line = out
    .split("\n")
    .map((entry) => entry.split(/\s+/))
    .find((parts) => parts[1] === `refs/heads/${branch}`)
  return line?.[0] ?? null
}

// Creates refs/heads/<branch> at `sha` only if the ref does not exist on the
// remote at push time. The empty lease value makes Git reject the update when a
// competing ref exists, even one the candidate would fast-forward.
export async function pushNewRef({ directory, pushUrl, branch, sha }) {
  const ref = `refs/heads/${branch}`
  await git(directory, [
    "push",
    "--quiet",
    "--porcelain",
    `--force-with-lease=${ref}:`,
    pushUrl,
    `${sha}:${ref}`,
  ])
}

// Pre-push: identity/private and fresh ref on both REST and the Git transport.
// Push: lease-protected creation. Post-push: both views must report `sha`.
export async function publishFixture({
  branch,
  directory,
  fetchImpl = globalThis.fetch,
  sha,
  target,
  token,
}) {
  const { owner, pushUrl, repo } = target
  const repository = await checkRepository({ fetchImpl, owner, repo, token })
  const restBefore = await readRestRef({ branch, fetchImpl, owner, repo, token })
  if (restBefore.sha !== null) {
    throw new Error(`refusing to reuse existing ref ${branch} in ${repository.fullName}`)
  }
  const remoteBefore = await lsRemoteRef({ branch, directory, pushUrl })
  if (remoteBefore !== null) {
    throw new Error(`refusing to reuse existing ref ${branch} on the push remote`)
  }

  const startedAt = performance.now()
  await pushNewRef({ branch, directory, pushUrl, sha })
  const pushMs = performance.now() - startedAt

  const lsRemote = await lsRemoteRef({ branch, directory, pushUrl })
  if (lsRemote !== sha) {
    throw new Error(`push read-back mismatch for ${branch}: remote has ${lsRemote}`)
  }
  const after = await checkRepository({ fetchImpl, owner, repo, token })
  const restAfter = await readRestRef({ branch, fetchImpl, owner, repo, token })
  if (restAfter.sha !== sha) {
    throw new Error(`REST read-back mismatch for ${branch}: ${after.fullName} has ${restAfter.sha}`)
  }
  return {
    branch,
    fullName: after.fullName,
    private: after.private,
    push: { lsRemote, pushMs },
    refSha: restAfter.sha,
    refStatus: restAfter.status,
  }
}
