// One independent writer process of the synthetic coordination workload (#13).
//
// Cycle, through the public GitDB API only, on one remote-authoritative handle:
//   refresh -> read a pending task -> conditionally claim it -> publish its completion.
//
// Every writer picks the lowest pending task it can see, so writers on one
// ref deliberately contend. On a typed conflict the worker does what an
// application should: refresh its existing handle (to the observed revision),
// re-read, re-evaluate and decide; a retry is always a new, explicit
// transaction. GitDB never re-runs a callback; the worker counts callback
// invocations to show it. Indeterminate outcomes are resolved explicitly
// through `resolvePendingPublication()` and reported separately.
//
// Config: GITDB_RA_TASK (JSON, no credentials). Output: JSON lines on stdout,
// `ready` after the open, then `report` at the end. The worker starts its
// cycles once `goFile` exists, so all writers start from the same moment.
import { access } from "node:fs/promises"
import { performance } from "node:perf_hooks"
import { GitDb, NativeGitPlaintextStore } from "../../dist/src/index.js"
import { GitSpawnRecorder } from "../compare/git-recorder.mjs"
import {
  claimStatements,
  completionStatements,
  gitCounts,
  outcomeOf,
  PENDING_SQL,
  serializeError,
  TASK_SQL,
} from "./ra-stats.mjs"

const config = JSON.parse(process.env.GITDB_RA_TASK ?? "{}")
const recorder = await GitSpawnRecorder.create()
recorder.install()
const out = (event) =>
  process.stdout.write(`${JSON.stringify({ worker: config.worker, ...event })}\n`)

const store = new NativeGitPlaintextStore({
  branch: config.branch,
  cacheDir: config.cacheDir,
  identity: config.identity,
  prefix: config.prefix,
  publication: "remoteAuthoritative",
  remote: config.remote,
  ...(config.gitBinary ? { gitBinary: config.gitBinary } : {}),
})

const timed = async (work) => {
  const mark = recorder.mark()
  const startedAt = performance.now()
  let error = null
  let value
  try {
    value = await work()
  } catch (caught) {
    error = caught
  }
  const ms = performance.now() - startedAt
  return { error, git: gitCounts(recorder.since(mark)), ms, startedAt, value }
}

const report = {
  attempts: [],
  confirmed: [],
  conflictRefreshes: [],
  cycleRefreshes: [],
  decisions: [],
  errors: [],
  indeterminate: [],
}

const opened = await timed(async () => await GitDb.open({ store }))
if (opened.error !== null) {
  out({ error: serializeError(opened.error), event: "error" })
  process.exitCode = 1
  process.stdout.write("", () => process.exit(1))
  await new Promise(() => {})
}
const db = opened.value
out({
  event: "ready",
  open: { git: opened.git, ms: opened.ms },
  revision: db.getRevision()?.revision ?? null,
})

