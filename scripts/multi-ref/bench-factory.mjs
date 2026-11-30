// Multi-database factory workload benchmark (#33).
//
//   corepack pnpm build && node scripts/multi-ref/bench-factory.mjs \
//     [--workers 1,4,16] [--tasks 16] [--out evidence/multi-ref]
//     [--target local|rehearsal|github] [--run-id <id>] [--max-live-refs <n>]
//     [--preflight-only]
//
// Default (`--target local`): hermetic, one fresh reftable bare remote per
// worker count (below). `--target rehearsal|github`: the live pipeline of
// live-target.mjs (gate, credential, preflight of identity, privacy and a
// fresh namespace, final checks) with the same workload and audit; each
// worker count uses its own sub-namespace
// `refs/gitdb-bench-live/<run id>/factory/w<n>/{tasks,runs}/` of one remote
// (`sum(tasks + n)` refs in all, bounded by `--max-live-refs`), the audit
// reads a read-only mirror of the namespace, and remote object growth is not
// measured. The harness opts in to GitHub group publication only for the
// benchmark namespace.
//
// The Phase 2 synthetic factory (scripts/local-first/run-local-first.mjs:
// `queued -> claimed -> planning -> implementing -> testing -> review ->
// done`, one transaction per transition) extended to Phase 4 databases: one
// task database per task (`refs/gitdb-factory/tasks/t<i>`: the task row with
// its lease holder and version, and one event row per transition) and one run
// database per worker (`refs/gitdb-factory/runs/<worker>`: one run row per
// claimed task and one run-step row per transition). Every transition is one
// public `transactAcross` over the task and the worker's run database (the
// certified atomic push to a reftable bare remote over file://), so the
// worker's run record and the task's lease change together or not at all:
//
// - claim: only a queued, unleased task; sets holder and lease version and
//   creates the run row;
// - step: only with the worker's own lease (holder and version), re-read
//   inside the transaction;
// - completion: `done`, releases the lease and completes the run row.
//
// Workers (independent caches, each with handles of every task database and
// its own run database, all opened before the start) each repeatedly pick
// the lowest queued task they can see and drive it to `done`. On a
// `GitDbMultiRefConflictError` the worker refreshes the same handles with
// `refreshConflictedHandles`, re-reads, re-evaluates and retries explicitly
// (a lost claim is abandoned; GitDB never re-runs a callback). The same tasks
// (`--tasks`, matched logical work: 6 transitions each) are completed for
// every worker count; the workers run as concurrent async loops in one Node
// process (Git work runs in child processes).
//
// Durability: remote-authoritative. A transition is acknowledged only after
// the atomic push was acknowledged, so its acknowledgement IS the remote
// confirmation (no separate confirmation phase exists in this mode; the
// local-first ack/confirmation split is the Phase 2 factory in
// docs/local-first). Reported: per-transition latency (median/p95), confirmed
// transitions per second, conflicts, explicit retries, abandoned claims,
// unknown outcomes, pushes and other network operations (a logging
// `gitBinary` wrapper per worker), the remote's object growth (bytes received
// by the local transport; no wire counter exists for file://), and the audit:
// every task done exactly once with one lease, six events, one completed run
// by the lease holder, no orphaned run, no merge, each transaction id on
// exactly one task ref and one run ref, no pending group record in any cache.
import { execFile } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { arch, cpus, platform, release, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { z } from "zod"
import { assertNoSecrets, summarize } from "../baseline/stats.mjs"
import {
  evidenceName,
  LiveGateRefused,
  liveNamespace,
  parseTargetArgs,
  prepareLiveTarget,
} from "./live-target.mjs"

const run = promisify(execFile)
const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)))
const args = process.argv.slice(2)
const option = (name, fallback) => {
  const index = args.indexOf(name)
  return index === -1 ? fallback : args[index + 1]
}
const WORKERS = option("--workers", "1,4,16")
  .split(",")
  .map((value) => Number.parseInt(value, 10))
const TASKS = Number.parseInt(option("--tasks", "16"), 10)
const outDir = resolve(repoRoot, option("--out", "evidence/multi-ref"))
const flag = (name) => args.includes(name)
const retryUnchangedOnce = flag("--retry-unchanged-once")
const { live, maxLiveRefs, preflightOnly, runId, target } = parseTargetArgs(option, flag)

