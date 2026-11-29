import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { z } from "zod"
import {
  defineTable,
  GitDb,
  GitDbGroupPublicationPendingError,
  GitDbGroupPublicationUncertainError,
  GitDbMultiRefConflictError,
  type GitDbParticipantTransaction,
  GitDbReadDependencyUnsupportedError,
  type GitDbTableDefinition,
  NativeGitPlaintextStore,
  readPendingGroupPublications,
  refreshConflictedHandles,
  resolveGroupPublication,
  transactAcross,
} from "../src/index.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { type GitControl, gitControl } from "./support/git-control.js"
import {
  cleanup,
  coldRows,
  type Fleet,
  fleet,
  Item,
  refAt,
  remoteGit,
  remoteRefs,
  scratch,
} from "./support/group-fleet.js"
import { UNRELATED_FILES } from "./support/publication-modes.js"

/**
 * #33 verification cells not covered by the #30-#32 suites, through the
 * public API only (`GitDb.open`, `transactAcross`, `refreshConflictedHandles`,
 * `readPendingGroupPublications`, `resolveGroupPublication`), against real
 * temporary reftable bare remotes (the certified group transport):
 *
 * - 2/5/10-ref groups from independent caches on overlapping and on disjoint
 *   participant sets, released at the same moment, with an exactly-once audit
 *   of the remote (every successful group advanced each of its refs by one
 *   commit carrying its transaction id; a refused group changed nothing);
 * - a guarded read dependency at 2/5/10 refs (the invariant holds, write skew
 *   is refused with no network operation);
 * - the Phase 2 synthetic factory workload (`queued -> claimed -> planning ->
 *   implementing -> testing -> review -> done`, scripts/local-first) extended
 *   to independent task databases and per-worker run databases: a lease claim,
 *   each step and the completion are cross-database transactions; losers
 *   refresh the same handles, re-evaluate and retry explicitly; the audit
 *   requires exactly-once transitions, no orphaned lease or run record, no
 *   stale overwrite and no pending group record after completion;
 * - a lost acknowledgement of a factory completion, a restart on the same
 *   cache, a later advance of a participant and ancestry-based resolution.
 *
 * Lost acknowledgements, SIGKILL at every step and ancestry recovery at
 * 2/5/10 refs are in `cross-database-recovery.test.ts`; transport refusals
 * (including GitHub) in `cross-database-publication.test.ts`.
 */

const SIZES = [2, 5, 10] as const

/** Commits `base..tip` of `ref` and the transaction trailers they carry. */
async function gained(remote: BareGitHubRemote, ref: string, base: string | null) {
  const range = base === null ? ref : `${base}..${ref}`
  const out = await remoteGit(remote, [
    "log",
    "--format=%H %(trailers:key=GitDB-Transaction,valueonly,separator=)",
    range,
  ])
  const lines = out === "" ? [] : out.split("\n")
  return lines.map((line) => line.trim().split(" ")[1] ?? "")
}

async function rowsTagged(remote: BareGitHubRemote, ref: string, tag: string) {
  const { rows } = await coldRows(remote, ref)
  return rows.filter((row) => String(row["id"]).startsWith(`${tag}-`)).map((row) => row["id"])
}

type Txs = Readonly<Record<string, GitDbParticipantTransaction>>

const insertAll = async (tx: Txs, tag: string): Promise<void> => {
  for (const alias of Object.keys(tx)) {
    await tx[alias]?.table(Item).insert({ id: `${tag}-${alias}`, owner: tag, qty: 1 })
  }
}

/** Aliases by ref position, so a ref has the same alias in every group that names it. */
const aliased = (f: Fleet, dbs: readonly GitDb[], refs: readonly string[]) =>
  Object.fromEntries(refs.map((ref, index) => [`r${f.refs.indexOf(ref)}`, dbs[index] as GitDb]))

