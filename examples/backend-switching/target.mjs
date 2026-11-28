// Target validation for the live backend-switching example.
//
// Both stores must write the same GitHub repository. The REST store addresses it
// by GITDB_GITHUB_OWNER/GITDB_GITHUB_REPO; the native store addresses it by a Git
// remote URL. The native remote is derived from the owner and repo. An optional
// GITDB_NATIVE_REMOTE override is accepted only when it is a credential-free
// github.com HTTPS or SSH URL for exactly that repository. Everything here runs
// before any network request or write.

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const REPO = /^[A-Za-z0-9._-]{1,100}$/

const REMOTE_FORMS = [
  /^https:\/\/github\.com\/([^/?#@:]+)\/([^/?#@:]+?)(?:\.git)?\/?$/i,
  /^ssh:\/\/git@github\.com\/([^/?#@:]+)\/([^/?#@:]+?)(?:\.git)?\/?$/i,
  /^git@github\.com:([^/?#@:]+)\/([^/?#@:]+?)(?:\.git)?\/?$/i,
]

export function defaultNativeRemote(owner, repo) {
  return `https://github.com/${owner}/${repo}.git`
}

export function nativeRemoteFor({ owner, repo, override }) {
  assertRepositoryName(owner, repo)
  if (override === undefined || override.trim().length === 0) {
    return defaultNativeRemote(owner, repo)
  }
  const remote = override.trim()
  const match = REMOTE_FORMS.map((form) => form.exec(remote)).find((found) => found !== null)
  if (match === undefined) {
    throw new Error(
      "GITDB_NATIVE_REMOTE must be https://github.com/<owner>/<repo>.git, " +
        "ssh://git@github.com/<owner>/<repo>.git or git@github.com:<owner>/<repo>.git " +
        "with no embedded credentials; authenticate through a Git credential helper or SSH",
    )
  }
  const [, remoteOwner, remoteRepo] = match
  if (!sameName(remoteOwner, owner) || !sameName(remoteRepo, repo)) {
    throw new Error(
      `GITDB_NATIVE_REMOTE names ${remoteOwner}/${remoteRepo}, but the REST store targets ` +
        `${owner}/${repo}; both stores must write the same repository`,
    )
  }
  return remote
}

export function resolveExampleConfig(env) {
  const owner = requiredEnv(env, "GITDB_GITHUB_OWNER")
  const repo = requiredEnv(env, "GITDB_GITHUB_REPO")
  return {
    branch: requiredEnv(env, "GITDB_EXAMPLE_BRANCH"),
    nativeRemote: nativeRemoteFor({ owner, override: env.GITDB_NATIVE_REMOTE, repo }),
    owner,
    prefix: env.GITDB_GITHUB_PREFIX ?? "gitdb/v1",
    repo,
    token: requiredEnv(env, "GITDB_GITHUB_TOKEN"),
  }
}

// Read-only GitHub checks: the repository must resolve to the configured owner
// and repo (no rename redirect to another name), the branch must not be the
// default branch, and the branch must not exist yet.
export async function refuseUnintendedTarget(
  { branch, nativeRemote, owner, repo, token },
  fetchImpl = fetch,
) {
  if (nativeRemoteFor({ owner, override: nativeRemote, repo }) !== nativeRemote) {
    throw new Error("native remote does not match the REST repository")
  }
  const api = `https://api.github.com/repos/${owner}/${repo}`
  const headers = { accept: "application/vnd.github+json", authorization: `Bearer ${token}` }
  const repository = await fetchImpl(api, { headers })
  if (!repository.ok) {
    throw new Error(`cannot read ${owner}/${repo} (GitHub status ${repository.status})`)
  }
  const { default_branch: defaultBranch, full_name: fullName } = await repository.json()
  if (typeof fullName !== "string" || !sameName(fullName, `${owner}/${repo}`)) {
    throw new Error(
      `${owner}/${repo} resolves to ${String(fullName)}; configure the canonical owner and repo`,
    )
  }
  if (branch === defaultBranch) {
    throw new Error(`refusing to write the default branch ${branch}; use a dedicated branch`)
  }
  const refPath = branch.split("/").map(encodeURIComponent).join("/")
  const existing = await fetchImpl(`${api}/git/ref/heads/${refPath}`, { headers })
  if (existing.status !== 404) {
    throw new Error(
      `refusing to reuse branch ${branch} (GitHub status ${existing.status}); pick a new branch name`,
    )
  }
}

function assertRepositoryName(owner, repo) {
  if (!OWNER.test(owner)) {
    throw new Error(`GITDB_GITHUB_OWNER is not a valid GitHub owner: ${owner}`)
  }
  if (!REPO.test(repo) || repo === "." || repo === "..") {
    throw new Error(`GITDB_GITHUB_REPO is not a valid GitHub repository name: ${repo}`)
  }
}

function sameName(left, right) {
  return left.toLowerCase() === right.toLowerCase()
}

function requiredEnv(env, name) {
  const value = env[name]
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`${name} is required for the backend-switching example`)
  }
  return value
}
