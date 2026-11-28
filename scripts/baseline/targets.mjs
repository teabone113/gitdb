// Store factories for the two targets. "github" is the unmodified
// GitHubPlaintextStore (the REST baseline); "local" is the unmodified
// LocalPlaintextStore over the same fixture, used only as a local reference.
import { execFileSync } from "node:child_process"
import { GitHubPlaintextStore } from "../../dist/src/github/github-plaintext-store.js"
import { LocalPlaintextStore } from "../../dist/src/storage/local-plaintext-store.js"

export const DEFAULT_PREFIX = "gitdb/v1"

export function makeStoreFactory(config) {
  if (config.target === "github") {
    return () =>
      new GitHubPlaintextStore({
        branch: config.branch,
        owner: config.owner,
        prefix: config.prefix,
        repo: config.repo,
        token: config.token,
      })
  }
  if (config.target === "local") {
    return () => new LocalPlaintextStore({ root: config.root })
  }
  throw new Error(`unknown target ${config.target}`)
}

// In-process credential handoff: prefer GITDB_GITHUB_TOKEN, otherwise ask the
// already-authorized gh CLI. The value is kept in memory and never printed.
export function resolveGitHubToken() {
  const fromEnv = process.env.GITDB_GITHUB_TOKEN
  if (fromEnv !== undefined && fromEnv.trim().length > 0) {
    return { source: "env:GITDB_GITHUB_TOKEN", token: fromEnv.trim() }
  }
  const token = execFileSync("gh", ["auth", "token"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim()
  if (token.length === 0) {
    throw new Error("no GitHub credential available (set GITDB_GITHUB_TOKEN or run gh auth login)")
  }
  return { source: "gh auth token (in-process)", token }
}

// Reads back repository identity and the dedicated ref without recording headers.
export async function readBackGitHub({ owner, repo, branch, token }) {
  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "x-github-api-version": "2022-11-28",
  }
  const repoResponse = await fetch(`https://api.github.com/repos/${owner}/${repo}`, { headers })
  if (!repoResponse.ok) throw new Error(`repository read-back failed with ${repoResponse.status}`)
  const repoBody = await repoResponse.json()
  const refResponse = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/git/ref/heads/${branch}`,
    { headers },
  )
  const refBody = refResponse.ok ? await refResponse.json() : null
  return {
    branch,
    fullName: repoBody.full_name,
    private: repoBody.private,
    refSha: refBody?.object?.sha ?? null,
    refStatus: refResponse.status,
  }
}
