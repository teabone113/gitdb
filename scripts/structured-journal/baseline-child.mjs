// One measured sample of the structured-journal baseline (#34), in its own
// process so peak memory (maxRSS) belongs to that sample alone. Spawned by
// run-baseline.mjs; prints one JSON line.
//
//   node baseline-child.mjs replay <dist> <remote-url> <cache-dir> <rows>
//   node baseline-child.mjs write  <dist> <remote-url> <cache-dir> <rows> <mutations> <samples>

import { resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { pathToFileURL } from "node:url"
import { writeStatements } from "../baseline/workloads.mjs"
import { GitSpawnRecorder, NETWORK_COMMANDS } from "../compare/git-recorder.mjs"
import { fixtureState, SNAPSHOT_POLICY } from "./fixture.mjs"
import { stateDigest } from "./logical-state.mjs"

const [mode, dist, remote, cacheDir, rowsText, mutationsText, samplesText] = process.argv.slice(2)
const rows = Number(rowsText)
const root = pathToFileURL(`${resolve(dist)}/src/`)
const { GitDb } = await import(new URL("index.js", root))
const { NativeGitPlaintextStore } = await import(
  new URL("native-git/native-git-plaintext-store.js", root)
)
const { stringifyPlaintext } = await import(new URL("storage/plaintext-codec.js", root))
const recorder = await GitSpawnRecorder.create()
const rssBeforeKiB = process.resourceUsage().maxRSS

if (mode === "replay") {
  const store = new NativeGitPlaintextStore({ cacheDir, remote })
  const methodMs = {}
  for (const method of ["readManifest", "readVisibleSnapshot", "readMutations"]) {
    const original = store[method].bind(store)
    store[method] = async (...input) => {
      const previous = recorder.storeMethod
      recorder.storeMethod = method
      const startedAt = performance.now()
      try {
        return await original(...input)
      } finally {
        methodMs[method] = (methodMs[method] ?? 0) + performance.now() - startedAt
        recorder.storeMethod = previous
      }
    }
  }
  recorder.install()
  const mark = recorder.mark()
  const startedAt = performance.now()
  const db = await GitDb.open({ snapshotPolicy: SNAPSHOT_POLICY, store })
  const openMs = performance.now() - startedAt
  const events = recorder.since(mark)
  recorder.uninstall()
  const rssAfterOpenKiB = process.resourceUsage().maxRSS
  const heapUsedBytes = process.memoryUsage().heapUsed
  const state = fixtureState(await db.query("SELECT * FROM items"))
  if (state.tables[0].rows.length !== rows) {
    throw new Error(`replay restored ${state.tables[0].rows.length} rows, not ${rows}`)
  }
  const storeMs = Object.values(methodMs).reduce((sum, ms) => sum + ms, 0)
  print({
    engineMs: openMs - storeMs,
    fetchMs: sum(events.filter((event) => event.command === "fetch").map((event) => event.ms)),
    gitProcesses: events.length,
    heapUsedBytes,
    objectReadMs: methodMs.readMutations ?? 0,
    openMs,
    readManifestMs: methodMs.readManifest ?? 0,
    rssAfterOpenKiB,
    rssBeforeKiB,
    stateDigest: stateDigest(state).digest,
  })
} else if (mode === "write") {
  const mutations = Number(mutationsText)
  const samples = Number(samplesText)
  const store = new NativeGitPlaintextStore({
    bootstrap: "remote",
    cacheDir,
    publication: "localFirst",
    remote,
    synchronization: { mode: "manual" },
  })
  const db = await GitDb.open({ snapshotPolicy: SNAPSHOT_POLICY, store })
  const results = []
  let revision = 1_000_000
  recorder.install()
  // One discarded warm-up transaction, then the measured ones.
  for (let sample = -1; sample < samples; sample += 1) {
    const statements = writeStatements({
      mutations,
      offset: (sample + 1) * mutations,
      revision,
      rows,
      sample: sample + 1,
    })
    revision += mutations
    const mark = recorder.mark()
    const startedAt = performance.now()
    if (mutations === 1) {
      await db.execute(statements[0].sql)
    } else {
      await db.transaction(async (transaction) => {
        for (const statement of statements) await transaction.execute(statement.sql)
      })
    }
    const localAckMs = performance.now() - startedAt
    const events = recorder.since(mark)
    // SQL-mode capture: the journal entries the engine records for this
    // transaction, encoded exactly as the plaintext codec stores them.
    const captureStartedAt = performance.now()
    const at = new Date().toISOString()
    const encoded = statements.map((statement, index) =>
      stringifyPlaintext({ at, sequence: revision + index, sql: statement.sql }),
    )
    const captureMs = performance.now() - captureStartedAt
    if (sample >= 0) {
      results.push({
        captureMs,
        encodedBytes: encoded.reduce((total, text) => total + Buffer.byteLength(text, "utf8"), 0),
        localAckMs,
        networkProcesses: events.filter((event) => NETWORK_COMMANDS.has(event.command)).length,
        segments: statements.length,
      })
    }
  }
  recorder.uninstall()
  print({
    heapUsedBytes: process.memoryUsage().heapUsed,
    rssBeforeKiB,
    rssPeakKiB: process.resourceUsage().maxRSS,
    samples: results,
  })
} else {
  throw new Error(`unknown mode ${mode}`)
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

function sum(values) {
  return values.reduce((total, value) => total + value, 0)
}
