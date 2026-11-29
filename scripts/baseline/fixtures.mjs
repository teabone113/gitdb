// Builds a synthetic fixture with the unmodified LocalPlaintextStore, recording one
// Git commit per GitDB mutation. Publishing to a live ref lives in remote.mjs.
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

// `snapshotPolicy` (optional) is passed to the seeding database; omitted, the
// fixture is exactly the #3 fixture (store default policy).
export async function seedFixture({ directory, profile, snapshotPolicy }) {
  await rm(directory, { force: true, recursive: true })
  await mkdir(directory, { recursive: true })
  await git(directory, ["init", "--quiet", "--initial-branch=fixture"])
  const startedAt = performance.now()
  const db = await GitDb.open({
    store: new LocalPlaintextStore({ root: directory }),
    ...(snapshotPolicy === undefined ? {} : { snapshotPolicy }),
  })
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

export async function copyFixture({ from, to }) {
  await rm(to, { force: true, recursive: true })
  await mkdir(to, { recursive: true })
  await run("cp", ["-R", join(from, "gitdb"), join(to, "gitdb")])
}
