// One measured cell of the structured capture benchmark (#35), in its own
// process so peak memory (maxRSS) belongs to that cell alone. Spawned by
// run-capture.mjs; prints one JSON line.
//
//   node capture-child.mjs write   <dist> <remote-url> <cache-dir> <rows> <mutations> <samples> <sql|structured>
//   node capture-child.mjs capture <dist> <rows> <mutations> <samples>

import { resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { pathToFileURL } from "node:url"
import { commitPlan } from "../baseline/profiles.mjs"
import { writeStatements } from "../baseline/workloads.mjs"
import { GitSpawnRecorder, NETWORK_COMMANDS } from "../compare/git-recorder.mjs"
import { plannedState, SNAPSHOT_POLICY } from "./fixture.mjs"
import { stateDigest } from "./logical-state.mjs"

// The #34 write fixtures have 10 segments: CREATE TABLE plus 9 multi-row INSERTs.
const FIXTURE_COMMITS = 10

const [mode, dist, ...rest] = process.argv.slice(2)
const root = pathToFileURL(`${resolve(dist)}/src/`)
const load = async (path) => await import(new URL(path, root))
const rssBeforeKiB = process.resourceUsage().maxRSS

if (mode === "write") {
  const [remote, cacheDir, rowsText, mutationsText, samplesText, journal] = rest
  const rows = Number(rowsText)
  const mutations = Number(mutationsText)
  const samples = Number(samplesText)
  const { GitDb } = await load("index.js")
  const { NativeGitPlaintextStore } = await load("native-git/native-git-plaintext-store.js")
  const { stringifyPlaintext } = await load("storage/plaintext-codec.js")
  const recorder = await GitSpawnRecorder.create()
  // The Git binary of the measured store (run-capture.mjs `--git-binary`, #38); PATH `git` otherwise.
  const gitBinary = process.env.GITDB_BENCH_GIT_BINARY
  const store = new NativeGitPlaintextStore({
    bootstrap: "remote",
    cacheDir,
    ...(gitBinary === undefined ? {} : { gitBinary }),
    journal,
    publication: "localFirst",
    remote,
    synchronization: { mode: "manual" },
  })
  // What each publication hands the store: bytes and time inside the store.
  const published = []
  if (journal === "structured") {
    const commit = store.commitStructured.bind(store)
    store.commitStructured = async (publication) => {
      const startedAt = performance.now()
      await commit(publication)
      // Envelope versus checkpoint documents (a checkpoint is due only under
      // `--policy everyMutation`, #38); with the never policy every file is the envelope.
      const bytesOf = (files) =>
        files.reduce((total, file) => total + Buffer.byteLength(file.content, "utf8"), 0)
      const checkpoint = publication.files.filter((file) => file.path.startsWith("log/checkpoint"))
      published.push({
        checkpointBytes: bytesOf(checkpoint),
        journalBytes: bytesOf(publication.files.filter((file) => !checkpoint.includes(file))),
        manifestBytes: Buffer.byteLength(publication.manifest, "utf8"),
        segments: publication.files.length - checkpoint.length,
        storeMs: performance.now() - startedAt,
        visibleSnapshot: publication.visibleSnapshot !== undefined,
      })
    }
  } else {
    const commit = store.commitBatch.bind(store)
    store.commitBatch = async (batch) => {
      const startedAt = performance.now()
      const result = await commit(batch)
      published.push({
        journalBytes: batch.mutations.reduce(
          (total, mutation) => total + Buffer.byteLength(stringifyPlaintext(mutation), "utf8"),
          0,
        ),
        manifestBytes: Buffer.byteLength(stringifyPlaintext(batch.manifest), "utf8"),
        segments: batch.mutations.length,
        storeMs: performance.now() - startedAt,
        visibleSnapshot: batch.visibleSnapshot !== undefined,
      })
      return result
    }
  }
  // run-capture.mjs `--policy` (#38); the #34 policy (never) otherwise.
  const snapshotPolicy = process.env.GITDB_BENCH_SNAPSHOT_POLICY
    ? JSON.parse(process.env.GITDB_BENCH_SNAPSHOT_POLICY)
    : SNAPSHOT_POLICY
  const db = await GitDb.open({ snapshotPolicy, store })
  // The matched fixture: the #34 10-segment plan, written through the API in
  // either journal mode (a structured database cannot be bootstrapped from
  // the SQL fixture or reopened before #36), one write call per plan entry.
  const buildStartedAt = performance.now()
  for (const sql of commitPlan({ commits: FIXTURE_COMMITS, rows })) await db.execute(sql)
  const buildMs = performance.now() - buildStartedAt
  const expected = stateDigest(plannedState({ commits: FIXTURE_COMMITS, rows })).digest
  const built = await db.getEngine().logicalStateDigest()
  if (built !== expected) throw new Error(`fixture state ${built} is not the planned ${expected}`)
  const heapAfterBuild = process.memoryUsage().heapUsed
  const rssAfterBuildKiB = process.resourceUsage().maxRSS
  published.length = 0
  const results = []
  let revision = 1_000_000
  recorder.install()
  // One discarded warm-up transaction, then the measured ones (as #34).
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
    const before = published.length
    const cpu = process.cpuUsage()
    const startedAt = performance.now()
    if (mutations === 1) {
      await db.execute(statements[0].sql)
    } else {
      await db.transaction(async (transaction) => {
        for (const statement of statements) await transaction.execute(statement.sql)
      })
    }
    const localAckMs = performance.now() - startedAt
    const used = process.cpuUsage(cpu)
    const events = recorder.since(mark)
    const publications = published.slice(before)
    if (publications.length !== 1) throw new Error(`${publications.length} publications`)
    if (sample >= 0) {
      results.push({
        ...publications[0],
        cpuMs: (used.user + used.system) / 1000,
        gitByCommand: Object.fromEntries(
          [...new Set(events.map((event) => event.command))].map((command) => [
            command,
            events.filter((event) => event.command === command).length,
          ]),
        ),
        gitProcesses: events.length,
        localAckMs,
        networkProcesses: events.filter((event) => NETWORK_COMMANDS.has(event.command)).length,
      })
    }
  }
  recorder.uninstall()
  const after = await db.getEngine().logicalStateDigest()
  print({
    buildMs,
    finalStateDigest: after,
    fixtureStateDigest: built,
    heapAfterBuildBytes: heapAfterBuild,
    heapAfterWritesBytes: process.memoryUsage().heapUsed,
    journal,
    rssAfterBuildKiB,
    rssBeforeKiB,
    rssPeakKiB: process.resourceUsage().maxRSS,
    samples: results,
  })
} else if (mode === "capture") {
  // Capture-only CPU, without Git or the store: the same transactions run on
  // a staged copy of the same state, once as SQL mode records them (execute,
  // then encode the journal entries) and once through structured capture
  // (capture while executing, then build the canonical envelope and
  // manifest). The difference is what capture adds to preparing a write.
  const [rowsText, mutationsText, samplesText] = rest
  const rows = Number(rowsText)
  const mutations = Number(mutationsText)
  const samples = Number(samplesText)
  const { createDatabase, execOn, stageDatabase, disposeDatabase } = await load("sql/database.js")
  const { normalizeGitDbSql } = await load("sql/normalize.js")
  const { stringifyPlaintext } = await load("storage/plaintext-codec.js")
  const { StructuredCapture } = await load("sql/structured/capture.js")
  const { initialStructuredState, prepareStructuredPublication } = await load(
    "sql/structured/journal.js",
  )
  const rowIds = new WeakMap()
  const base = createDatabase()
  let state = initialStructuredState("2026-11-30T00:00:00.000Z")
  const builder = new StructuredCapture(base, state.catalog, rowIds)
  for (const sql of commitPlan({ commits: FIXTURE_COMMITS, rows })) {
    builder.execute(normalizeGitDbSql(sql), sql)
  }
  state = { ...state, catalog: builder.catalog() }
  builder.release()
  const copyRowIds = (from, to) => {
    const rid = rowIds.get(from)
    if (rid !== undefined) rowIds.set(to, rid)
  }
  const results = []
  let revision = 1_000_000
  for (let sample = -1; sample < samples; sample += 1) {
    const statements = writeStatements({
      mutations,
      offset: (sample + 1) * mutations,
      revision,
      rows,
      sample: sample + 1,
    })
    revision += mutations
    const sqlStageStartedAt = performance.now()
    const sqlStaged = stageDatabase(base)
    const sqlStageMs = performance.now() - sqlStageStartedAt
    let startedAt = performance.now()
    for (const statement of statements) {
      execOn(sqlStaged, normalizeGitDbSql(statement.sql), statement.sql)
    }
    const at = new Date().toISOString()
    const encoded = statements.map((statement, index) =>
      stringifyPlaintext({ at, sequence: index + 1, sql: statement.sql }),
    )
    const sqlMs = performance.now() - startedAt
    disposeDatabase(sqlStaged)
    const stageStartedAt = performance.now()
    const staged = stageDatabase(base, undefined, copyRowIds)
    const stageMs = performance.now() - stageStartedAt
    const capture = new StructuredCapture(staged, state.catalog, rowIds)
    startedAt = performance.now()
    for (const statement of statements) {
      capture.execute(normalizeGitDbSql(statement.sql), statement.sql)
    }
    const executeMs = performance.now() - startedAt
    const prepared = await prepareStructuredPublication({
      catalog: capture.catalog(),
      checkpointDue: false,
      db: staged,
      operations: capture.operations,
      publishesVisibleSnapshot: false,
      rowIds,
      state,
      writeCalls: capture.writeCalls,
    })
    const structuredMs = performance.now() - startedAt
    capture.release()
    disposeDatabase(staged)
    if (sample >= 0) {
      results.push({
        captureOverheadMs: structuredMs - sqlMs,
        envelopeBytes: Buffer.byteLength(prepared.envelopeBytes, "utf8"),
        executeMs,
        manifestBytes: Buffer.byteLength(prepared.publication.manifest, "utf8"),
        operations: prepared.envelope.operations.length,
        sqlBytes: encoded.reduce((total, text) => total + Buffer.byteLength(text, "utf8"), 0),
        sqlMs,
        sqlStageMs,
        stageMs,
        structuredMs,
      })
    }
  }
  print({ rssBeforeKiB, rssPeakKiB: process.resourceUsage().maxRSS, samples: results })
} else {
  throw new Error(`unknown mode ${mode}`)
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}
