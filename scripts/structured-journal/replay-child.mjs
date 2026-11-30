// One measured sample of the structured replay benchmark (#36), in its own
// process so peak memory (maxRSS) belongs to that sample alone. Spawned by
// run-replay.mjs; prints one JSON line.
//
//   node replay-child.mjs open     <dist> <remote-url> <cache-dir> <journal> <policy-json> <rows>
//   node replay-child.mjs isolated <dist> <fixture-dir> <journal> <rows> <iterations>
//
// `open` is an end-to-end warm open: a native Git sync store over a primed
// file:// cache, timed by phase. `isolated` replays the fixture's stored
// bytes from memory, with no Git and no store, `iterations` times after one
// discarded warm-up.

import { readdir, readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { pathToFileURL } from "node:url"
import { GitSpawnRecorder, NETWORK_COMMANDS } from "../compare/git-recorder.mjs"
import { fixtureState } from "./fixture.mjs"
import { stateDigest } from "./logical-state.mjs"

const [mode, dist, ...rest] = process.argv.slice(2)
const root = pathToFileURL(`${resolve(dist)}/src/`)
const load = async (path) => await import(new URL(path, root))
const rssBeforeKiB = process.resourceUsage().maxRSS

if (mode === "open") {
  const [remote, cacheDir, journal, policyText, rowsText] = rest
  const policy = JSON.parse(policyText)
  const rows = Number(rowsText)
  const { GitDb } = await load("index.js")
  const { NativeGitPlaintextStore } = await load("native-git/native-git-plaintext-store.js")
  const recorder = await GitSpawnRecorder.create()
  const store = new NativeGitPlaintextStore({ cacheDir, journal, remote })
  const methodMs = {}
  const methods =
    journal === "sql"
      ? ["readManifest", "readVisibleSnapshot", "readMutations"]
      : ["readStructuredLayout"]
  for (const method of methods) {
    const original = store[method].bind(store)
    store[method] = async (...input) => {
      const startedAt = performance.now()
      try {
        // Structured document reads are timed by the replay itself (`retrievalMs`).
        return await original(...input)
      } finally {
        methodMs[method] = (methodMs[method] ?? 0) + performance.now() - startedAt
      }
    }
  }
  recorder.install()
  const mark = recorder.mark()
  const startedAt = performance.now()
  const db = await GitDb.open({ snapshotPolicy: policy, store })
  const openMs = performance.now() - startedAt
  const events = recorder.since(mark)
  recorder.uninstall()
  const rssAfterOpenKiB = process.resourceUsage().maxRSS
  const heapUsedBytes = process.memoryUsage().heapUsed
  const state = fixtureState(await db.query("SELECT * FROM items"))
  if (state.tables[0].rows.length !== rows) {
    throw new Error(`open restored ${state.tables[0].rows.length} rows, not ${rows}`)
  }
  const diagnostics = db.getEngine().structuredReplayDiagnostics() ?? null
  const storeMs = Object.values(methodMs).reduce((sum, ms) => sum + ms, 0)
  const retrievalMs = journal === "sql" ? (methodMs.readMutations ?? 0) : diagnostics.retrievalMs
  print({
    diagnostics,
    // Open time outside Git object retrieval and manifest/layout reads:
    // decoding, replay and index build (SQL: decoding is inside readMutations).
    engineMs: openMs - storeMs - (journal === "sql" ? 0 : retrievalMs),
    gitByCommand: countByCommand(events),
    gitProcesses: events.length,
    heapUsedBytes,
    layoutMs: journal === "sql" ? (methodMs.readManifest ?? 0) : methodMs.readStructuredLayout,
    // fetch/push/ls-remote/clone during the open (#38); the sync store fetches once.
    networkProcesses: events.filter((event) => NETWORK_COMMANDS.has(event.command)).length,
    openMs,
    retrievalMs,
    rssAfterOpenKiB,
    rssBeforeKiB,
    stateDigest: stateDigest(state).digest,
    visibleSnapshotMs: methodMs.readVisibleSnapshot ?? 0,
  })
} else if (mode === "isolated") {
  const [fixtureDir, journal, rowsText, iterationsText] = rest
  const rows = Number(rowsText)
  const iterations = Number(iterationsText)
  const base = join(fixtureDir, "gitdb", "v1")
  const files = await readTree(base)
  const { prepareEqualityIndex } = await load("sql/equality-index.js")
  const database = await load("sql/database.js")
  const samples = []
  let digest = null
  for (let iteration = -1; iteration < iterations; iteration += 1) {
    let sample
    let db
    if (journal === "sql") {
      const { parsePlaintextManifest, parsePlaintextMutation } = await load(
        "storage/plaintext-codec.js",
      )
      const { normalizeGitDbSql } = await load("sql/normalize.js")
      const decodeStart = performance.now()
      const manifest = parsePlaintextManifest(files.get("manifest.json"))
      const mutations = manifest.logSegments.map((segment) =>
        parsePlaintextMutation(files.get(`log/${segment}.json`)),
      )
      const decodeMs = performance.now() - decodeStart
      const replayStart = performance.now()
      db = database.createDatabase()
      for (const mutation of mutations) {
        database.execOn(db, normalizeGitDbSql(mutation.sql), mutation.sql)
      }
      const replayMs = performance.now() - replayStart
      const indexStart = performance.now()
      prepareEqualityIndex(database.snapshotFromDatabase(db, manifest.sequence))
      const equalityIndexMs = performance.now() - indexStart
      sample = { decodeMs, equalityIndexMs, operations: mutations.length, replayMs }
    } else {
      const { replayStructured } = await load("sql/structured/replay.js")
      const source = {
        manifest: files.get("manifest.json"),
        readFiles: async (paths) => paths.map((path) => files.get(path) ?? null),
      }
      const replayStart = performance.now()
      const replayed = await replayStructured(source, new WeakMap())
      const totalMs = performance.now() - replayStart
      db = replayed.db
      const indexStart = performance.now()
      prepareEqualityIndex(database.structuredVisibleSnapshot(db, replayed.state.manifest.sequence))
      const equalityIndexMs = performance.now() - indexStart
      const s = replayed.stats
      sample = {
        checkpointRows: s.checkpointRows,
        decodeMs: s.decodeMs,
        digestMs: s.digestMs,
        equalityIndexMs,
        indexMs: s.indexMs,
        operations: s.operations,
        replayMs: s.replayMs,
        totalMs,
      }
    }
    const result = db.exec("SELECT * FROM items")
    const state = fixtureState(result)
    if (state.tables[0].rows.length !== rows) throw new Error("isolated replay lost rows")
    digest = stateDigest(state).digest
    database.disposeDatabase(db)
    if (iteration >= 0) samples.push(sample)
  }
  print({
    digest,
    heapUsedBytes: process.memoryUsage().heapUsed,
    rssBeforeKiB,
    rssPeakKiB: process.resourceUsage().maxRSS,
    samples,
  })
} else {
  throw new Error(`unknown mode ${mode}`)
}

async function readTree(base) {
  const files = new Map()
  const walk = async (directory, prefix) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) await walk(join(directory, entry.name), path)
      else files.set(path, await readFile(join(directory, entry.name), "utf8"))
    }
  }
  await walk(base, "")
  return files
}

function countByCommand(events) {
  const counts = {}
  for (const event of events) counts[event.command] = (counts[event.command] ?? 0) + 1
  return counts
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}
