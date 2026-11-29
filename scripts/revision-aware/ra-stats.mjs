// Pure helpers for the Phase 3 revision-aware verification and benchmark (#13).
// No build, no network: the focused harness tests import this module directly.
import { summarize } from "../baseline/stats.mjs"
import { NETWORK_COMMANDS } from "../compare/git-recorder.mjs"

// Publication modes compared on the same fixture, history, snapshot policy and
// Git environment. `sync` is Phase 1, `localFirst` the Phase 2 manual mode
// (local acknowledgement, then an explicit flush), `remoteAuthoritative` Phase 3.
export const MODES = ["sync", "localFirst", "remoteAuthoritative"]

export const WRITER_COUNTS = [1, 4, 16]

// The synthetic task table of the coordination workload. `claims` and
// `completions` have no key on purpose: a duplicated claim or completion
// would be visible in the committed state instead of being rejected.
export const TASK_SCHEMA = [
  "CREATE TABLE tasks (id STRING PRIMARY KEY, ord INT, status STRING, claimed_by STRING, completed_by STRING)",
  "CREATE TABLE claims (task_id STRING, worker STRING)",
  "CREATE TABLE completions (task_id STRING, worker STRING)",
]

export function taskId(ord) {
  return `task-${String(ord).padStart(3, "0")}`
}

export function taskSeedStatements(count) {
  const values = []
  for (let ord = 0; ord < count; ord += 1)
    values.push(`('${taskId(ord)}', ${ord}, 'pending', '', '')`)
  return [
    `INSERT INTO tasks (id, ord, status, claimed_by, completed_by) VALUES ${values.join(", ")}`,
  ]
}

export const PENDING_SQL = (limit) =>
  `SELECT id, ord FROM tasks WHERE status = 'pending' AND ord < ${limit} ORDER BY ord`
export const TASK_SQL = (id) => `SELECT * FROM tasks WHERE id = '${id}'`

export function claimStatements(id, worker) {
  return [
    `UPDATE tasks SET status = 'claimed', claimed_by = '${worker}' WHERE id = '${id}' AND status = 'pending'`,
    `INSERT INTO claims (task_id, worker) VALUES ('${id}', '${worker}')`,
  ]
}

export function completionStatements(id, worker) {
  return [
    `UPDATE tasks SET status = 'done', completed_by = '${worker}' WHERE id = '${id}' AND status = 'claimed' AND claimed_by = '${worker}'`,
    `INSERT INTO completions (task_id, worker) VALUES ('${id}', '${worker}')`,
  ]
}

// Worker names are SQL literals and ref components: keep them trivially safe.
export function workerName(index) {
  return `w${String(index).padStart(2, "0")}`
}

// Classifies an error thrown by a revision-aware write, by its class name, so
// the classification works on errors serialized from child processes too.
export function outcomeOf(error) {
  if (error === null || error === undefined) return "confirmed"
  const name = typeof error === "string" ? error : error.name
  if (name === "GitDbRevisionConflictError") return "conflict"
  if (name === "GitDbPublicationUncertainError") return "indeterminate"
  if (name === "GitDbPublicationPendingError") return "pending"
  if (name === "GitDbPublicationRejectedError") return "rejected"
  return "failed"
}

// Network and local Git processes in one recorded window.
export function gitCounts(events) {
  let fetches = 0
  let pushes = 0
  let pushesOk = 0
  let network = 0
  let networkMs = 0
  let local = 0
  for (const event of events) {
    if (NETWORK_COMMANDS.has(event.command)) {
      network += 1
      networkMs += event.ms
      if (event.command === "fetch") fetches += 1
      if (event.command === "push") {
        pushes += 1
        if (event.exitCode === 0) pushesOk += 1
      }
    } else {
      local += 1
    }
  }
  return { fetches, local, network, networkMs, pushes, pushesOk }
}

export function stats(values) {
  return summarize(values.filter((value) => typeof value === "number" && Number.isFinite(value)))
}