describe("#33 multi-database verification", { timeout: 900_000 }, () => {
  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    for (const dispose of cleanup.splice(0).reverse()) await dispose()
  })

  describe.each(SIZES)("atomic groups of %i refs", (n) => {
    it("overlapping groups from independent caches: exactly one winner, applied exactly once; the loser applies nothing, refreshes and retries explicitly", async () => {
      const f = await fleet(n + 1, { refFormat: "reftable" })
      const left = f.refs.slice(0, n)
      const right = f.refs.slice(1, n + 1)
      const a = await f.peer(left)
      const b = await f.peer(right)
      const bases = await remoteRefs(f)
      let callbacks = 0
      const run = (dbs: readonly GitDb[], refs: readonly string[], tag: string) =>
        transactAcross(aliased(f, dbs, refs), async (tx) => {
          callbacks += 1
          await insertAll(tx, tag)
          return tag
        })
      const results = await Promise.allSettled([
        run(a.dbs, left, "left"),
        run(b.dbs, right, "right"),
      ])
      expect(callbacks).toBe(2)
      const winners = results.filter((r) => r.status === "fulfilled")
      expect(winners).toHaveLength(1)
      const loserIndex = results.findIndex((r) => r.status === "rejected")
      const loser = results[loserIndex] as PromiseRejectedResult
      expect(loser.reason).toBeInstanceOf(GitDbMultiRefConflictError)
      const won = (winners[0] as PromiseFulfilledResult<{ value: string; transactionId: string }>)
        .value
      const winnerRefs = won.value === "left" ? left : right
      const loserRefs = won.value === "left" ? right : left
      const loserTag = won.value === "left" ? "right" : "left"
      // Exactly once: one commit per winner ref with the winner's id; the rest unchanged.
      for (const [index, ref] of f.refs.entries()) {
        const commits = await gained(f.remote, ref, bases[index] as string)
        expect(commits).toEqual(winnerRefs.includes(ref) ? [won.transactionId] : [])
        expect(await rowsTagged(f.remote, ref, won.value)).toHaveLength(
          winnerRefs.includes(ref) ? 1 : 0,
        )
        expect(await rowsTagged(f.remote, ref, loserTag)).toEqual([])
      }
      // The loser refreshes the same handles, re-evaluates and retries explicitly.
      const loserDbs = loserIndex === 0 ? a.dbs : b.dbs
      const refreshed = await refreshConflictedHandles(
        loser.reason as GitDbMultiRefConflictError,
        loserDbs,
        { notShownStale: "refresh" },
      )
      expect(refreshed.snapshot).toBe("independent")
      expect(refreshed.refreshes.every((entry) => entry.outcome === "installed")).toBe(true)
      const afterWin = await remoteRefs(f)
      const retry = await run(loserDbs, loserRefs, loserTag)
      expect(callbacks).toBe(3)
      for (const [index, ref] of f.refs.entries()) {
        expect(await gained(f.remote, ref, afterWin[index] as string)).toEqual(
          loserRefs.includes(ref) ? [retry.transactionId] : [],
        )
        expect(await rowsTagged(f.remote, ref, loserTag)).toHaveLength(
          loserRefs.includes(ref) ? 1 : 0,
        )
      }
      for (const cache of [a.cacheDir, b.cacheDir]) {
        expect(await readPendingGroupPublications({ cacheDir: cache })).toEqual([])
      }
    })

    it("disjoint groups from independent caches both publish, each exactly once, with no logical conflict", async () => {
      const f = await fleet(2 * n, { refFormat: "reftable" })
      const left = f.refs.slice(0, n)
      const right = f.refs.slice(n)
      const a = await f.peer(left)
      const b = await f.peer(right)
      const bases = await remoteRefs(f)
      const [l, r] = await Promise.all([
        transactAcross(aliased(f, a.dbs, left), async (tx) => await insertAll(tx, "l")),
        transactAcross(aliased(f, b.dbs, right), async (tx) => await insertAll(tx, "r")),
      ])
      for (const [index, ref] of f.refs.entries()) {
        expect(await gained(f.remote, ref, bases[index] as string)).toEqual([
          left.includes(ref) ? l.transactionId : r.transactionId,
        ])
        expect(await rowsTagged(f.remote, ref, left.includes(ref) ? "l" : "r")).toHaveLength(1)
      }
      expect((await a.control.pushes()).length).toBe(1)
      expect((await b.control.pushes()).length).toBe(1)
    })

    it("guards a read dependency with a real write: one claimant wins the quota; an unguarded read is refused with no network", async () => {
      // r0 holds the quota (guard); claims go to r1..r<n-1>; quota: one claim in total.
      const f = await fleet(n, { refFormat: "reftable" })
      const a = await f.peer()
      const b = await f.peer()
      const bases = await remoteRefs(f)
      const claim = (dbs: readonly GitDb[], who: string) =>
        transactAcross(aliased(f, dbs, f.refs), async (tx) => {
          const t = tx as Txs
          const guard = t["r0"] as GitDbParticipantTransaction
          const [quota] = await guard.query("SELECT * FROM items WHERE id = 'seed-0'")
          if (Number(quota?.["qty"]) !== 1) return "full"
          await guard.execute("UPDATE items SET qty = qty + 1 WHERE id = 'seed-0'")
          for (let index = 1; index < n; index += 1) {
            await (t[`r${index}`] as GitDbParticipantTransaction)
              .table(Item)
              .insert({ id: `claim-${who}`, owner: "claim", qty: 1 })
          }
          return "claimed"
        })
      const results = await Promise.allSettled([claim(a.dbs, "a"), claim(b.dbs, "b")])
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
      const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult
      expect(rejected.reason).toBeInstanceOf(GitDbMultiRefConflictError)
      const quota = await coldRows(f.remote, f.refs[0] as string)
      expect(quota.rows.find((row) => row["id"] === "seed-0")?.["qty"]).toBe(2)
      for (const [index, ref] of f.refs.entries()) {
        expect(await gained(f.remote, ref, bases[index] as string)).toHaveLength(1)
        if (index > 0) {
          const { rows } = await coldRows(f.remote, ref)
          expect(rows.filter((row) => row["owner"] === "claim")).toHaveLength(1)
        }
      }
      // Write skew: reading the quota without writing it is refused before any push.
      const start = (await a.control.networkCalls()).length
      const tips = await remoteRefs(f)
      const skew = await transactAcross(aliased(f, a.dbs, f.refs), async (tx) => {
        const t = tx as Txs
        await (t["r0"] as GitDbParticipantTransaction).query("SELECT * FROM items")
        for (let index = 1; index < n; index += 1) {
          await (t[`r${index}`] as GitDbParticipantTransaction)
            .table(Item)
            .insert({ id: "skew", owner: "x", qty: 1 })
        }
      }).catch((caught: unknown) => caught)
      expect(skew).toBeInstanceOf(GitDbReadDependencyUnsupportedError)
      expect((await a.control.networkCalls()).slice(start)).toEqual([])
      expect(await remoteRefs(f)).toEqual(tips)
    })
  })

  describe("factory workload: task, step and run databases with lease claims and completions", () => {
    // The Phase 2 factory states (scripts/local-first/run-local-first.mjs).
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
    const taskRef = (i: number) => `refs/gitdb-factory/tasks/t${i}`
    const runRef = (w: string) => `refs/gitdb-factory/runs/${w}`

    type Worker = {
      readonly name: string
      readonly cacheDir: string
      readonly control: GitControl
      readonly tasks: GitDb[]
      run: GitDb
      readonly stats: { attempts: number; callbacks: number; conflicts: number; retries: number }
    }

    async function factory(taskCount: number, workerNames: readonly string[]) {
      const remote = await BareGitHubRemote.create("main", { refFormat: "reftable" })
      cleanup.push(() => remote.dispose())
      await remote.commitFiles(UNRELATED_FILES, "unrelated content")
      const seedCache = join(await scratch("factory-seed"), "cache.git")
      const open = async (
        ref: string,
        cacheDir: string,
        gitBinary?: string,
        tables: readonly GitDbTableDefinition[] = [Task],
      ) =>
        await GitDb.open({
          initialize: "ifMissing",
          store: new NativeGitPlaintextStore({
            cacheDir,
            publication: "remoteAuthoritative",
            ref,
            remote: remote.url,
            ...(gitBinary === undefined ? {} : { gitBinary }),
          }),
          syncSchema: true,
          tables,
        })
      for (let i = 0; i < taskCount; i += 1) {
        const db = await open(taskRef(i), seedCache, undefined, [Task, TaskEvent])
        await db.table(Task).insert({ holder: "", id: `t${i}`, lease: 0, state: "queued", step: 0 })
      }
      for (const name of workerNames) await open(runRef(name), seedCache, undefined, [Run, RunStep])
      const workers: Worker[] = []
      for (const name of workerNames) {
        const cacheDir = join(await scratch(`factory-${name}`), "cache.git")
        const control = await gitControl(await scratch(`factory-${name}-git`), {
          lostAck: { after: true, pattern: '*" push "*', script: "exit 128" },
        })
        const tasks: GitDb[] = []
        for (let i = 0; i < taskCount; i += 1) {
          tasks.push(await open(taskRef(i), cacheDir, control.binary, [Task, TaskEvent]))
        }
        const run = await open(runRef(name), cacheDir, control.binary, [Run, RunStep])
        workers.push({
          cacheDir,
          control,
          name,
          run,
          stats: { attempts: 0, callbacks: 0, conflicts: 0, retries: 0 },
          tasks,
        })
      }
      const bases = new Map<string, string | null>()
      for (let i = 0; i < taskCount; i += 1) bases.set(taskRef(i), await refAt(remote, taskRef(i)))
      for (const name of workerNames) bases.set(runRef(name), await refAt(remote, runRef(name)))
      return { bases, open, remote, workers }
    }

    /**
     * One transition of task `i` by `w`, as one cross-database transaction
     * over the task database and the worker's run database. Re-evaluated on
     * the installed revisions inside the transaction: a claim needs a queued,
     * unleased task; a step or the completion needs the worker's own lease.
     */
    async function transition(w: Worker, i: number, mine: { lease: number } | null) {
      w.stats.attempts += 1
      return await transactAcross({ run: w.run, task: w.tasks[i] as GitDb }, async (tx) => {
        w.stats.callbacks += 1
        const [task] = await tx.task.table(Task).select({ id: `t${i}` })
        if (task === undefined) throw new Error(`t${i} missing`)
        const runId = `${w.name}:t${i}`
        if (mine === null) {
          if (task.state !== "queued" || task.holder !== "") return { kind: "taken" as const }
          const lease = task.lease + 1
          await tx.task.execute(
            `UPDATE tasks SET state = 'claimed', holder = '${w.name}', lease = ${lease}, step = 1 WHERE id = 't${i}'`,
          )
          await tx.task
            .table(TaskEvent)
            .insert({ id: `t${i}:1`, lease, state: "claimed", worker: w.name })
          await tx.run.table(Run).insert({ id: runId, state: "running", steps: 1, task: `t${i}` })
          await tx.run.table(RunStep).insert({ id: `${runId}:1`, run: runId, state: "claimed" })
          return { kind: "claimed" as const, lease }
        }
        if (task.holder !== w.name || task.lease !== mine.lease) return { kind: "lost" as const }
        const step = task.step + 1
        const state = STATES[step] as string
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
        return { kind: done ? ("completed" as const) : ("stepped" as const) }
      })
    }

    /** Claims the lowest queued task it can see and drives it to `done`; repeats. */
    async function drive(w: Worker, taskCount: number) {
      for (;;) {
        let picked = -1
        for (let i = 0; i < taskCount; i += 1) {
          const [task] = await (w.tasks[i] as GitDb).table(Task).select({ id: `t${i}` })
          if (task?.state === "queued") {
            picked = i
            break
          }
        }
        if (picked === -1) return
        let mine: { lease: number } | null = null
        for (;;) {
          let outcome: Awaited<ReturnType<typeof transition>>
          try {
            outcome = await transition(w, picked, mine)
          } catch (error) {
            if (!(error instanceof GitDbMultiRefConflictError)) throw error
            // Explicit: refresh the same handles, then re-read and re-evaluate.
            w.stats.conflicts += 1
            const refreshed = await refreshConflictedHandles(error, [
              w.tasks[picked] as GitDb,
              w.run,
            ])
            for (const entry of refreshed.refreshes) {
              if (entry.outcome === "failed") throw entry.error
            }
            w.stats.retries += 1
            continue
          }
          const value = outcome.value
          if (value.kind === "taken" || value.kind === "lost") break
          if (value.kind === "claimed") mine = { lease: value.lease }
          if (value.kind === "completed") break
        }
      }
    }

    async function audit(
      remote: BareGitHubRemote,
      bases: Map<string, string | null>,
      taskCount: number,
      workerNames: readonly string[],
    ) {
      const runs: Record<string, unknown>[] = []
      const runSteps: Record<string, unknown>[] = []
      for (const name of workerNames) {
        const cold = await GitDb.open({
          store: new NativeGitPlaintextStore({
            cacheDir: join(await scratch("audit"), "cache.git"),
            publication: "remoteAuthoritative",
            ref: runRef(name),
            remote: remote.url,
          }),
        })
        runs.push(...(await cold.query("SELECT * FROM runs")))
        runSteps.push(...(await cold.query("SELECT * FROM run_steps")))
      }
      const transactionRefs = new Map<string, string[]>()
      for (let i = 0; i < taskCount; i += 1) {
        const cold = await GitDb.open({
          store: new NativeGitPlaintextStore({
            cacheDir: join(await scratch("audit"), "cache.git"),
            publication: "remoteAuthoritative",
            ref: taskRef(i),
            remote: remote.url,
          }),
        })
        const [task] = await cold.query(`SELECT * FROM tasks WHERE id = 't${i}'`)
        const events = await cold.query(`SELECT * FROM task_events ORDER BY id`)
        // Every transition exactly once, one lease, released at completion.
        expect(task).toMatchObject({ holder: "", lease: 1, state: "done", step: 6 })
        expect(events.map((event) => event["state"])).toEqual(STATES.slice(1))
        const owners = new Set(events.map((event) => event["worker"]))
        expect(owners.size).toBe(1)
        expect(new Set(events.map((event) => event["lease"]))).toEqual(new Set([1]))
        const owner = [...owners][0] as string
        // Exactly one run per task, by the lease holder, completed (no orphan).
        const taskRuns = runs.filter((run) => run["task"] === `t${i}`)
        expect(taskRuns).toEqual([
          { id: `${owner}:t${i}`, state: "completed", steps: 6, task: `t${i}` },
        ])
        expect(
          runSteps
            .filter((step) => step["run"] === `${owner}:t${i}`)
            .map((step) => step["state"])
            .sort(),
        ).toEqual(STATES.slice(1).sort())
        // Six group commits on the task ref, none overwritten (linear, no merges).
        const commits = await gained(remote, taskRef(i), bases.get(taskRef(i)) ?? null)
        expect(commits).toHaveLength(6)
        for (const id of commits) {
          expect(id).not.toBe("")
          transactionRefs.set(id, [...(transactionRefs.get(id) ?? []), taskRef(i)])
        }
        const merges = await remoteGit(remote, [
          "rev-list",
          "--count",
          "--merges",
          `${bases.get(taskRef(i))}..${taskRef(i)}`,
        ])
        expect(merges).toBe("0")
      }
      expect(runs.filter((run) => run["state"] !== "completed")).toEqual([])
      expect(runs).toHaveLength(taskCount)
      for (const name of workerNames) {
        const commits = await gained(remote, runRef(name), bases.get(runRef(name)) ?? null)
        for (const id of commits) {
          transactionRefs.set(id, [...(transactionRefs.get(id) ?? []), runRef(name)])
        }
      }
      // Every group landed on exactly its two participants: one task and one run ref.
      for (const refs of transactionRefs.values()) {
        expect(refs).toHaveLength(2)
        expect(refs.filter((ref) => ref.includes("/tasks/"))).toHaveLength(1)
      }
      expect(transactionRefs.size).toBe(6 * taskCount)
    }

    it("independent workers claim, step and complete tasks exactly once with explicit refresh and retry", async () => {
      const taskCount = 4
      const names = ["w0", "w1", "w2"]
      const { bases, remote, workers } = await factory(taskCount, names)
      await Promise.all(workers.map(async (w) => await drive(w, taskCount)))
      await audit(remote, bases, taskCount, names)
      const total = workers.reduce(
        (sum, w) => ({
          attempts: sum.attempts + w.stats.attempts,
          callbacks: sum.callbacks + w.stats.callbacks,
          conflicts: sum.conflicts + w.stats.conflicts,
          retries: sum.retries + w.stats.retries,
        }),
        { attempts: 0, callbacks: 0, conflicts: 0, retries: 0 },
      )
      // All workers opened before any claim and race for t0: the others conflict at least once.
      expect(total.conflicts).toBeGreaterThanOrEqual(names.length - 1)
      // No implicit re-run: one callback per explicit attempt; every retry explicit.
      expect(total.callbacks).toBe(total.attempts)
      expect(total.retries).toBe(total.conflicts)
      for (const w of workers) {
        expect(await readPendingGroupPublications({ cacheDir: w.cacheDir })).toEqual([])
      }
    })

    it("a lost acknowledgement of a completion survives a restart and resolves by ancestry after a later advance, exactly once", async () => {
      const { bases, open, remote, workers } = await factory(1, ["w0", "w1"])
      const [w, other] = workers as [Worker, Worker]
      const claimed = await transition(w, 0, null)
      if (claimed.value.kind !== "claimed") throw new Error("claim failed")
      const mine = { lease: claimed.value.lease }
      for (let step = 0; step < 4; step += 1) await transition(w, 0, mine)
      await w.control.arm("lostAck")
      const lost = await transition(w, 0, mine).catch((caught: unknown) => caught)
      await w.control.disarm("lostAck")
      expect(lost).toBeInstanceOf(GitDbGroupPublicationUncertainError)
      const uncertain = lost as GitDbGroupPublicationUncertainError
      expect(uncertain.participants.map((p) => p.ref).sort()).toEqual(
        [runRef("w0"), taskRef(0)].sort(),
      )
      // Restart: new handles on the same cache; the participants stay blocked.
      const restartedTask = await open(taskRef(0), w.cacheDir, w.control.binary, [Task, TaskEvent])
      const blocked = await restartedTask
        .execute("UPDATE tasks SET holder = 'w0' WHERE id = 't0'")
        .catch((caught: unknown) => caught)
      expect(blocked).toBeInstanceOf(GitDbGroupPublicationPendingError)
      const pending = await readPendingGroupPublications({ cacheDir: w.cacheDir })
      expect(pending.map((group) => group.transactionId)).toEqual([uncertain.transactionId])
      // The other worker sees the completion landed and appends after it (a later advance).
      await (other.tasks[0] as GitDb).refresh()
      const [seen] = await (other.tasks[0] as GitDb).table(Task).select({ id: "t0" })
      expect(seen).toMatchObject({ holder: "", state: "done" })
      await (other.tasks[0] as GitDb)
        .table(TaskEvent)
        .insert({ id: "t0:audit", lease: 0, state: "audited", worker: "w1" })
      const resolved = await resolveGroupPublication({
        cacheDir: w.cacheDir,
        gitBinary: w.control.binary,
        remote: remote.url,
        transactionId: uncertain.transactionId,
      })
      expect(resolved).toMatchObject({ evidence: "remoteHistory", status: "committed" })
      expect(await readPendingGroupPublications({ cacheDir: w.cacheDir })).toEqual([])
      // Exactly once: the completion is one commit on each participant, never replayed.
      const taskCommits = await gained(remote, taskRef(0), bases.get(taskRef(0)) ?? null)
      expect(taskCommits.filter((id) => id === uncertain.transactionId)).toHaveLength(1)
      expect(taskCommits).toHaveLength(7) // 6 group transitions + the later single-ref advance
      const runCommits = await gained(remote, runRef("w0"), bases.get(runRef("w0")) ?? null)
      expect(runCommits).toHaveLength(6)
      expect(runCommits.filter((id) => id === uncertain.transactionId)).toHaveLength(1)
      const cold = await open(taskRef(0), join(await scratch("audit"), "cache.git"), undefined, [
        Task,
        TaskEvent,
      ])
      expect(
        (await cold.query("SELECT * FROM task_events ORDER BY id")).map((e) => e["state"]),
      ).toEqual([...STATES.slice(1), "audited"])
      // After resolution the restarted handle refreshes and writes normally again.
      await restartedTask.refresh()
      const [after] = await restartedTask.table(Task).select({ id: "t0" })
      expect(after).toMatchObject({ holder: "", lease: 1, state: "done", step: 6 })
    })
  })
})
