// Cold open for the Phase 3 profile rerun (#13): a fresh Node process with an
// empty cache opens the ref in one publication mode and counts rows, as #7's
// cold open did. Config via GITDB_RA_COLD (JSON, no credentials); every Git
// process is recorded (subcommand, exit code, duration only).
import { performance } from "node:perf_hooks"
import { GitDb, NativeGitPlaintextStore } from "../../dist/src/index.js"
import { SNAPSHOT_POLICY } from "../baseline/workloads.mjs"
import { GitSpawnRecorder } from "../compare/git-recorder.mjs"
import { gitCounts, serializeError } from "./ra-stats.mjs"

const config = JSON.parse(process.env.GITDB_RA_COLD ?? "{}")
const recorder = await GitSpawnRecorder.create()
recorder.install()
const base = {
  branch: config.branch,
  cacheDir: config.cacheDir,
  identity: config.identity,
  prefix: config.prefix,
  remote: config.remote,
  ...(config.gitBinary ? { gitBinary: config.gitBinary } : {}),
}
const store =
  config.mode === "sync"
    ? new NativeGitPlaintextStore(base)
    : config.mode === "localFirst"
      ? new NativeGitPlaintextStore({
          ...base,
          bootstrap: "remote",
          publication: "localFirst",
          synchronization: { mode: "manual" },
        })
      : new NativeGitPlaintextStore({ ...base, publication: "remoteAuthoritative" })
try {
  const startedAt = performance.now()
  const db = await GitDb.open({ snapshotPolicy: SNAPSHOT_POLICY, store })
  const openMs = performance.now() - startedAt
  const rows = await db.query("SELECT COUNT(*) AS n FROM items")
  const ms = performance.now() - startedAt
  const rowCount = Number(rows[0]?.n ?? 0)
  if (rowCount !== config.expectedRows) throw new Error(`open returned ${rowCount} rows`)
  process.stdout.write(
    `${JSON.stringify({
      childUptimeMs: performance.now(),
      git: gitCounts(recorder.since(0)),
      materialization: db.getRevision()?.materialization ?? null,
      ms,
      ok: true,
      openMs,
      rowCount,
    })}\n`,
  )
} catch (error) {
  process.stdout.write(
    `${JSON.stringify({ error: serializeError(error), git: gitCounts(recorder.since(0)), ok: false })}\n`,
  )
}
