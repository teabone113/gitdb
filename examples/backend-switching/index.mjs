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
import { refuseUnintendedTarget, resolveExampleConfig } from "./target.mjs"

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
// touches the repository's default branch or an existing database. Both stores
// target the same repository: the native remote is derived from
// GITDB_GITHUB_OWNER/GITDB_GITHUB_REPO, and an override must name that same repo.

const config = resolveExampleConfig(process.env)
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