// Median/p95 of latency and of network operation counts for a list of samples
// `{ ms, git: { network, fetches, pushes } }`.
export function distribution(samples) {
  return {
    fetches: stats(samples.map((sample) => sample.git?.fetches)),
    ms: stats(samples.map((sample) => sample.ms)),
    n: samples.length,
    network: stats(samples.map((sample) => sample.git?.network)),
    pushes: stats(samples.map((sample) => sample.git?.pushes)),
  }
}

export function rate(part, whole) {
  return whole > 0 ? part / whole : null
}

export function throughput(count, elapsedMs) {
  return elapsedMs > 0 ? (count * 1000) / elapsedMs : null
}

// Audits the committed task state against what the workers reported.
//
// - `tasks`, `claims`, `completions`: rows read from a cold open of the ref.
// - `reported`: per worker, the writes it saw confirmed, as
//   `{ kind: "claim" | "completion", task, worker }`, and its own writes whose
//   outcome was indeterminate, as `{ kind, task, worker, resolution }`, where
//   `resolution` is `committed` / `notCommitted` only when resolution named
//   exactly that worker's attempt and candidate, and `unresolved` otherwise.
//   Another process's pending attempt is never reported as a worker's write.
// - `limit`: the tasks the scenario was meant to process (ord < limit).
//
// Healthy means: every task in scope is done, has exactly one claim and one
// completion by the same worker that `tasks` records, every reported confirmed
// write and every write resolved `committed` is present, no write resolved
// `notCommitted` is present, nothing is present that no worker reported
// (confirmed, resolved committed, or still unresolved, which is counted
// separately), and no task outside the scope was touched.
export function auditTasks({ tasks, claims, completions, reported, limit }) {
  const problems = []
  const inScope = tasks.filter((task) => Number(task.ord) < limit)
  const outOfScope = tasks.filter((task) => Number(task.ord) >= limit)
  const claimsBy = groupBy(claims, (row) => row.task_id)
  const completionsBy = groupBy(completions, (row) => row.task_id)
  let exactlyOneClaim = 0
  for (const task of inScope) {
    const taskClaims = claimsBy.get(task.id) ?? []
    const taskCompletions = completionsBy.get(task.id) ?? []
    if (taskClaims.length === 1) exactlyOneClaim += 1
    else problems.push(`${task.id}: ${taskClaims.length} claims`)
    if (taskCompletions.length !== 1)
      problems.push(`${task.id}: ${taskCompletions.length} completions`)
    if (task.status !== "done") problems.push(`${task.id}: status ${task.status}`)
    const claimant = taskClaims[0]?.worker
    if (claimant !== undefined && task.claimed_by !== claimant) {
      problems.push(`${task.id}: claimed_by ${task.claimed_by} but claim row by ${claimant}`)
    }
    if (taskCompletions[0] !== undefined && taskCompletions[0].worker !== claimant) {
      problems.push(`${task.id}: completed by ${taskCompletions[0].worker}, claimed by ${claimant}`)
    }
  }
  for (const task of outOfScope) {
    if (task.status !== "pending" || (claimsBy.get(task.id) ?? []).length > 0) {
      problems.push(`${task.id}: outside the scenario but ${task.status}`)
    }
  }
  const committed = new Set([
    ...claims.map((row) => `claim:${row.task_id}:${row.worker}`),
    ...completions.map((row) => `completion:${row.task_id}:${row.worker}`),
  ])
  const confirmed = reported.filter((write) => write.resolution === undefined)
  const indeterminate = reported.filter((write) => write.resolution !== undefined)
  const keyOf = (write) => `${write.kind}:${write.task}:${write.worker}`
  const confirmedKeys = new Set(confirmed.map(keyOf))
  let verifiedConfirmed = 0
  for (const write of confirmed) {
    if (committed.has(keyOf(write))) verifiedConfirmed += 1
    else problems.push(`reported confirmed ${keyOf(write)} is not committed`)
  }
  const byResolution = (resolution) =>
    new Set(indeterminate.filter((write) => write.resolution === resolution).map(keyOf))
  const resolvedCommitted = byResolution("committed")
  const resolvedNotCommitted = byResolution("notCommitted")
  const unresolved = new Set(
    indeterminate
      .filter((write) => write.resolution !== "committed" && write.resolution !== "notCommitted")
      .map(keyOf),
  )
  let verifiedResolvedCommitted = 0
  for (const key of resolvedCommitted) {
    if (committed.has(key)) verifiedResolvedCommitted += 1
    else problems.push(`resolved committed ${key} is not committed`)
  }
  let committedUnresolved = 0
  for (const key of committed) {
    if (resolvedNotCommitted.has(key) && !confirmedKeys.has(key) && !resolvedCommitted.has(key)) {
      problems.push(`resolved not committed ${key} is committed`)
    } else if (unresolved.has(key) && !confirmedKeys.has(key) && !resolvedCommitted.has(key)) {
      committedUnresolved += 1
    } else if (!confirmedKeys.has(key) && !resolvedCommitted.has(key)) {
      problems.push(`committed ${key} was reported by no worker`)
    }
  }
  const confirmedCompletions = confirmed.filter(
    (write) => write.kind === "completion" && committed.has(keyOf(write)),
  ).length
  return {
    claims: claims.length,
    committedUnresolved,
    completions: completions.length,
    confirmedReported: confirmed.length,
    exactlyOneClaim,
    healthy: problems.length === 0,
    indeterminate: indeterminate.length,
    indeterminateUnresolved: unresolved.size,
    problems,
    tasksInScope: inScope.length,
    verifiedConfirmed,
    verifiedConfirmedCompletions: confirmedCompletions,
    verifiedResolvedCommitted,
  }
}