Object.assign(process.env, {
  GIT_AUTHOR_EMAIL: "bench@gitdb.invalid",
  GIT_AUTHOR_NAME: "GitDB bench",
  GIT_COMMITTER_EMAIL: "bench@gitdb.invalid",
  GIT_COMMITTER_NAME: "GitDB bench",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
})

const {
  defineTable,
  GitDb,
  GitDbGroupPublicationUncertainError,
  GitDbGroupTransportUnsupportedError,
  GitDbMultiRefConflictError,
  NativeGitPlaintextStore,
  readPendingGroupPublications,
  refreshConflictedHandles,
  resolveGroupPublication,
  transactAcross,
} = await import("../../dist/src/index.js")

const STATES = ["queued", "claimed", "planning", "implementing", "testing", "review", "done"]
const Task = defineTable({
  columns: { holder: "STRING", id: "STRING", lease: "INT", state: "STRING", step: "INT" },
  name: "tasks",
  primaryKey: "id",
  row: z.object({
    holder: z.string(),
    id: z.string(),
    lease: z.number(),
    state: z.string(),
    step: z.number(),
  }),
})
const TaskEvent = defineTable({
  columns: { id: "STRING", lease: "INT", state: "STRING", worker: "STRING" },
  name: "task_events",
  primaryKey: "id",
  row: z.object({ id: z.string(), lease: z.number(), state: z.string(), worker: z.string() }),
})
const Run = defineTable({
  columns: { id: "STRING", state: "STRING", steps: "INT", task: "STRING" },
  name: "runs",
  primaryKey: "id",
  row: z.object({ id: z.string(), state: z.string(), steps: z.number(), task: z.string() }),
})
const RunStep = defineTable({
  columns: { id: "STRING", run: "STRING", state: "STRING" },
  name: "run_steps",
  primaryKey: "id",
  row: z.object({ id: z.string(), run: z.string(), state: z.string() }),
})
const liveRoot = live ? liveNamespace(runId, "factory").bench : null
/** Ref root of one worker count: per-scenario remote (local) or sub-namespace (live). */
const scenarioRoot = (workerCount) => (live ? `${liveRoot}w${workerCount}/` : "refs/gitdb-factory/")
const workerNames = (workerCount) =>
  Array.from({ length: workerCount }, (_, i) => `w${String(i).padStart(2, "0")}`)
const plannedRefs = WORKERS.flatMap((workerCount) => [
  ...Array.from({ length: TASKS }, (_, i) => `${scenarioRoot(workerCount)}tasks/t${i}`),
  ...workerNames(workerCount).map((name) => `${scenarioRoot(workerCount)}runs/${name}`),
])
const NETWORK = /(?:^| )(fetch|push|ls-remote|clone)(?: |$)/

const scratch = await mkdtemp(join(tmpdir(), "gitdb-factory-bench-"))
const realGit = (await run("sh", ["-c", "command -v git"])).stdout.trim()
const git = async (argv) =>
  (await run(realGit, argv, { maxBuffer: 64 * 1024 * 1024 })).stdout.trim()

const command = `node scripts/multi-ref/bench-factory.mjs ${args.join(" ")}`.trim()
const revision = (await run("git", ["-C", repoRoot, "rev-parse", "HEAD"])).stdout.trim()
const dirty = (await run("git", ["-C", repoRoot, "status", "--porcelain"])).stdout.trim() !== ""
const stamp = new Date()
  .toISOString()
  .replace(/[-:]/g, "")
  .replace(/\.\d+Z$/, "Z")
const environment = async (transport) => ({
  arch: arch(),
  cpu: cpus()[0]?.model,
  cpus: cpus().length,
  git: (await run(realGit, ["--version"])).stdout.trim(),
  node: process.version,
  os: `${platform()} ${release()}`,
  transport,
})
let secrets = []
async function writeEvidence(body) {
  await mkdir(outDir, { recursive: true })
  const file = join(outDir, evidenceName({ runId, stamp, suffix: "factory", target }))
  const serialized = `${JSON.stringify(body, null, 2)}\n`.replaceAll(scratch, "<tmp>")
  assertNoSecrets(serialized, secrets)
  await writeFile(file, serialized)
  return file
}

