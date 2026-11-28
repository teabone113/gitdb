// Workloads shared by the live GitHub and local-reference runs. Everything goes
// through the public `GitDb.open({ store })` entry point.
import { performance } from "node:perf_hooks"
import { summarizeCalls, traceStore } from "./instrumentation.mjs"
import { TABLE_NAME, TEAM_COUNT, writeTargets } from "./profiles.mjs"
import { aggregateHttp } from "./stats.mjs"

export const SNAPSHOT_POLICY = { mode: "everyMutation" }

export const HOT_QUERIES = [
  {
    key: "point-lookup",
    sql: (rows) => `SELECT * FROM ${TABLE_NAME} WHERE id = 'p${Math.floor(rows / 2)}'`,
  },
  { key: "indexed-filter", sql: () => `SELECT * FROM ${TABLE_NAME} WHERE team_id = 't3'` },
  {
    key: "group-count",
    sql: () => `SELECT team_id, COUNT(*) AS n FROM ${TABLE_NAME} GROUP BY team_id`,
  },
]

// Transport evidence for a slice of recorder events. The REST recorder yields
// `http`/`requests` (decoded request/response bodies); the Git spawn recorder
// used for the native store (#7) yields `git`/`gitCommands` instead.
export function transportFields(recorder, events) {
  if (recorder === undefined) return { http: null, requests: null }
  if (recorder.kind === "git") {
    return { git: recorder.aggregate(events), gitCommands: events.map((event) => ({ ...event })) }
  }
  return { http: aggregateHttp(events), requests: events }
}

export async function countRows(db) {
  const rows = await db.query(`SELECT COUNT(*) AS n FROM ${TABLE_NAME}`)
  return Number(rows[0]?.n ?? 0)
}

// One timed open: fresh store instance, GitDb.open, then a row-count query that
// proves the committed state was loaded.
export async function measureOpen({
  makeStore,
  recorder,
  expectedRows,
  hideVisibleSnapshot = false,
}) {
  // Imported lazily so the store-agnostic workloads load without a build.
  const { GitDb } = await import("../../dist/src/index.js")
  const calls = []
  const store = traceStore(makeStore(), { calls, hideVisibleSnapshot, recorder })
  const mark = recorder?.mark() ?? 0
  const startedAt = performance.now()
  const db = await GitDb.open({ snapshotPolicy: SNAPSHOT_POLICY, store })
  const openMs = performance.now() - startedAt
  const rowCount = await countRows(db)
  const ms = performance.now() - startedAt
  if (rowCount !== expectedRows) {
    throw new Error(`open returned ${rowCount} rows, expected ${expectedRows}`)
  }
  const events = recorder?.since(mark) ?? []
  return {
    calls,
    db,
    sample: {
      ...transportFields(recorder, events),
      ms,
      openMs,
      rowCount,
      storeCalls: [...calls],
      storeSummary: summarizeCalls(calls),
    },
  }
}

export async function measureHotQueries({ db, rows, recorder, samples, warmup }) {
  const results = {}
  for (const query of HOT_QUERIES) {
    const sql = query.sql(rows)
    for (let index = 0; index < warmup; index += 1) await db.query(sql)
    const mark = recorder?.mark() ?? 0
    const timings = []
    let resultRows = 0
    for (let index = 0; index < samples; index += 1) {
      const startedAt = performance.now()
      const out = await db.query(sql)
      timings.push(performance.now() - startedAt)
      resultRows = out.length
    }
    const events = recorder?.since(mark) ?? []
    const transport = transportFields(recorder, events)
    results[query.key] = {
      git: transport.git,
      http: transport.http,
      resultRows,
      sql,
      timingsMs: timings,
    }
  }
  return results
}

// Write samples: k=1 uses the single-statement path (db.execute), k>1 uses
// db.transaction with k UPDATE statements. Returns samples plus expected state:
// a sample's revisions enter `expected` only after its write succeeds, so a failed
// write never hides an earlier successful revision of the same row.
export async function measureWrites({
  db,
  rows,
  recorder,
  storeCalls,
  plan,
  paceMs,
  revisionBase,
}) {
  const expected = new Map()
  const samples = []
  let revision = revisionBase
  let offset = 0
  let lastStart = 0
  for (const { mutations, samples: count } of plan) {
    for (let sample = 0; sample < count; sample += 1) {
      const wait = lastStart + paceMs - performance.now()
      if (wait > 0) await sleep(wait)
      const statements = writeStatements({ mutations, offset, revision, rows, sample })
      revision += mutations
      lastStart = performance.now()
      samples.push(
        await measureWriteSample({ db, expected, recorder, sample, statements, storeCalls }),
      )
    }
    offset += count * mutations
  }
  return { expected, samples }
}

// The UPDATE statements for one write sample: `mutations` distinct rows, each set
// to the next revision after `revision`.
export function writeStatements({ mutations, offset, revision, rows, sample }) {
  return writeTargets({ mutations, offset, rows, sample }).map((id, index) => ({
    id,
    revision: revision + index + 1,
    sql: `UPDATE ${TABLE_NAME} SET revision = ${revision + index + 1} WHERE id = '${id}'`,
  }))
}

// One timed write transaction on an open database. `expected` gains the
// statements' revisions only if the write succeeds.
export async function measureWriteSample({
  db,
  expected,
  recorder,
  sample,
  statements,
  storeCalls,
}) {
  const mutations = statements.length
  const callMark = storeCalls.length
  const mark = recorder?.mark() ?? 0
  const startedAt = performance.now()
  let error = null
  try {
    if (mutations === 1) {
      await db.execute(statements[0].sql)
    } else {
      await db.transaction(async (transaction) => {
        for (const statement of statements) await transaction.execute(statement.sql)
      })
    }
    for (const statement of statements) expected.set(statement.id, statement.revision)
  } catch (caught) {
    error = errorMessage(caught)
  }
  const ms = performance.now() - startedAt
  const snapshotError = db.getEngine().getLastVisibleSnapshotError()
  const events = recorder?.since(mark) ?? []
  const calls = storeCalls.slice(callMark)
  return {
    error,
    ...transportFields(recorder, events),
    ms,
    mutations,
    sample,
    snapshotError: snapshotError === undefined ? null : errorMessage(snapshotError),
    storeCalls: calls,
    storeSummary: summarizeCalls(calls),
  }
}

export async function verifyCommittedState({ db, expected }) {
  const mismatches = []
  for (const [id, revision] of expected) {
    const rows = await db.query(`SELECT * FROM ${TABLE_NAME} WHERE id = '${id}'`)
    const actual = rows[0]?.revision
    if (actual !== revision) mismatches.push({ actual: actual ?? null, expected: revision, id })
  }
  const teams = await db.query(`SELECT team_id, COUNT(*) AS n FROM ${TABLE_NAME} GROUP BY team_id`)
  return { checkedRows: expected.size, mismatches, teams: teams.length === TEAM_COUNT }
}

export function errorMessage(error) {
  if (error instanceof Error) {
    const status = "status" in error ? ` (status ${error.status})` : ""
    return `${error.name}: ${error.message}${status}`.slice(0, 500)
  }
  return String(error).slice(0, 500)
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}
