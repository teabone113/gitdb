// Pure helpers for the local-first benchmark (#20). No build, no network.
import { summarize } from "../baseline/stats.mjs"
import { NETWORK_COMMANDS } from "../compare/git-recorder.mjs"

// Publication modes compared on the same fixture, history, snapshot policy and
// durability settings. `sync` is the Phase 1 synchronous native Git store.
export const MODES = ["sync", "manual", "automatic"]

// Phase 2 engineering targets (#14/#20): medians under comparable conditions.
// The network figure is mandatory, not a median target.
export const PHASE2_TARGETS = {
  hotQueryMs: 1,
  localTransactionMs: 200,
  networkOperationsPerLocalTransaction: 0,
  warmLocalReopenMs: 100,
}

// The Phase 1 live GitHub reference these targets were set against
// (docs/compare/README.md, run 20261128T022454Z, p1-small native medians).
export const PHASE1_REFERENCE = {
  networkOperationsPerTransaction: 2,
  singleTransactionMs: 3948,
  warmReopenMs: 933,
}

// Classifies the code path that spawned a Git process from its stack: the
// local-first synchronizer (background or explicit publication) or anything
// else in the store (the open/query/commit path). Only module names are kept.
export function spawnOrigin(stack = new Error().stack ?? "") {
  return stack.includes("native-git-synchronizer") ? "publication" : "store"
}

// Captures a deep enough stack for `spawnOrigin` without leaving the limit raised.
export function captureOrigin() {
  const previous = Error.stackTraceLimit
  Error.stackTraceLimit = 80
  try {
    return spawnOrigin(new Error().stack ?? "")
  } finally {
    Error.stackTraceLimit = previous
  }
}

export function isNetwork(event) {
  return NETWORK_COMMANDS.has(event.command)
}

// Network processes in a window, split by origin. `transactionPath` counts any
// network process that was not spawned by the synchronizer; for local-first it
// must be zero. `background` counts publication processes that overlapped.
export function networkSplit(events) {
  const network = events.filter(isNetwork)
  const background = network.filter((event) => event.origin === "publication")
  const local = events.filter((event) => !isNetwork(event))
  return {
    background: background.length,
    backgroundMs: background.reduce((sum, event) => sum + event.ms, 0),
    // Local Git processes in the window: the store's own, and independent
    // background publication work (status, attempt records) that overlapped.
    localBackground: local.filter((event) => event.origin === "publication").length,
    localStore: local.filter((event) => event.origin !== "publication").length,
    total: network.length,
    transactionPath: network.length - background.length,
  }
}

export function stats(values) {
  return summarize(values.filter((value) => typeof value === "number" && Number.isFinite(value)))
}

// Index of the latest transition confirmed by a confirmed cycle whose candidate
// is `candidate`, given the commits in local order. -1 when unknown.
export function confirmedIndex(commits, candidate) {
  return commits.lastIndexOf(candidate)
}

// Assigns each local commit (in order) the time its publication was confirmed,
// from confirmed cycles `{ at, candidate }`; commits are linear, so a confirmed
// candidate also confirms every earlier commit.
export function confirmationTimes(commits, confirmations) {
  const out = commits.map(() => null)
  let covered = -1
  for (const { at, candidate } of [...confirmations].sort((left, right) => left.at - right.at)) {
    const index = confirmedIndex(commits, candidate)
    for (let next = covered + 1; next <= index; next += 1) out[next] = at
    covered = Math.max(covered, index)
  }
  return out
}

// Confirmed publication throughput: commits confirmed upstream per second
// between the first write's start and the last confirmation.
export function throughput(commits, elapsedMs) {
  if (!(elapsedMs > 0)) return null
  return (commits * 1000) / elapsedMs
}

