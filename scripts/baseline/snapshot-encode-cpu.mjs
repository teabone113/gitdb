// Offline CPU cost of encoding the visible snapshot that the REST store uploads on
// every write (`githubVisibleSnapshotEntries`, unmodified). No network.
//
//   node scripts/baseline/snapshot-encode-cpu.mjs <fixture-dir> [samples] [out.json]
import { performance } from "node:perf_hooks"
import { githubVisibleSnapshotEntries } from "../../dist/src/github/github-visible-snapshot.js"
import { LocalPlaintextStore } from "../../dist/src/storage/local-plaintext-store.js"
import { DEFAULT_VISIBLE_SNAPSHOT_PAGE_SIZE_BYTES } from "../../dist/src/storage/visible-pages.js"
import { writeJson } from "../benchmark-utils.mjs"
import { summarize } from "./stats.mjs"

const [fixture, samplesArg, out] = process.argv.slice(2)
if (fixture === undefined) {
  throw new Error("usage: snapshot-encode-cpu.mjs <fixture-dir> [samples] [out.json]")
}
const samples = Number.parseInt(samplesArg ?? "5", 10)
const snapshot = await new LocalPlaintextStore({ root: fixture }).readVisibleSnapshot()
if (snapshot === null) throw new Error("fixture has no visible snapshot")
const timings = []
let files = []
for (let index = 0; index < samples; index += 1) {
  const startedAt = performance.now()
  const entries = githubVisibleSnapshotEntries(
    "gitdb/v1",
    snapshot,
    DEFAULT_VISIBLE_SNAPSHOT_PAGE_SIZE_BYTES,
  )
  timings.push(performance.now() - startedAt)
  files = entries.map((entry) => ({ bytes: Buffer.byteLength(entry.content), path: entry.path }))
}
const result = {
  files,
  generatedAt: new Date().toISOString(),
  node: process.version,
  rows: snapshot.tables.reduce((sum, table) => sum + table.rows.length, 0),
  stats: summarize(timings),
  timingsMs: timings,
}
if (out !== undefined) await writeJson(out, result)
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
