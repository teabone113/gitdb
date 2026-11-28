// Builds a synthetic fixture with the unmodified LocalPlaintextStore, recording one
// Git commit per GitDB mutation, and optionally pushes it to a dedicated ref.
// LocalPlaintextStore writes the same `gitdb/v1/...` layout the REST store reads.
import { execFile } from "node:child_process"
import { mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { performance } from "node:perf_hooks"
import { promisify } from "node:util"
import { GitDb } from "../../dist/src/index.js"
import { LocalPlaintextStore } from "../../dist/src/storage/local-plaintext-store.js"
import { commitPlan } from "./profiles.mjs"

const run = promisify(execFile)

// Synthetic identity so no personal metadata lands in the fixture history.
const GIT_IDENTITY = [
  "-c",
  "user.name=gitdb-baseline",
  "-c",
  "user.email=gitdb-baseline@example.invalid",
  "-c",
  "commit.gpgsign=false",
  // Fixture seeding makes thousands of rapid commits; background auto-gc can race
  // with the next `git add` and corrupt the object store, so it is disabled.
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
]

async function git(cwd, args, options = {}) {
  const { stdout } = await run("git", [...GIT_IDENTITY, ...args], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  })
  return stdout.trim()
}

export async function seedFixture({ directory, profile }) {
  await rm(directory, { force: true, recursive: true })
  await mkdir(directory, { recursive: true })
  await git(directory, ["init", "--quiet", "--initial-branch=fixture"])
  const startedAt = performance.now()
  const db = await GitDb.open({ store: new LocalPlaintextStore({ root: directory }) })
  const statements = commitPlan(profile)
  for (const [index, sql] of statements.entries()) {
    await db.execute(sql)
    await git(directory, ["add", "-A"])
    await git(directory, [
      "commit",
      "--quiet",
      "--no-verify",
      "-m",
      `fixture ${profile.id} ${index + 1}`,
    ])
  }
  const commitSha = await git(directory, ["rev-parse", "HEAD"])
  const commitCount = Number.parseInt(await git(directory, ["rev-list", "--count", "HEAD"]), 10)
  const manifest = await new LocalPlaintextStore({ root: directory }).readManifest()
  return {
    commitCount,
    commitSha,
    manifestSequence: manifest?.sequence ?? null,
    seedMs: performance.now() - startedAt,
    statements: statements.length,
  }
}

// Pushes the fixture to a brand-new ref. `--force` is never used; an existing ref
// makes the push fail instead of overwriting it.
export async function pushFixture({ directory, pushUrl, branch }) {
  const startedAt = performance.now()
  await git(directory, ["push", "--quiet", pushUrl, `HEAD:refs/heads/${branch}`])
  const remote = await git(directory, ["ls-remote", pushUrl, `refs/heads/${branch}`])
  return { lsRemote: remote.split(/\s+/)[0] ?? null, pushMs: performance.now() - startedAt }
}

export async function deleteRemoteRef({ directory, pushUrl, branch }) {
  await git(directory, ["push", "--quiet", pushUrl, `:refs/heads/${branch}`])
}

export async function copyFixture({ from, to }) {
  await rm(to, { force: true, recursive: true })
  await mkdir(to, { recursive: true })
  await run("cp", ["-R", join(from, "gitdb"), join(to, "gitdb")])
}
