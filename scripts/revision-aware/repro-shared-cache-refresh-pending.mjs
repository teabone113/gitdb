// Minimal reproducer (#13 finding): on one shared persistent cache, a
// remote-authoritative `refresh()` that overlaps another handle's in-flight
// publication fails with GitDbPublicationPendingError naming that other
// handle's attempt, although nothing crashed and the publisher settles it
// itself a moment later. State stays coherent (the refresh installs nothing);
// `resolvePendingPublication()` waits for the publisher and returns its
// outcome; a refresh after that succeeds.
//
//   corepack pnpm build && node scripts/revision-aware/repro-shared-cache-refresh-pending.mjs
//
// Hermetic: a temporary bare remote over file://, no user or system Git config.
import { execFile } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { GitDb, NativeGitPlaintextStore } from "../../dist/src/index.js"
import { applyNativeGitEnv } from "../compare/native-env.mjs"
import { gitFaults } from "./git-faults.mjs"

const run = promisify(execFile)
applyNativeGitEnv()
const root = await mkdtemp(join(tmpdir(), "gitdb-repro-pending-"))
try {
  const remote = join(root, "remote.git")
  await run("git", ["init", "--bare", "--quiet", "--initial-branch=main", remote])
  const realGit = `${(await run("git", ["--exec-path"])).stdout.trim()}/git`
  const control = await gitFaults({ directory: join(root, "faults"), realGit })
  const shared = join(root, "shared-cache.git")
  const store = (gitBinary) =>
    new NativeGitPlaintextStore({
      cacheDir: shared,
      gitBinary,
      identity: { email: "repro@example.invalid", name: "repro" },
      publication: "remoteAuthoritative",
      remote: `file://${remote}`,
    })
  const writer = await GitDb.open({ initialize: "ifMissing", store: store(control.binary) })
  await writer.execute("CREATE TABLE t (id STRING)")
  const reader = await GitDb.open({ store: store(realGit) })

  const pushes = async () => (await control.calls()).filter((sub) => sub === "push").length
  const before = await pushes()
  await control.arm("holdPush")
  const write = writer.execute("INSERT INTO t VALUES ('a')")
  // The held push has started: its attempt is recorded and it waits in the wrapper.
  while ((await pushes()) === before) await new Promise((r) => setTimeout(r, 10))
  let observed
  try {
    await reader.refresh()
    observed = { refreshed: true }
  } catch (error) {
    observed = { attemptId: error.attemptId, name: error.name }
  }
  await control.disarm("holdPush")
  await write
  const resolution = await store(realGit).resolvePendingPublication()
  const after = await reader.refresh()
  const result = {
    afterPublisherSettled: { revision: after.revision === writer.getRevision().revision },
    refreshDuringOtherHandlesPublication: observed,
    resolutionAfterwards: resolution.status,
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  process.exitCode = observed.name === "GitDbPublicationPendingError" ? 0 : 1
} finally {
  await rm(root, { force: true, recursive: true })
}