let liveContext = null
let storeOptions = {}
if (live) {
  const gateLog = join(scratch, "gate.log")
  const gateWrapper = join(scratch, "gate-git")
  await writeFile(gateLog, "")
  await writeFile(
    gateWrapper,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${gateLog}'\nexec '${realGit}' "$@"\n`,
  )
  await chmod(gateWrapper, 0o755)
  const { NativeGitGroupPublisher } = await import(
    "../../dist/src/native-git/native-git-group-publication.js"
  )
  try {
    liveContext = await prepareLiveTarget({
      bench: "factory",
      lib: {
        GitDbGroupTransportUnsupportedError,
        NativeGitGroupPublisher,
        NativeGitPlaintextStore,
      },
      logFile: gateLog,
      maxLiveRefs,
      plannedRefs,
      realGit,
      runId,
      scratch,
      target,
      wrapper: gateWrapper,
    })
  } catch (error) {
    if (!(error instanceof LiveGateRefused)) throw error
    const file = await writeEvidence({
      command,
      environment: await environment(target),
      gate: error.gate,
      plannedRefs: plannedRefs.length,
      remoteWrites: 0,
      revision,
      runId,
      status: "blocked",
      target,
      worktreeDirty: dirty,
    })
    console.error(`blocked at the gate (${error.gate.requirement}); nothing was read or written`)
    await rm(scratch, { force: true, recursive: true })
    console.log(file)
    process.exit(2)
  }
  secrets = liveContext.secrets
  storeOptions = liveContext.storeOptions
  if (preflightOnly) {
    const file = await writeEvidence({
      command,
      environment: await environment(liveContext.remoteLabel),
      gate: liveContext.gate,
      namespace: liveContext.namespace,
      plannedRefs: plannedRefs.length,
      preflight: liveContext.preflight,
      remoteWrites: 0,
      revision,
      runId,
      status: "preflightOnly",
      target,
      worktreeDirty: dirty,
    })
    await rm(scratch, { force: true, recursive: true })
    console.log(file)
    process.exit(0)
  }
}

