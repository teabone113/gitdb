import { chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { GitDb, NativeGitPlaintextStore } from "../src/index.js"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { supportProcess } from "./support/git-control.js"

/**
 * Phase 3 release verification (#13): the pure helpers of the revision-aware
 * harness (`scripts/revision-aware/`), its fault-injecting Git wrapper, and
 * the one coordination gate the existing suites do not cover: more than two
 * independent processes running the full refresh -> read -> claim -> complete
 * cycle over several tasks on one ref, with separate caches and with one
 * shared persistent bare cache, audited from the committed state.
 */

type Audit = {
  readonly exactlyOneClaim: number
  readonly healthy: boolean
  readonly indeterminate: number
  readonly problems: readonly string[]
  readonly verifiedConfirmed: number
}
type Write = {
  readonly kind: string
  readonly resolution?: string
  readonly task: string
  readonly worker: string
}
type Row = Record<string, unknown>
type Dist = { readonly n: number; readonly ms: { readonly median: number | null } }
type RaStats = {
  readonly auditTasks: (input: {
    readonly claims: readonly Row[]
    readonly completions: readonly Row[]
    readonly limit: number
    readonly reported: readonly Write[]
    readonly tasks: readonly Row[]
  }) => Audit
  readonly gitCounts: (events: readonly { command: string; exitCode: number; ms: number }[]) => {
    readonly fetches: number
    readonly local: number
    readonly network: number
    readonly pushes: number
    readonly pushesOk: number
  }
  readonly outcomeOf: (error: unknown) => string
  readonly redactPaths: <T>(value: T, roots: readonly (readonly [string, string])[]) => T
  readonly serializeError: (error: unknown) => Record<string, unknown>
  readonly summarizeScenario: (input: {
    readonly audits: readonly {
      readonly completions: number
      readonly healthy: boolean
      readonly verifiedConfirmed: number
    }[]
    readonly elapsedMs: number
    readonly workers: readonly Record<string, unknown>[]
  }) => {
    readonly conflictDetection: Dist
    readonly conflictRate: number | null
    readonly healthy: boolean
    readonly indeterminate: number
    readonly successesWithExtraNetwork: number
    readonly verifiedConfirmedWrites: number
    readonly verifiedConfirmedWritesPerSecond: number | null
  }
  readonly taskScenarios: (input: {
    readonly sharedCache?: boolean
    readonly tasksPerWriter: number
    readonly writerCounts: readonly number[]
  }) => readonly {
    readonly cache: string
    readonly key: string
    readonly layout: string
    readonly limit: number
    readonly refs: number
  }[]
}
type Faults = {
  readonly gitFaults: (input: { readonly directory: string; readonly realGit: string }) => Promise<{
    arm(fault: string): Promise<void>
    readonly binary: string
    calls(): Promise<readonly string[]>
    disarm(fault: string): Promise<void>
  }>
}

const SCRIPTS = new URL("../scripts/revision-aware/", import.meta.url)
const ra = (await import(new URL("ra-stats.mjs", SCRIPTS).href)) as RaStats
const faults = (await import(new URL("git-faults.mjs", SCRIPTS).href)) as Faults

const task = (id: string, status: string, claimed = "", ord = 0) => ({
  claimed_by: claimed,
  completed_by: status === "done" ? claimed : "",
  id,
  ord,
  status,
})

describe("revision-aware harness helpers (#13)", () => {
  it("audits exactly one claim and one completion per task from the committed state", () => {
    const healthy = ra.auditTasks({
      claims: [
        { task_id: "t0", worker: "w1" },
        { task_id: "t1", worker: "w2" },
      ],
      completions: [
        { task_id: "t0", worker: "w1" },
        { task_id: "t1", worker: "w2" },
      ],
      limit: 2,
      reported: [
        { kind: "claim", task: "t0", worker: "w1" },
        { kind: "completion", task: "t0", worker: "w1" },
        { kind: "claim", task: "t1", worker: "w2" },
        { kind: "completion", task: "t1", worker: "w2" },
      ],
      tasks: [
        task("t0", "done", "w1", 0),
        task("t1", "done", "w2", 1),
        task("t2", "pending", "", 2),
      ],
    })
    expect(healthy).toMatchObject({
      exactlyOneClaim: 2,
      healthy: true,
      problems: [],
      verifiedConfirmed: 4,
    })

    const duplicated = ra.auditTasks({
      claims: [
        { task_id: "t0", worker: "w1" },
        { task_id: "t0", worker: "w2" },
      ],
      completions: [{ task_id: "t0", worker: "w1" }],
      limit: 1,
      reported: [
        { kind: "claim", task: "t0", worker: "w1" },
        { kind: "claim", task: "t0", worker: "w2" },
        { kind: "completion", task: "t0", worker: "w1" },
      ],
      tasks: [task("t0", "done", "w1")],
    })
    expect(duplicated.healthy).toBe(false)
    expect(duplicated.problems).toContain("t0: 2 claims")

    // A confirmed write that is not committed, and a committed one nobody reported.
    const lost = ra.auditTasks({
      claims: [{ task_id: "t0", worker: "w2" }],
      completions: [{ task_id: "t0", worker: "w2" }],
      limit: 1,
      reported: [
        { kind: "claim", task: "t0", worker: "w1" },
        { kind: "completion", task: "t0", worker: "w2" },
      ],
      tasks: [task("t0", "done", "w2")],
    })
    expect(lost.problems).toEqual([
      "reported confirmed claim:t0:w1 is not committed",
      "committed claim:t0:w2 was reported by no worker",
    ])
    expect(lost.verifiedConfirmed).toBe(1)

    // An indeterminate write that resolution settled as committed is accounted for, separately.
    const resolved = ra.auditTasks({
      claims: [{ task_id: "t0", worker: "w1" }],
      completions: [{ task_id: "t0", worker: "w1" }],
      limit: 1,
      reported: [
        { kind: "claim", resolution: "committed", task: "t0", worker: "w1" },
        { kind: "completion", task: "t0", worker: "w1" },
      ],
      tasks: [task("t0", "done", "w1")],
    })
    expect(resolved).toMatchObject({ healthy: true, indeterminate: 1, verifiedConfirmed: 1 })
  })

  it("counts only verified writes as throughput and flags extra network on successes", () => {
    const success = { git: { fetches: 0, network: 1, pushes: 1 }, ms: 100, outcome: "confirmed" }
    const summary = ra.summarizeScenario({
      audits: [{ completions: 1, healthy: true, verifiedConfirmed: 2 }],
      elapsedMs: 2000,
      workers: [
        {
          attempts: [
            success,
            { ...success, git: { fetches: 1, network: 2, pushes: 1 } },
            { git: { fetches: 1, network: 2, pushes: 1 }, ms: 300, outcome: "conflict" },
            { git: { fetches: 0, network: 1, pushes: 1 }, ms: 900, outcome: "indeterminate" },
          ],
          conflictRefreshes: [{ git: { fetches: 1, network: 1, pushes: 0 }, ms: 50 }],
          cycleRefreshes: [],
          errors: [],
        },
      ],
    })
    expect(summary).toMatchObject({
      conflictRate: 0.25,
      indeterminate: 1,
      successesWithExtraNetwork: 1,
      verifiedConfirmedWrites: 2,
      verifiedConfirmedWritesPerSecond: 1,
    })
    expect(summary.conflictDetection).toMatchObject({ ms: { median: 300 }, n: 1 })
  })

  it("lays out same-ref and independent-ref scenarios for 1/4/16 writers", () => {
    const scenarios = ra.taskScenarios({ tasksPerWriter: 2, writerCounts: [1, 4, 16] })
    expect(scenarios.map((scenario) => scenario.key)).toEqual([
      "sameRef-separate-w1",
      "independent-separate-w1",
      "sameRef-separate-w4",
      "sameRef-shared-w4",
      "independent-separate-w4",
      "sameRef-separate-w16",
      "sameRef-shared-w16",
      "independent-separate-w16",
    ])
    expect(scenarios.find((s) => s.key === "sameRef-shared-w16")).toMatchObject({
      limit: 32,
      refs: 1,
    })
    expect(scenarios.find((s) => s.key === "independent-separate-w16")).toMatchObject({
      limit: 2,
      refs: 16,
    })
  })

  it("classifies outcomes and counts network processes", () => {
    expect(ra.outcomeOf(null)).toBe("confirmed")
    expect(ra.outcomeOf({ name: "GitDbRevisionConflictError" })).toBe("conflict")
    expect(ra.outcomeOf({ name: "GitDbPublicationUncertainError" })).toBe("indeterminate")
    expect(ra.outcomeOf({ name: "GitDbPublicationPendingError" })).toBe("pending")
    expect(ra.outcomeOf({ name: "TypeError" })).toBe("failed")
    expect(
      ra.gitCounts([
        { command: "push", exitCode: 1, ms: 5 },
        { command: "fetch", exitCode: 0, ms: 5 },
        { command: "cat-file", exitCode: 0, ms: 1 },
      ]),
    ).toMatchObject({ fetches: 1, local: 1, network: 2, pushes: 1, pushesOk: 0 })
    const error = Object.assign(new Error("stale"), {
      expectedRevision: "a",
      observed: { status: "unknown" },
      stack: "secret stack",
    })
    expect(ra.serializeError(error)).toEqual({
      expectedRevision: "a",
      message: "stale",
      name: "Error",
      observed: { status: "unknown" },
    })
    expect(ra.redactPaths({ path: "/tmp/x/y" }, [["/tmp/x", "<scratch>"]])).toEqual({
      path: "<scratch>/y",
    })
  })
})

describe("revision-aware harness fault wrapper (#13)", () => {
  let root: string
  beforeAll(async () => {
    hermeticGitEnvironment()
    root = await mkdtemp(join(tmpdir(), "gitdb-ra-faults-"))
  })
  afterAll(async () => {
    await rm(root, { force: true, recursive: true })
  })

  it("injects a fetch failure only while armed and logs subcommands only", async () => {
    const remote = await BareGitHubRemote.create()
    const realGit = `${(await runGit(["--exec-path"])).stdout.toString("utf8").trim()}/git`
    const control = await faults.gitFaults({ directory: join(root, "w"), realGit })
    const cache = join(root, "cache.git")
    await runGit(["init", "--bare", "--quiet", cache])
    const fetch = async () =>
      await runGitAllowFailure(
        ["--git-dir", cache, "fetch", "--quiet", remote.url, "+refs/heads/main:refs/x"],
        {
          gitBinary: control.binary,
        },
      )
    expect((await fetch()).exitCode).toBe(0)
    await control.arm("failFetch")
    const failed = await fetch()
    expect(failed.exitCode).toBe(128)
    expect(String(failed.stderr)).toContain("injected fetch failure")
    await control.disarm("failFetch")
    expect((await fetch()).exitCode).toBe(0)
    expect(await control.calls()).toEqual(["fetch", "fetch", "fetch"])
  })
})

describe("multi-writer coordination cycle across independent processes (#13)", {
  timeout: 300_000,
}, () => {
  const roots: string[] = []
  beforeAll(() => {
    hermeticGitEnvironment()
  })
  afterAll(async () => {
    for (const root of roots) await rm(root, { force: true, recursive: true })
  })

  const WRITERS = 4
  const TASKS = 4

  /** A `gitBinary` wrapper that logs `<node pid> <subcommand>` for every Git process. */
  async function pidLoggingGit(root: string): Promise<{ binary: string; log: string }> {
    const realGit = `${(await runGit(["--exec-path"])).stdout.toString("utf8").trim()}/git`
    const log = join(root, "calls.log")
    await writeFile(log, "")
    const binary = join(root, "git")
    await writeFile(
      binary,
      [
        "#!/bin/sh",
        'sub=""; skip=0; for a in "$@"; do if [ "$skip" = 1 ]; then skip=0; continue; fi; case "$a" in --git-dir|-C|-c) skip=1 ;; -*) ;; *) sub="$a"; break ;; esac; done',
        `printf '%s %s\\n' "$PPID" "$sub" >> '${log}'`,
        `exec '${realGit}' "$@"`,
        "",
      ].join("\n"),
    )
    await chmod(binary, 0o755)
    return { binary, log }
  }

  describe.each([
    { name: "separate caches", shared: false },
    { name: "one shared persistent bare cache", shared: true },
  ])("four processes with $name", ({ shared }) => {
    it("process every task exactly once, publish only confirmed writes, and leave the caches clean", async () => {
      const root = await mkdtemp(join(tmpdir(), "gitdb-ra-cycle-"))
      roots.push(root)
      const remote = await BareGitHubRemote.create()
      const seeder = await GitDb.open({
        store: new NativeGitPlaintextStore({
          cacheDir: join(root, "seed.git"),
          publication: "remoteAuthoritative",
          remote: remote.url,
        }),
      })
      await seeder.execute(
        "CREATE TABLE tasks (id STRING PRIMARY KEY, status STRING, claimed_by STRING)",
      )
      await seeder.execute("CREATE TABLE claims (task_id STRING, worker STRING)")
      await seeder.execute("CREATE TABLE completions (task_id STRING, worker STRING)")
      await seeder.execute(
        `INSERT INTO tasks VALUES ${Array.from({ length: TASKS }, (_, i) => `('t${i}', 'pending', '')`).join(", ")}`,
      )
      const base = await remote.head()
      const git = await pidLoggingGit(root)
      const go = join(root, "go")
      const caches = Array.from({ length: WRITERS }, (_, i) =>
        join(root, shared ? "shared.git" : `w${i}.git`),
      )
      const workers = caches.map((cache, i) =>
        supportProcess("remote-task-cycle-worker.ts", [
          cache,
          remote.url,
          git.binary,
          `w${i}`,
          go,
          git.log,
        ]),
      )
      try {
        for (const worker of workers) await worker.waitFor(/"event":"ready"/, 120_000)
        await writeFile(go, "")
        for (const worker of workers) await worker.waitFor(/"event":"report"/, 240_000)
      } finally {
        for (const worker of workers) worker.child.kill()
      }
      const events = workers.flatMap((worker) =>
        worker
          .stdout()
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => JSON.parse(line) as Record<string, unknown>),
      )
      expect(events.filter((event) => event["event"] === "error")).toEqual([])
      const attempts = events.filter((event) => event["event"] === "attempt")
      const confirmed = attempts.filter((event) => event["outcome"] === "confirmed")
      const conflicts = attempts.filter((event) => event["outcome"] === "conflict")

      // Every confirmed write is exactly one push and nothing else on the network.
      for (const event of confirmed) expect(event["network"]).toEqual(["push"])
      // Every conflict is one push and one observation fetch, typed with the base it named.
      for (const event of conflicts) {
        expect(event["network"]).toEqual(["push", "fetch"])
        expect(event["expectedRevision"]).toBe(event["base"])
        expect(event["observed"]).toMatchObject({ status: "observed" })
        expect(event["revision"]).toBe(event["base"])
      }
      // A definite failure published nothing and left the handle on its base.
      for (const event of attempts.filter((item) => item["outcome"] === "failed")) {
        expect(event["network"]).toEqual([])
        expect(event["revision"]).toBe(event["base"])
      }
      expect(
        attempts.every((event) =>
          ["confirmed", "conflict", "failed", "noop"].includes(String(event["outcome"])),
        ),
      ).toBe(true)
      // GitDB never re-ran a callback: one callback per attempt in every process.
      for (const report of events.filter((event) => event["event"] === "report")) {
        expect(report["callbacks"]).toBe(report["attempts"])
      }

      // Committed state: every task claimed once and completed once, by the same worker.
      const audit = await GitDb.open({
        store: new NativeGitPlaintextStore({
          cacheDir: join(root, "audit.git"),
          publication: "remoteAuthoritative",
          remote: remote.url,
        }),
      })
      const tasks = await audit.query("SELECT * FROM tasks ORDER BY id")
      const claims = await audit.query("SELECT * FROM claims")
      const completions = await audit.query("SELECT * FROM completions")
      expect(tasks.map((row) => row["status"])).toEqual(Array(TASKS).fill("done"))
      for (const row of tasks) {
        const taskClaims = claims.filter((claim) => claim["task_id"] === row["id"])
        const taskCompletions = completions.filter((done) => done["task_id"] === row["id"])
        expect(taskClaims).toHaveLength(1)
        expect(taskCompletions).toHaveLength(1)
        expect(taskClaims[0]?.["worker"]).toBe(row["claimed_by"])
        expect(taskCompletions[0]?.["worker"]).toBe(row["claimed_by"])
      }
      // The confirmed writes the workers saw are exactly the committed ones, as a linear history.
      const reported = confirmed
        .map((event) => `${event["kind"]}:${event["task"]}:${event["worker"]}`)
        .sort()
      const committed = [
        ...claims.map((claim) => `claim:${claim["task_id"]}:${claim["worker"]}`),
        ...completions.map((done) => `completion:${done["task_id"]}:${done["worker"]}`),
      ].sort()
      expect(reported).toEqual(committed)
      const head = await remote.head()
      expect(
        (
          await runGit(["--git-dir", remote.gitDir, "rev-list", "--count", `${base}..${head}`])
        ).stdout
          .toString("utf8")
          .trim(),
      ).toBe(String(2 * TASKS))
      expect(
        (
          await runGit([
            "--git-dir",
            remote.gitDir,
            "rev-list",
            "--count",
            "--merges",
            `${base}..${head}`,
          ])
        ).stdout
          .toString("utf8")
          .trim(),
      ).toBe("0")
      // With four writers on one ref and one task at a time, someone must have lost.
      expect(conflicts.length).toBeGreaterThan(0)

      for (const cache of [...new Set(caches)]) {
        const refs = (
          await runGit(["--git-dir", cache, "for-each-ref", "--format=%(refname)", "refs/gitdb/"])
        ).stdout
          .toString("utf8")
          .split("\n")
          .filter((ref) => ref !== "")
        expect(refs.filter((ref) => /\/(candidate|fetch|pending)\//.test(ref))).toEqual([])
        const files = await readdir(cache, { recursive: true })
        expect(files.filter((file) => file.endsWith(".lock") || /(^|\/)index$/.test(file))).toEqual(
          [],
        )
      }
    })
  })
})