// Target evaluation for one profile's evidence. Each row reports the measured
// median (or count), the target and whether it was met; nothing is inferred
// for a metric without samples.
export function evaluateTargets({ hotQueryMedians, mode, networkPerTransaction, reopen, write1 }) {
  const row = (metric, measured, target, compare) => ({
    measured,
    met: measured === null || measured === undefined ? null : compare(measured, target),
    metric,
    mode,
    target,
  })
  return [
    row("warmLocalReopenMs (median)", reopen, PHASE2_TARGETS.warmLocalReopenMs, (a, b) => a < b),
    row(
      "localTransactionMs, 1 mutation (median)",
      write1,
      PHASE2_TARGETS.localTransactionMs,
      (a, b) => a < b,
    ),
    row(
      "hotQueryMs (worst median)",
      hotQueryMedians.length === 0 ? null : Math.max(...hotQueryMedians),
      PHASE2_TARGETS.hotQueryMs,
      (a, b) => a < b,
    ),
    row(
      "network operations on the transaction path (max per transaction)",
      networkPerTransaction,
      PHASE2_TARGETS.networkOperationsPerLocalTransaction,
      (a, b) => a === b,
    ),
  ]
}

// Replaces absolute paths so local directory names never reach evidence.
export function redactPaths(value, roots) {
  let text = typeof value === "string" ? value : JSON.stringify(value)
  for (const [root, label] of roots) {
    if (root) text = text.split(root).join(label)
  }
  return typeof value === "string" ? text : JSON.parse(text)
}

// Factory workload: the states every synthetic workflow moves through, one
// transaction per transition (an UPDATE of the workflow row and an INSERT of
// its event row).
export const FACTORY_STATES = [
  "queued",
  "claimed",
  "planning",
  "implementing",
  "testing",
  "review",
  "done",
]

export const FACTORY_SCHEMA = [
  "CREATE TABLE workflows (id STRING PRIMARY KEY, state STRING, owner STRING, version INT)",
  "CREATE TABLE workflow_events (id STRING PRIMARY KEY, workflow_id STRING, seq INT, from_state STRING, to_state STRING, owner STRING)",
]

export function workflowId(index) {
  return `wf${String(index).padStart(3, "0")}`
}

// The statements of transition `step` (1-based) of workflow `index`.
export function transitionStatements({ index, owner, step }) {
  const id = workflowId(index)
  const from = FACTORY_STATES[step - 1]
  const to = FACTORY_STATES[step]
  if (from === undefined || to === undefined) throw new Error(`no transition ${step}`)
  return [
    `UPDATE workflows SET state = '${to}', owner = '${owner}', version = ${step} WHERE id = '${id}'`,
    `INSERT INTO workflow_events VALUES ('${id}-${step}', '${id}', ${step}, '${from}', '${to}', '${owner}')`,
  ]
}

// Round-robin order: every workflow takes transition 1, then 2, and so on.
export function transitionPlan({ workflows, transitions }) {
  const plan = []
  for (let step = 1; step <= transitions; step += 1) {
    for (let index = 0; index < workflows; index += 1) plan.push({ index, step })
  }
  return plan
}

// Checks a factory database's committed state after handover: every workflow
// at its final state and version, and exactly one event per transition.
export function verifyFactoryState({ events, transitions, workflows, rows }) {
  const problems = []
  const final = FACTORY_STATES[transitions]
  for (let index = 0; index < workflows; index += 1) {
    const id = workflowId(index)
    const row = rows.find((candidate) => candidate.id === id)
    if (row?.state !== final || row?.version !== transitions) {
      problems.push(`${id}: ${row?.state ?? "missing"}@${row?.version ?? "?"}`)
    }
    const seqs = events
      .filter((event) => event.workflow_id === id)
      .map((event) => event.seq)
      .sort((left, right) => left - right)
    const expected = Array.from({ length: transitions }, (_, step) => step + 1)
    if (JSON.stringify(seqs) !== JSON.stringify(expected)) {
      problems.push(`${id}: events ${JSON.stringify(seqs)}`)
    }
  }
  return { events: events.length, ok: problems.length === 0, problems, workflows: rows.length }
}