async function wrapperFor(label) {
  const log = join(scratch, `${label}.log`)
  const binary = join(scratch, `${label}-git`)
  await writeFile(log, "")
  await writeFile(binary, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${realGit}' "$@"\n`)
  await chmod(binary, 0o755)
  return {
    binary,
    lines: async () => (await readFile(log, "utf8")).split("\n").filter(Boolean),
  }
}

async function objectKiB(gitDir) {
  const counted = await git(["--git-dir", gitDir, "count-objects", "-v"])
  const field = (name) =>
    Number.parseInt(new RegExp(`^${name}: (\\d+)$`, "m").exec(counted)?.[1] ?? "0", 10)
  return field("size") + field("size-pack")
}

async function scenario(workerCount) {
  const root = await mkdtemp(join(scratch, `w${workerCount}-`))
  const refRoot = scenarioRoot(workerCount)
  const taskRef = (i) => `${refRoot}tasks/t${i}`
  const runRef = (name) => `${refRoot}runs/${name}`
  let gitDir = null
  let url
  if (live) {
    url = liveContext.remote
  } else {
    gitDir = join(root, "remote.git")
    await git([
      "init",
      "--bare",
      "--quiet",
      "--initial-branch=main",
      "--ref-format=reftable",
      gitDir,
    ])
    url = `file://${gitDir}`
  }
  const seedCache = join(root, "seed.git")
  const open = async (ref, cacheDir, tables, gitBinary) =>
    await GitDb.open({
      initialize: "ifMissing",
      store: new NativeGitPlaintextStore({
        cacheDir,
        publication: "remoteAuthoritative",
        ref,
        remote: url,
        ...(gitBinary === undefined ? {} : { gitBinary }),
        ...storeOptions,
      }),
      syncSchema: true,
      tables,
    })
  for (let i = 0; i < TASKS; i += 1) {
    const db = await open(taskRef(i), seedCache, [Task, TaskEvent])
    await db.table(Task).insert({ holder: "", id: `t${i}`, lease: 0, state: "queued", step: 0 })
  }
  const names = workerNames(workerCount)
  for (const name of names) await open(runRef(name), seedCache, [Run, RunStep])
  const bases = live
    ? new Map(Object.entries(await liveContext.remoteRefs(refRoot)))
    : new Map(
        (await git(["--git-dir", gitDir, "for-each-ref", "--format=%(refname) %(objectname)"]))
          .split("\n")
          .map((line) => line.split(" ")),
      )
  const workers = []
  for (const name of names) {
    const wrapper = await wrapperFor(`w${workerCount}-${name}`)
    const cacheDir = join(root, `${name}.git`)
    const tasks = []
    for (let i = 0; i < TASKS; i += 1) {
      tasks.push(await open(taskRef(i), cacheDir, [Task, TaskEvent], wrapper.binary))
    }
    workers.push({
      abandoned: 0,
      attempts: [],
      cacheDir,
      callbacks: 0,
      conflicts: 0,
      name,
      recoveries: [],
      refreshes: [],
      retries: 0,
      run: await open(runRef(name), cacheDir, [Run, RunStep], wrapper.binary),
      tasks,
      unknown: 0,
      wrapper,
      linesBefore: (await wrapper.lines()).length,
    })
  }
  const remoteBefore = gitDir === null ? null : await objectKiB(gitDir)
  const startedAt = performance.now()

  async function transition(w, i, mine, recordStagedValue) {
    return await transactAcross({ run: w.run, task: w.tasks[i] }, async (tx) => {
      w.callbacks += 1
      const [task] = await tx.task.table(Task).select({ id: `t${i}` })
      const runId = `${w.name}:t${i}`
      if (mine === null) {
        if (task.state !== "queued" || task.holder !== "") return { kind: "taken" }
        const lease = task.lease + 1
        await tx.task.execute(
          `UPDATE tasks SET state = 'claimed', holder = '${w.name}', lease = ${lease}, step = 1 WHERE id = 't${i}'`,
        )
        await tx.task
          .table(TaskEvent)
          .insert({ id: `t${i}:1`, lease, state: "claimed", worker: w.name })
        await tx.run.table(Run).insert({ id: runId, state: "running", steps: 1, task: `t${i}` })
        await tx.run.table(RunStep).insert({ id: `${runId}:1`, run: runId, state: "claimed" })
        return recordStagedValue({ kind: "claimed", lease })
      }
      if (task.holder !== w.name || task.lease !== mine.lease) return { kind: "lost" }
      const step = task.step + 1
      const state = STATES[step]
      const done = state === "done"
      await tx.task.execute(
        `UPDATE tasks SET state = '${state}', step = ${step}${done ? ", holder = ''" : ""} WHERE id = 't${i}'`,
      )
      await tx.task
        .table(TaskEvent)
        .insert({ id: `t${i}:${step}`, lease: mine.lease, state, worker: w.name })
      await tx.run.execute(
        `UPDATE runs SET steps = ${step}${done ? ", state = 'completed'" : ""} WHERE id = '${runId}'`,
      )
      await tx.run.table(RunStep).insert({ id: `${runId}:${step}`, run: runId, state })
      return recordStagedValue({ kind: done ? "completed" : "stepped" })
    })
  }

  async function drive(w) {
    for (;;) {
      let picked = -1
      for (let i = 0; i < TASKS; i += 1) {
        const [task] = await w.tasks[i].table(Task).select({ id: `t${i}` })
        if (task?.state === "queued") {
          picked = i
          break
        }
      }
      if (picked === -1) return
      let mine = null
      for (;;) {
        const kind = mine === null ? "claim" : "step"
        const t0 = performance.now()
        let stagedValue
        let value
        let verification
        try {
          const result = await transition(w, picked, mine, (staged) => {
            stagedValue = staged
            return staged
          })
          value = result.value
        } catch (error) {
          const ms = performance.now() - t0
          if (error instanceof GitDbMultiRefConflictError) {
            w.attempts.push({ at: t0 - startedAt, kind, ms, outcome: "conflict" })
            w.conflicts += 1
            const r0 = performance.now()
            const refreshed = await refreshConflictedHandles(error, [w.tasks[picked], w.run])
            w.refreshes.push({
              failed: refreshed.refreshes.filter((entry) => entry.outcome === "failed").length,
              ms: performance.now() - r0,
            })
            if (refreshed.refreshes.some((entry) => entry.outcome === "failed")) {
              throw new Error(`${w.name}: refresh failed`)
            }
            w.retries += 1
            continue
          }
          if (!(error instanceof GitDbGroupPublicationUncertainError)) {
            w.attempts.push({
              at: t0 - startedAt,
              error: {
                message: String(error?.message).replaceAll(scratch, "<tmp>"),
                name: error?.name,
              },
              kind,
              ms,
              outcome: "failed",
            })
            throw error
          }
          const r0 = performance.now()
          const recoveryInput = {
            cacheDir: w.cacheDir,
            gitBinary: w.wrapper.binary,
            githubAtomicRefPrefix: storeOptions.githubAtomicRefPrefix,
            remote: url,
            transactionId: error.transactionId,
          }
          let resolution = await resolveGroupPublication(recoveryInput)
          const requestedExactRetry =
            retryUnchangedOnce &&
            resolution.status === "unknown" &&
            resolution.reason === "remoteAtExpected"
          if (requestedExactRetry) {
            resolution = await resolveGroupPublication({ ...recoveryInput, retry: true })
          }
          const resolvedAt = performance.now()
          w.recoveries.push({
            ms: resolvedAt - r0,
            requestedExactRetry,
            status: resolution.status,
            transactionId: error.transactionId,
            ...(resolution.status === "unknown" ? { reason: resolution.reason } : {}),
          })
          if (resolution.status !== "committed" && resolution.status !== "notCommitted") {
            w.unknown += 1
            w.attempts.push({ at: t0 - startedAt, kind, ms, outcome: "unknown" })
            throw error
          }
          verification = resolution.evidence
          const refreshStarted = performance.now()
          const handles = [
            [w.run, runRef(w.name)],
            [w.tasks[picked], taskRef(picked)],
          ]
          const refreshed = await Promise.allSettled(
            handles.map(async ([db, ref]) => {
              const candidate = error.participants.find(
                (entry) => entry.ref === ref,
              )?.candidateRevision
              return await db.refresh(
                resolution.status === "committed" && candidate ? { target: candidate } : undefined,
              )
            }),
          )
          const failed = refreshed.filter((entry) => entry.status === "rejected").length
          w.refreshes.push({ failed, ms: performance.now() - refreshStarted })
          if (failed !== 0) throw new Error(`${w.name}: refresh after group resolution failed`)
          if (resolution.status === "notCommitted") {
            w.attempts.push({
              at: t0 - startedAt,
              kind,
              ms: resolvedAt - t0,
              outcome: "conflict",
              verification,
            })
            w.conflicts += 1
            w.retries += 1
            continue
          }
          if (stagedValue === undefined) throw new Error(`${w.name}: missing committed transition`)
          value = stagedValue
        }
        w.attempts.push({
          at: t0 - startedAt,
          kind,
          ms: performance.now() - t0,
          outcome: value.kind,
          ...(verification === undefined ? {} : { verification }),
        })
        if (value.kind === "taken") {
          w.abandoned += 1
          break
        }
        if (value.kind === "lost") break
        if (value.kind === "claimed") mine = { lease: value.lease }
        if (value.kind === "completed") break
      }
    }
  }

  const settled = await Promise.allSettled(workers.map(async (w) => await drive(w)))
  const elapsedMs = performance.now() - startedAt
  const remoteAfter = gitDir === null ? null : await objectKiB(gitDir)
  // Cold audit reads: the remote itself (local) or a read-only mirror of the namespace (live).
  const auditDir = gitDir ?? (await liveContext.auditMirror())

  // Audit from cold opens of the committed state.
  const problems = []
  const auditCache = join(root, "audit.git")
  const cold = async (ref) =>
    await GitDb.open({
      store: new NativeGitPlaintextStore({
        cacheDir: auditCache,
        publication: "remoteAuthoritative",
        ref,
        remote: url,
        ...storeOptions,
      }),
    })
  const runs = []
  const runSteps = []
  for (const name of names) {
    const db = await cold(runRef(name))
    runs.push(...(await db.query("SELECT * FROM runs")))
    runSteps.push(...(await db.query("SELECT * FROM run_steps")))
  }
  const trailers = new Map()
  const gainedOf = async (ref) => {
    const out = await git([
      "--git-dir",
      auditDir,
      "log",
      "--format=%(trailers:key=GitDB-Transaction,valueonly,separator=)",
      `${bases.get(ref)}..${ref}`,
    ])
    return out === "" ? [] : out.split("\n").map((line) => line.trim())
  }
  let merges = 0
  for (let i = 0; i < TASKS; i += 1) {
    const db = await cold(taskRef(i))
    const [task] = await db.query(`SELECT * FROM tasks WHERE id = 't${i}'`)
    const events = await db.query("SELECT * FROM task_events ORDER BY id")
    if (task.state !== "done" || task.holder !== "" || task.lease !== 1 || task.step !== 6) {
      problems.push(`t${i}: ${JSON.stringify(task)}`)
    }
    if (JSON.stringify(events.map((e) => e.state)) !== JSON.stringify(STATES.slice(1))) {
      problems.push(`t${i}: events ${events.map((e) => e.state)}`)
    }
    const owners = [...new Set(events.map((e) => e.worker))]
    if (owners.length !== 1) problems.push(`t${i}: owners ${owners}`)
    const taskRuns = runs.filter((r) => r.task === `t${i}`)
    if (
      taskRuns.length !== 1 ||
      taskRuns[0].id !== `${owners[0]}:t${i}` ||
      taskRuns[0].state !== "completed" ||
      taskRuns[0].steps !== 6 ||
      runSteps.filter((s) => s.run === `${owners[0]}:t${i}`).length !== 6
    ) {
      problems.push(`t${i}: runs ${JSON.stringify(taskRuns)}`)
    }
    const ids = await gainedOf(taskRef(i))
    if (ids.length !== 6 || ids.some((id) => id === "")) problems.push(`t${i}: commits ${ids}`)
    for (const id of ids) trailers.set(id, [...(trailers.get(id) ?? []), taskRef(i)])
    merges += Number.parseInt(
      await git([
        "--git-dir",
        auditDir,
        "rev-list",
        "--count",
        "--merges",
        `${bases.get(taskRef(i))}..${taskRef(i)}`,
      ]),
      10,
    )
  }
  for (const name of names) {
    for (const id of await gainedOf(runRef(name))) {
      trailers.set(id, [...(trailers.get(id) ?? []), runRef(name)])
    }
  }
  const misplaced = [...trailers.values()].filter(
    (refs) => refs.length !== 2 || refs.filter((ref) => ref.includes("/tasks/")).length !== 1,
  ).length
  if (misplaced > 0) problems.push(`${misplaced} transactions not on exactly one task and one run`)
  if (trailers.size !== 6 * TASKS)
    problems.push(`${trailers.size} group commits, expected ${6 * TASKS}`)
  if (runs.length !== TASKS) problems.push(`${runs.length} runs for ${TASKS} tasks`)
  if (merges !== 0) problems.push(`${merges} merges`)
  let pending = 0
  for (const w of workers) {
    const groups = await readPendingGroupPublications({ cacheDir: w.cacheDir })
    pending += groups.length
    for (const group of groups) {
      console.error(`retained pending group ${group.transactionId} in ${w.cacheDir}`)
    }
  }
  if (pending !== 0) problems.push(`${pending} pending group records`)
  const failedWorkers = settled.filter((s) => s.status === "rejected")
  for (const failure of failedWorkers) {
    problems.push(`worker failed: ${String(failure.reason?.message).replaceAll(scratch, "<tmp>")}`)
  }

  const attempts = workers.flatMap((w) => w.attempts)
  // Confirmed transitions: acknowledged writes (a `taken`/`lost` re-evaluation writes nothing).
  const confirmed = attempts.filter((a) => ["claimed", "stepped", "completed"].includes(a.outcome))
  let pushes = 0
  let otherNetwork = 0
  let gitProcesses = 0
  for (const w of workers) {
    const lines = (await w.wrapper.lines()).slice(w.linesBefore)
    gitProcesses += lines.length
    for (const line of lines) {
      if (!NETWORK.test(line)) continue
      if (/(?:^| )push(?: |$)/.test(line)) pushes += 1
      else otherNetwork += 1
    }
  }
  const result = {
    audit: { healthy: problems.length === 0, pendingGroupRecords: pending, problems },
    callbacks: workers.reduce((sum, w) => sum + w.callbacks, 0),
    attemptsTotal: attempts.length,
    confirmedTransitions: confirmed.length,
    confirmedTransitionsPerSecond: confirmed.length / (elapsedMs / 1000),
    conflicts: workers.reduce((sum, w) => sum + w.conflicts, 0),
    conflictRate: attempts.filter((a) => a.outcome === "conflict").length / attempts.length,
    abandonedClaims: workers.reduce((sum, w) => sum + w.abandoned, 0),
    elapsedMs,
    explicitRetries: workers.reduce((sum, w) => sum + w.retries, 0),
    failed: attempts.filter((a) => a.outcome === "failed").length,
    gitProcesses,
    recovery: {
      calls: workers.reduce((sum, w) => sum + w.recoveries.length, 0),
      exactRetryRequests: workers.flatMap((w) => w.recoveries).filter((r) => r.requestedExactRetry)
        .length,
      latency: summarize(workers.flatMap((w) => w.recoveries.map((r) => r.ms))),
      verifiedCommitted: attempts.filter((attempt) => attempt.verification === "remoteHistory")
        .length,
      excluded: attempts.filter((attempt) => attempt.verification === "excluded").length,
    },
    latency: {
      confirmedTransition: summarize(confirmed.map((a) => a.ms)),
      claim: summarize(confirmed.filter((a) => a.kind === "claim").map((a) => a.ms)),
      step: summarize(confirmed.filter((a) => a.outcome === "stepped").map((a) => a.ms)),
      completion: summarize(confirmed.filter((a) => a.outcome === "completed").map((a) => a.ms)),
      conflict: summarize(attempts.filter((a) => a.outcome === "conflict").map((a) => a.ms)),
      refresh: summarize(workers.flatMap((w) => w.refreshes.map((r) => r.ms))),
    },
    network: { other: otherNetwork, pushes },
    groupTransactions: trailers.size,
    misplacedTransactions: misplaced,
    refRoot,
    remoteGrowthKiB: remoteBefore === null ? null : remoteAfter - remoteBefore,
    tasks: TASKS,
    unknown: workers.reduce((sum, w) => sum + w.unknown, 0),
    workers: workerCount,
    perWorker: workers.map((w) => ({
      abandoned: w.abandoned,
      attempts: w.attempts,
      callbacks: w.callbacks,
      conflicts: w.conflicts,
      name: w.name,
      recoveries: w.recoveries,
      refreshes: w.refreshes,
      retries: w.retries,
    })),
  }
  if (pending === 0) await rm(root, { force: true, recursive: true })
  return result
}

const results = []
for (const workerCount of WORKERS) {
  const result = await scenario(workerCount)
  results.push(result)
  console.error(
    `factory w=${workerCount}: ${result.confirmedTransitions} confirmed in ${(result.elapsedMs / 1000).toFixed(1)} s (${result.confirmedTransitionsPerSecond.toFixed(2)}/s), conflicts ${result.conflicts}, unknown ${result.unknown}, failed ${result.failed}, audit ${result.audit.healthy ? "healthy" : JSON.stringify(result.audit.problems)}`,
  )
}

const finalCheck = liveContext === null ? null : await liveContext.finalCheck()
if (finalCheck !== null && !finalCheck.healthy) {
  console.error(`final check: ${JSON.stringify(finalCheck.problems)}`)
}
const healthy = results.every((r) => r.audit.healthy) && (finalCheck?.healthy ?? true)
const file = await writeEvidence({
  command,
  durability: "remoteAuthoritative: one atomic push plus any required confirmation and recovery",
  environment: await environment(
    live
      ? `${liveContext.remoteLabel} (${target})`
      : "file:// local reftable bare remote (certified group transport)",
  ),
  ...(live
    ? {
        final: finalCheck,
        gate: liveContext.gate,
        namespace: liveContext.namespace,
        plannedRefs: plannedRefs.length,
        preflight: liveContext.preflight,
        runId,
      }
    : {}),
  results,
  retryUnchangedOnce,
  revision,
  snapshotPolicy: "store default (everyMutation)",
  status: healthy ? "completed" : "auditFailed",
  target,
  wireBytes:
    "not measured: no wire counter for file://; live HTTPS byte counts would need packet or curl tracing",
  worktreeDirty: dirty,
})
if (results.every((r) => r.audit.pendingGroupRecords === 0)) {
  await rm(scratch, { force: true, recursive: true })
}
console.log(file)
if (!healthy) process.exitCode = 1