for (;;) {
  try {
    await access(config.goFile)
    break
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}
const startedAt = performance.now()
const deadline = startedAt + (config.timeoutMs ?? 600_000)

let callbacks = 0
let freshFromConflict = false
let holding = null // a task this worker claimed and has not completed yet
let attempts = 0

while (attempts < (config.maxAttempts ?? 500) && performance.now() < deadline) {
  if (!freshFromConflict) {
    const refreshed = await timed(async () => await db.refresh())
    report.cycleRefreshes.push({
      error: refreshed.error === null ? null : serializeError(refreshed.error),
      git: refreshed.git,
      kind: refreshed.value?.materialization?.kind ?? null,
      ms: refreshed.ms,
    })
    if (refreshed.error !== null) {
      report.errors.push({ at: "refresh", error: serializeError(refreshed.error) })
      if (outcomeOf(refreshed.error) === "pending") await resolvePending("refresh")
      continue
    }
  }
  freshFromConflict = false

  let kind
  let task
  if (holding !== null) {
    kind = "completion"
    task = holding
  } else {
    const pending = await db.query(PENDING_SQL(config.limit))
    if (pending.length === 0) break
    kind = "claim"
    task = String(pending[0].id)
  }
  const statements =
    kind === "claim"
      ? claimStatements(task, config.worker)
      : completionStatements(task, config.worker)
  const before = db.getRevision()?.revision ?? null
  let wrote = false
  attempts += 1
  const attempt = await timed(
    async () =>
      await db.transaction(async (tx) => {
        callbacks += 1
        // Re-evaluate inside the transaction on the installed revision.
        const [row] = (await tx.execute(TASK_SQL(task))).rows
        const ok =
          kind === "claim"
            ? row?.status === "pending"
            : row?.status === "claimed" && row?.claimed_by === config.worker
        if (!ok) return false
        for (const sql of statements) await tx.execute(sql)
        wrote = true
        return true
      }),
  )
  const outcome = attempt.error === null ? (wrote ? "confirmed" : "noop") : outcomeOf(attempt.error)
  const record = {
    at: attempt.startedAt - startedAt,
    base: before,
    callbacks: 1,
    git: attempt.git,
    kind,
    ms: attempt.ms,
    outcome,
    revision: db.getRevision()?.revision ?? null,
    task,
    ...(attempt.error === null ? {} : { error: serializeError(attempt.error) }),
  }
  report.attempts.push(record)

  if (outcome === "confirmed") {
    report.confirmed.push({ kind, revision: record.revision, task, worker: config.worker })
    holding = kind === "claim" ? task : null
    continue
  }
  if (outcome === "noop") continue
  if (outcome === "conflict") {
    // Explicit: refresh the same handle to the observed revision, re-read,
    // re-evaluate, decide. Nothing is re-run implicitly.
    const observed = attempt.error.observed
    const target = observed?.status === "observed" ? observed.revision : null
    const refreshed = await timed(async () => await db.refresh(target === null ? {} : { target }))
    report.conflictRefreshes.push({
      error: refreshed.error === null ? null : serializeError(refreshed.error),
      git: refreshed.git,
      kind: refreshed.value?.materialization?.kind ?? null,
      ms: refreshed.ms,
      newerThanRequested: refreshed.value?.newerThanRequested ?? null,
      observed: observed?.status ?? null,
    })
    if (refreshed.error !== null) {
      report.errors.push({ at: "conflict refresh", error: serializeError(refreshed.error) })
      continue
    }
    freshFromConflict = true
    const [row] = await db.query(TASK_SQL(task))
    const decision =
      kind === "claim"
        ? row?.status === "pending"
          ? "retry claim"
          : "decline (claimed by another worker)"
        : row?.claimed_by === config.worker && row?.status === "claimed"
          ? "retry completion"
          : "abandon"
    report.decisions.push({ decision, kind, observedStatus: row?.status ?? null, task })
    if (decision === "abandon") holding = null
    continue
  }
  if (outcome === "indeterminate" || outcome === "pending") {
    const resolution = await resolvePending(kind)
    report.indeterminate.push({ kind, resolution, task, worker: config.worker })
    if (resolution === "committed" && kind === "claim") holding = task
    if (resolution === "committed" && kind === "completion") holding = null
    continue
  }
  report.errors.push({ at: kind, error: record.error })
  if (report.errors.length > 20) break
}

async function resolvePending(context) {
  const resolved = await timed(async () => await store.resolvePendingPublication())
  report.errors.push({
    at: `resolve after ${context}`,
    git: resolved.git,
    resolution: resolved.value ?? null,
    ...(resolved.error === null ? {} : { error: serializeError(resolved.error) }),
  })
  return resolved.value?.status ?? "unresolved"
}

const finishedAt = performance.now()
out({
  event: "report",
  report: {
    ...report,
    attemptsTotal: attempts,
    callbacks,
    elapsedMs: finishedAt - startedAt,
    finalRevision: db.getRevision()?.revision ?? null,
    holding,
    open: { git: opened.git, ms: opened.ms },
    timedOut: finishedAt >= deadline,
  },
})
recorder.uninstall()
// Exit only once the report is flushed: a pipe write is asynchronous, and
// exiting earlier truncates a large report.
process.stdout.write("", () => process.exit(0))