function countBy(rows, key) {
  const out = {}
  for (const row of rows) out[key(row)] = (out[key(row)] ?? 0) + 1
  return out
}

function groupBy(rows, key) {
  const out = new Map()
  for (const row of rows) {
    const list = out.get(key(row)) ?? []
    list.push(row)
    out.set(key(row), list)
  }
  return out
}

// Scenario layout of the coordination workload: `sameRef` puts all writers on
// one ref over `writers * tasksPerWriter` tasks; `independent` gives every
// writer its own ref over `tasksPerWriter` tasks.
export function taskScenarios({ writerCounts, tasksPerWriter, sharedCache = true }) {
  const out = []
  for (const writers of writerCounts) {
    out.push({ cache: "separate", layout: "sameRef", tasksPerWriter, writers })
    if (sharedCache && writers > 1) {
      out.push({ cache: "shared", layout: "sameRef", tasksPerWriter, writers })
    }
    out.push({ cache: "separate", layout: "independent", tasksPerWriter, writers })
  }
  return out.map((scenario) => ({
    ...scenario,
    key: `${scenario.layout}-${scenario.cache}-w${scenario.writers}`,
    limit: scenario.layout === "sameRef" ? scenario.writers * tasksPerWriter : tasksPerWriter,
    refs: scenario.layout === "sameRef" ? 1 : scenario.writers,
  }))
}

