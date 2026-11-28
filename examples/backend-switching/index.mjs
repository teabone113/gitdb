import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  defineTable,
  GitDb,
  GitHubPlaintextStore,
  NativeGitPlaintextStore,
} from "../../dist/src/index.js"
import { runBackendSwitch } from "./round-trip.mjs"

// Backend switching on one plaintext database ref.
//
// The schema, the table API and GitDb.open stay the same; only the store passed
// to GitDb.open changes: GitHubPlaintextStore (REST) or NativeGitPlaintextStore
// (local `git` fetch/push). The example writes with REST, reopens and writes with
// native Git, then reopens and writes with REST again.
//
// SINGLE-WRITER LIMIT: GitDB supports one active writer per database ref. The
// phases run sequentially and each opens a fresh store after the previous writer
// finished. Running a REST and a native writer on the same ref concurrently is
// not supported: a conflicting native publication is rejected, not merged.
//
// The example only writes to a branch that does not exist yet, so it never
// touches the repository's default branch or an existing database.

const config = exampleConfig()
await refuseUnintendedTarget(config)

const cacheRoot = await mkdtemp(join(tmpdir(), "gitdb-backend-switching-"))
try {
  const cacheDir = join(cacheRoot, "native-cache.git")
  const openStore = (backend) =>
    backend === "rest"
      ? new GitHubPlaintextStore({
          branch: config.branch,
          owner: config.owner,
          prefix: config.prefix,
          repo: config.repo,
          token: config.token,
        })
      : new NativeGitPlaintextStore({
          branch: config.branch,
          cacheDir,
          prefix: config.prefix,
          remote: config.nativeRemote,
        })

  const { finalState, phases } = await runBackendSwitch({
    gitdb: { defineTable, GitDb },
    openStore,
  })
  const summary = {
    branch: config.branch,
    example: "backend-switching",
    finalState,
    phases: phases.map((phase) => phase.backend),
    prefix: config.prefix,
    repo: `${config.owner}/${config.repo}`,
    status: "ok",
  }
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
} finally {
  await rm(cacheRoot, { force: true, recursive: true })
}

function exampleConfig() {
  const owner = requiredEnv("GITDB_GITHUB_OWNER")
  const repo = requiredEnv("GITDB_GITHUB_REPO")
  return {
    branch: requiredEnv("GITDB_EXAMPLE_BRANCH"),
    // Native Git authenticates through your Git credential helper or SSH config.
    // Never put a token in this URL.
    nativeRemote: process.env.GITDB_NATIVE_REMOTE ?? `https://github.com/${owner}/${repo}.git`,
    owner,
    prefix: process.env.GITDB_GITHUB_PREFIX ?? "gitdb/v1",
    repo,
    token: requiredEnv("GITDB_GITHUB_TOKEN"),
  }
}

async function refuseUnintendedTarget({ branch, nativeRemote, owner, repo, token }) {
  if (/\/\/[^/]*@/.test(nativeRemote)) {
    throw new Error("GITDB_NATIVE_REMOTE must not embed credentials; use a Git credential helper")
  }
  const api = `https://api.github.com/repos/${owner}/${repo}`
  const headers = { accept: "application/vnd.github+json", authorization: `Bearer ${token}` }
  const repository = await fetch(api, { headers })
  if (!repository.ok) {
    throw new Error(`cannot read ${owner}/${repo} (GitHub status ${repository.status})`)
  }
  const { default_branch: defaultBranch } = await repository.json()
  if (branch === defaultBranch) {
    throw new Error(`refusing to write the default branch ${branch}; use a dedicated branch`)
  }
  const refPath = branch.split("/").map(encodeURIComponent).join("/")
  const existing = await fetch(`${api}/git/ref/heads/${refPath}`, { headers })
  if (existing.status !== 404) {
    throw new Error(
      `refusing to reuse branch ${branch} (GitHub status ${existing.status}); pick a new branch name`,
    )
  }
}

function requiredEnv(name) {
  const value = process.env[name]
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`${name} is required for the backend-switching example`)
  }
  return value
}
