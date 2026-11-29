// Multi-database factory workload benchmark (#33), hermetic.
//
//   corepack pnpm build && node scripts/multi-ref/bench-factory.mjs \
//     [--workers 1,4,16] [--tasks 16] [--out evidence/multi-ref]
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
import { summarize } from "../baseline/stats.mjs"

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
  GitDbMultiRefConflictError,
  NativeGitPlaintextStore,
  readPendingGroupPublications,
  refreshConflictedHandles,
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
const taskRef = (i) => `refs/gitdb-factory/tasks/t${i}`
const runRef = (name) => `refs/gitdb-factory/runs/${name}`
const NETWORK = /(?:^| )(fetch|push|ls-remote|clone)(?: |$)/

const scratch = await mkdtemp(join(tmpdir(), "gitdb-factory-bench-"))
const realGit = (await run("sh", ["-c", "command -v git"])).stdout.trim()
const git = async (argv) =>
  (await run(realGit, argv, { maxBuffer: 64 * 1024 * 1024 })).stdout.trim()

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
  const gitDir = join(root, "remote.git")
  await git(["init", "--bare", "--quiet", "--initial-branch=main", "--ref-format=reftable", gitDir])
  const url = `file://${gitDir}`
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
      }),
      syncSchema: true,
      tables,
    })
  for (let i = 0; i < TASKS; i += 1) {
    const db = await open(taskRef(i), seedCache, [Task, TaskEvent])
    await db.table(Task).insert({ holder: "", id: `t${i}`, lease: 0, state: "queued", step: 0 })
  }
  const names = Array.from({ length: workerCount }, (_, i) => `w${String(i).padStart(2, "0")}`)
  for (const name of names) await open(runRef(name), seedCache, [Run, RunStep])
  const bases = new Map(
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
      refreshes: [],
      retries: 0,
      run: await open(runRef(name), cacheDir, [Run, RunStep], wrapper.binary),
      tasks,
      unknown: 0,
      wrapper,
      linesBefore: (await wrapper.lines()).length,
    })
  }
  const remoteBefore = await objectKiB(gitDir)
  const startedAt = performance.now()

  async function transition(w, i, mine) {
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
        return { kind: "claimed", lease }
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
      return { kind: done ? "completed" : "stepped" }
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
        try {
          const result = await transition(w, picked, mine)
          const ms = performance.now() - t0
          const value = result.value
          w.attempts.push({ at: t0 - startedAt, kind, ms, outcome: value.kind })
          if (value.kind === "taken") {
            w.abandoned += 1
            break
          }
          if (value.kind === "lost") break
          if (value.kind === "claimed") mine = { lease: value.lease }
          if (value.kind === "completed") break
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
          if (error instanceof GitDbGroupPublicationUncertainError) {
            w.attempts.push({ at: t0 - startedAt, kind, ms, outcome: "unknown" })
            w.unknown += 1
            throw error
          }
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
      }
    }
  }

  const settled = await Promise.allSettled(workers.map(async (w) => await drive(w)))
  const elapsedMs = performance.now() - startedAt
  const remoteAfter = await objectKiB(gitDir)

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
      gitDir,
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
        gitDir,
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
  for (const w of workers)
    pending += (await readPendingGroupPublications({ cacheDir: w.cacheDir })).length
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
    latency: {
      confirmedTransition: summarize(confirmed.map((a) => a.ms)),
      claim: summarize(confirmed.filter((a) => a.kind === "claim").map((a) => a.ms)),
      conflict: summarize(attempts.filter((a) => a.outcome === "conflict").map((a) => a.ms)),
      refresh: summarize(workers.flatMap((w) => w.refreshes.map((r) => r.ms))),
    },
    network: { other: otherNetwork, pushes },
    remoteGrowthKiB: remoteAfter - remoteBefore,
    tasks: TASKS,
    unknown: workers.reduce((sum, w) => sum + w.unknown, 0),
    workers: workerCount,
    perWorker: workers.map((w) => ({
      abandoned: w.abandoned,
      attempts: w.attempts,
      callbacks: w.callbacks,
      conflicts: w.conflicts,
      name: w.name,
      refreshes: w.refreshes,
      retries: w.retries,
    })),
  }
  await rm(root, { force: true, recursive: true })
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

const revision = (await run("git", ["-C", repoRoot, "rev-parse", "HEAD"])).stdout.trim()
const dirty = (await run("git", ["-C", repoRoot, "status", "--porcelain"])).stdout.trim() !== ""
const stamp = new Date()
  .toISOString()
  .replace(/[-:]/g, "")
  .replace(/\.\d+Z$/, "Z")
await mkdir(outDir, { recursive: true })
const file = join(outDir, `${stamp}-local-factory.json`)
await writeFile(
  file,
  `${JSON.stringify(
    {
      command: `node scripts/multi-ref/bench-factory.mjs ${args.join(" ")}`.trim(),
      durability: "remoteAuthoritative: acknowledgement = remote confirmation (one atomic push)",
      environment: {
        arch: arch(),
        cpu: cpus()[0]?.model,
        cpus: cpus().length,
        git: (await run(realGit, ["--version"])).stdout.trim(),
        node: process.version,
        os: `${platform()} ${release()}`,
        transport: "file:// local reftable bare remote (certified group transport)",
      },
      results,
      revision,
      snapshotPolicy: "store default (everyMutation)",
      worktreeDirty: dirty,
    },
    null,
    2,
  )}\n`,
)
await rm(scratch, { force: true, recursive: true })
console.log(file)