// Summarizes the worker reports of one scenario. Only writes verified against
// the committed state (`audit.verifiedConfirmed`) count towards throughput.
export function summarizeScenario({ workers, elapsedMs, audits }) {
  const all = (key) => workers.flatMap((worker) => worker[key] ?? [])
  const attempts = all("attempts")
  const successes = attempts.filter((attempt) => attempt.outcome === "confirmed")
  const conflicts = attempts.filter((attempt) => attempt.outcome === "conflict")
  // Indeterminate: this worker's own write whose outcome was unknown. A write
  // refused because some attempt was pending (`pending`) published nothing and
  // is a definite refusal, counted separately.
  const indeterminate = attempts.filter((attempt) => attempt.outcome === "indeterminate")
  const refusedPending = attempts.filter((attempt) => attempt.outcome === "pending")
  const failed = attempts.filter(
    (attempt) => attempt.outcome === "failed" || attempt.outcome === "rejected",
  )
  // `null` when no audit records `key` (evidence written before the field existed).
  const total = (key) =>
    audits.some((audit) => typeof audit[key] === "number")
      ? audits.reduce((sum, audit) => sum + (audit[key] ?? 0), 0)
      : null
  const verified = total("verifiedConfirmed")
  const extraNetworkOnSuccess = successes.filter(
    (attempt) => attempt.git.network !== 1 || attempt.git.pushes !== 1 || attempt.git.fetches !== 0,
  )
  // The workers' own callback counters (one per worker, counted inside the
  // callback). Evidence before the #13 review recorded a constant 1 in each
  // attempt record, so only these totals are measured there.
  const callbacks = workers.reduce(
    (sum, worker) =>
      sum +
      (typeof worker.callbacks === "number"
        ? worker.callbacks
        : (worker.attempts ?? []).reduce((n, attempt) => n + (attempt.callbacks ?? 0), 0)),
    0,
  )
  return {
    attempts: attempts.length,
    callbacks,
    callbacksPerAttempt: rate(callbacks, attempts.length),
    conflictDetection: distribution(conflicts),
    conflictRate: rate(conflicts.length, attempts.length),
    conflictRefresh: distribution(all("conflictRefreshes")),
    conflicts: conflicts.length,
    cycleRefresh: distribution(all("cycleRefreshes")),
    elapsedMs,
    // Errors outside write attempts (failed refreshes, explicit resolutions), by kind.
    errors: all("errors").filter(
      (entry) =>
        !String(entry.at).startsWith("resolve after") &&
        entry.at !== "claim" &&
        entry.at !== "completion",
    ).length,
    errorsByKind: countBy(
      all("errors").filter(
        (entry) =>
          !String(entry.at).startsWith("resolve after") &&
          entry.at !== "claim" &&
          entry.at !== "completion",
      ),
      (entry) => `${entry.at}: ${entry.error?.name ?? "unknown"}`,
    ),
    failed: failed.length,
    // Correctness: the committed state matches the confirmed writes exactly.
    // Definite failures (nothing published) are counted separately in `failed`.
    healthy: audits.every((audit) => audit.healthy),
    failedByError: countBy(failed, (attempt) => attempt.error?.name ?? "unknown"),
    indeterminate: indeterminate.length,
    // Own indeterminate writes resolved committed and present in the committed
    // state: reported separately, never part of the confirmed throughput.
    indeterminateResolvedCommitted: total("verifiedResolvedCommitted"),
    indeterminateUnresolved: total("indeterminateUnresolved"),
    refusedPending: refusedPending.length,
    successfulWrite: distribution(successes),
    successesWithExtraNetwork: extraNetworkOnSuccess.length,
    tasksCompleted: audits.reduce((sum, audit) => sum + audit.completions, 0),
    // Completions in the committed state, whatever confirmed them.
    tasksPerSecond: throughput(
      audits.reduce((sum, audit) => sum + audit.completions, 0),
      elapsedMs,
    ),
    // Completions the completing worker saw confirmed and the committed state holds.
    tasksCompletedConfirmed: total("verifiedConfirmedCompletions"),
    confirmedTasksPerSecond:
      total("verifiedConfirmedCompletions") === null
        ? null
        : throughput(total("verifiedConfirmedCompletions"), elapsedMs),
    verifiedConfirmedWrites: verified,
    verifiedConfirmedWritesPerSecond: throughput(verified, elapsedMs),
  }
}

// Replaces absolute paths so local directory names never reach evidence.
export function redactPaths(value, roots) {
  let text = typeof value === "string" ? value : JSON.stringify(value)
  for (const [root, label] of roots) {
    if (root) text = text.split(root).join(label)
  }
  return typeof value === "string" ? text : JSON.parse(text)
}

// Serializes a GitDB error with the typed fields the revision-aware API
// exposes, never with a stack or environment.
export function serializeError(error) {
  if (!(error instanceof Error)) return { message: String(error).slice(0, 500), name: "Error" }
  const out = { message: error.message.slice(0, 500), name: error.name }
  for (const key of [
    "ref",
    "expectedRevision",
    "observed",
    "candidateRevision",
    "attemptId",
    "reason",
    "kind",
    "problem",
    "target",
  ]) {
    if (key in error && error[key] !== undefined) out[key] = error[key]
  }
  return out
}
