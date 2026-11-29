import { rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import {
  defineTable,
  GitDb,
  GitDbPublicationPendingError,
  GitDbPublicationRejectedError,
  GitDbPublicationUncertainError,
  GitDbRevisionConflictError,
  type NativeGitPendingPublication,
  type NativeGitPlaintextStore,
  type NativeGitPublicationResolution,
} from "../src/index.js"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { DATABASE_REFS } from "./support/database-refs.js"
import {
  disconnect,
  gitControl,
  KILL_PARENT,
  supportProcess,
  waitUntil,
} from "./support/git-control.js"
import { PublicationModeLab, publishedJournal } from "./support/publication-modes.js"

/**
 * Restart-safe recovery of remote-authoritative publication (#12). Every
 * initialization and write durably records its attempt (stable id, target,
 * expected base, exact candidate) and pins it before the push; an attempt
 * without a terminal outcome blocks writes through its authority until it is
 * resolved explicitly from verified remote evidence. Processes are killed
 * (SIGKILL) at exact Git commands in independent child processes sharing one
 * persistent bare cache, on real temporary bare remotes.
 */

const github = vi.hoisted(() => ({ remote: undefined as { octokit(): unknown } | undefined }))

vi.mock("@octokit/rest", () => ({
  Octokit: vi.fn(function MockOctokit() {
    if (github.remote === undefined) {
      throw new Error("no bare GitHub remote configured for this test")
    }
    return github.remote.octokit()
  }),
}))

const Task = defineTable({
  columns: { claimed_by: "STRING", id: "STRING", status: "STRING" },
  name: "tasks",
  primaryKey: "id",
  row: z.object({ claimed_by: z.string(), id: z.string(), status: z.string() }),
})

const TASKS = "SELECT id, status FROM tasks ORDER BY id"
const insertOf = (id: string) =>
  `INSERT INTO tasks (id, status, claimed_by) VALUES ('${id}', 'pending', '')`

/** Crash points: each kills the publishing process at one exact Git command. */
const CRASHES = {
  /** Before the candidate's blobs are written. */
  beforeCandidate: { pattern: '*" --stdin-paths "*', script: KILL_PARENT },
  /** After the candidate commit exists, before anything is recorded. */
  afterCandidate: { after: true, pattern: '*" commit-tree "*" -F - "*', script: KILL_PARENT },
  /** After the durable record, before the push starts. */
  beforePush: { pattern: '*" push "*', script: KILL_PARENT },
  /** While the push runs (the remote holds it in a slow hook); the push itself continues. */
  duringPush: { pattern: '*" push "*', script: '( sleep 0.5; kill -9 "$PPID" ) &' },
  /** After the remote accepted the update, before anything local is promoted. */
  afterAccept: { after: true, pattern: '*" push "*', script: KILL_PARENT },
  /** Settlement: after the terminal outcome is recorded, before the confirmed revision moves. */
  afterOutcome: { after: true, pattern: '*" update-ref "*"/settled/"*', script: KILL_PARENT },
  /** Settlement: before the pending record is cleared. */
  beforeClear: { pattern: '*" -d "*"/pending"*', script: KILL_PARENT },
  /** Settlement bookkeeping fails (no crash): the pending record cannot be cleared. */
  failClear: { pattern: '*" -d "*"/pending"*', script: "exit 1" },
  /** The push takes a while, holding the same-cache publication lock. */
  slowPush: { pattern: '*" push "*', script: "sleep 6" },
} as const
type Crash = keyof typeof CRASHES

describe.each(DATABASE_REFS)("restart-safe recovery of remote-authoritative publication ($name)", {
  timeout: 300_000,
}, ({ ref }) => {
  const lab = new PublicationModeLab(
    (remote) => {
      github.remote = remote
    },
    { ref },
  )
  const extra: (() => Promise<void>)[] = []

  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    for (const dispose of extra.splice(0)) await dispose()
    await lab.dispose()
    github.remote = undefined
  })

  /** A remote holding a Phase 1 database with two tasks, and its writer on its own cache. */
  async function seeded() {
    const remote = await lab.remote()
    const legacy = await GitDb.open({
      store: lab.native({ cacheDir: await lab.cacheDir(), remote: remote.url }),
      syncSchema: true,
      tables: [Task],
    })
    await legacy.table(Task).insertMany([
      { claimed_by: "", id: "task-1", status: "pending" },
      { claimed_by: "", id: "task-2", status: "pending" },
    ])
    return { legacy, remote }
  }

  /** One shared cache, a fault-injecting Git wrapper and plain-Git stores on that cache. */
  async function harness(remote: BareGitHubRemote) {
    const cache = await lab.cacheDir()
    const control = await gitControl(await lab.scratch("git"), CRASHES)
    const store = (gitBinary?: string): NativeGitPlaintextStore =>
      lab.native({
        cacheDir: cache,
        publication: "remoteAuthoritative",
        remote: remote.url,
        ...(gitBinary === undefined ? {} : { gitBinary }),
      })
    /** Runs one worker operation in an independent process, optionally killed at `crash`. */
    const worker = async (operation: string, arg?: string, crash?: Crash, binary?: string) => {
      if (crash !== undefined) await control.arm(crash)
      const child = supportProcess(
        "remote-recovery-worker.ts",
        [
          cache,
          remote.url,
          binary ?? control.binary,
          operation,
          ...(arg === undefined ? [] : [arg]),
        ],
        ref === undefined ? {} : { GITDB_TEST_DATABASE_REF: ref },
      )
      await child.exited
      if (crash !== undefined) await control.disarm(crash)
      const events = child
        .stdout()
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
      return { child, events, stderr: child.stderr() }
    }
    return { cache, control, store, worker }
  }

  async function refAt(cache: string, ref: string): Promise<string | null> {
    const result = await runGitAllowFailure([
      "--git-dir",
      cache,
      "rev-parse",
      "--verify",
      "-q",
      ref,
    ])
    return result.exitCode === 0 ? result.stdout.toString("utf8").trim() : null
  }

  async function hasObject(cache: string, oid: string): Promise<boolean> {
    return (await runGitAllowFailure(["--git-dir", cache, "cat-file", "-e", oid])).exitCode === 0
  }

  async function remoteHead(remote: BareGitHubRemote): Promise<string | null> {
    const result = await runGitAllowFailure([
      "--git-dir",
      remote.gitDir,
      "rev-parse",
      "--verify",
      "-q",
      remote.ref,
    ])
    return result.exitCode === 0 ? result.stdout.toString("utf8").trim() : null
  }

  async function parentsOf(remote: BareGitHubRemote, commit: string): Promise<string[]> {
    const listed = await runGit([
      "--git-dir",
      remote.gitDir,
      "rev-list",
      "--parents",
      "-n",
      "1",
      commit,
    ])
    return listed.stdout.toString("utf8").trim().split(" ").slice(1)
  }

  /** The remote's logical journal (SQL in order), read by a fresh Phase 1 reader. */
  async function journal(remote: BareGitHubRemote): Promise<readonly string[]> {
    return (await publishedJournal(await lab.phase1Reader(remote))).sql
  }

  const inserts = (sql: readonly string[], id: string) =>
    sql.filter((statement) => statement === insertOf(id)).length

  /** The last confirmed view of the cache: what any reopen serves while something is pending. */
  async function expectConfirmedView(
    store: NativeGitPlaintextStore,
    revision: string | null,
    tasks: readonly unknown[],
  ) {
    for (const freshness of ["validate", "cached"] as const) {
      const db = await GitDb.open({ freshness, store })
      expect(db.getRevision()?.revision).toBe(revision)
      expect(await db.query(TASKS).catch(() => [])).toEqual(tasks)
    }
  }

  const BASE_TASKS = [
    { id: "task-1", status: "pending" },
    { id: "task-2", status: "pending" },
  ]
  const WITH_X = [...BASE_TASKS, { id: "task-x", status: "pending" }]

  /** Opens through the shared cache once (confirming the base), then crashes a write at `crash`. */
  async function crashedWrite(crash: Crash) {
    const { legacy, remote } = await seeded()
    const run = await harness(remote)
    const base = await remote.head()
    const crashed = await run.worker("write", "task-x", crash)
    expect(crashed.child.child.signalCode).toBe("SIGKILL")
    expect(crashed.events.at(-1)).toMatchObject({ event: "open", revision: base })
    if (crash !== "beforeClear") {
      // Settlement only advances the confirmed revision after its outcome is recorded.
      expect(await refAt(run.cache, run.store().confirmedRevisionRef)).toBe(base)
    }
    return { ...run, base, legacy, remote }
  }

  /** Repeats resolution (also from another store) and expects the identical terminal result. */
  async function expectIdempotent(
    store: () => NativeGitPlaintextStore,
    settled: NativeGitPublicationResolution,
    attemptId: string,
  ) {
    await expect(store().resolvePendingPublication()).resolves.toEqual({ status: "none" })
    await expect(store().resolvePendingPublication({ attemptId })).resolves.toEqual(settled)
    await expect(store().resolvePendingPublication({ attemptId, retry: true })).resolves.toEqual(
      settled,
    )
    expect(await store().readPendingPublication()).toBeNull()
  }

  describe("a process killed during a write", () => {
    for (const crash of ["beforeCandidate", "afterCandidate"] as const) {
      it(`${crash}: nothing recorded or pushed; the confirmed view stays; writes continue`, async () => {
        const run = await crashedWrite(crash)
        expect(await run.control.pushes()).toHaveLength(0)
        const store = run.store()
        expect(await store.readPendingPublication()).toBeNull()
        await expect(store.resolvePendingPublication()).resolves.toEqual({ status: "none" })
        await expectConfirmedView(store, run.base, BASE_TASKS)
        expect(await remoteHead(run.remote)).toBe(run.base)
        // The lost write was never acknowledged; the application writes it again explicitly.
        const db = await GitDb.open({ store: run.store() })
        await db.execute(insertOf("task-x"))
        expect(await db.query(TASKS)).toEqual(WITH_X)
        expect(inserts(await journal(run.remote), "task-x")).toBe(1)
      })
    }

    it("after the durable record, before the push: unknown until an explicit exact retry", async () => {
      const run = await crashedWrite("beforePush")
      expect(await run.control.pushes()).toHaveLength(1)
      expect(await remoteHead(run.remote)).toBe(run.base)
      const store = run.store()
      const pending = (await store.readPendingPublication()) as NativeGitPendingPublication
      expect(pending).toMatchObject({
        expectedRevision: run.base,
        operation: "write",
        outcome: null,
        target: {
          branch: run.remote.databaseBranch,
          prefix: "gitdb/v1",
          ref: run.remote.ref,
        },
      })
      expect(pending.attemptId).toMatch(/^[0-9a-f]{32}$/)
      // The candidate carries the attempt identity and is pinned by the record.
      const message = await runGit([
        "--git-dir",
        run.cache,
        "log",
        "-1",
        "--format=%B",
        pending.candidateRevision,
      ])
      expect(message.stdout.toString("utf8")).toContain(`GitDB-Attempt: ${pending.attemptId}`)
      await runGit(["--git-dir", run.cache, "gc", "--quiet", "--prune=now"])
      expect(await hasObject(run.cache, pending.candidateRevision)).toBe(true)

      // Reads keep the last confirmed view; writes and initialization are refused.
      await expectConfirmedView(store, run.base, BASE_TASKS)
      const db = await GitDb.open({ store: run.store() })
      await expect(db.execute(insertOf("task-y"))).rejects.toBeInstanceOf(
        GitDbPublicationPendingError,
      )
      await expect(db.refresh()).rejects.toBeInstanceOf(GitDbPublicationPendingError)
      expect(await db.query(TASKS)).toEqual(BASE_TASKS)

      // The remote at the expected base settles nothing, however often it is asked.
      for (let round = 0; round < 2; round += 1) {
        await expect(run.store().resolvePendingPublication()).resolves.toMatchObject({
          attempt: { attemptId: pending.attemptId },
          observed: { revision: run.base, status: "observed" },
          reason: "remoteAtExpected",
          status: "unknown",
        })
      }
      expect(await run.store().readPendingPublication()).toEqual(pending)

      // Explicit retry: exactly the recorded candidate on exactly the original lease.
      const retry = run.store(run.control.binary)
      const settled = await retry.resolvePendingPublication({ retry: true })
      expect(settled).toMatchObject({
        attemptId: pending.attemptId,
        candidateRevision: pending.candidateRevision,
        evidence: "acknowledgement",
        expectedRevision: run.base,
        status: "committed",
      })
      const pushed = (await run.control.pushes()).at(-1) ?? ""
      expect(pushed).toContain(`--force-with-lease=${run.remote.ref}:${run.base}`)
      expect(pushed).toContain(`${pending.candidateRevision}:${run.remote.ref}`)
      expect(await remoteHead(run.remote)).toBe(pending.candidateRevision)
      expect(await parentsOf(run.remote, pending.candidateRevision)).toEqual([run.base])
      await expectIdempotent(run.store, settled, pending.attemptId)
      expect(await run.control.pushes()).toHaveLength(2)

      // The confirmed revision is the candidate; the logical write is there exactly once.
      expect(await refAt(run.cache, run.store().confirmedRevisionRef)).toBe(
        pending.candidateRevision,
      )
      await expectConfirmedView(run.store(), pending.candidateRevision, WITH_X)
      const refreshed = await db.refresh()
      expect(refreshed).toMatchObject({ revision: pending.candidateRevision })
      expect(await db.query(TASKS)).toEqual(WITH_X)
      expect(inserts(await journal(run.remote), "task-x")).toBe(1)
      // Writes through the authority continue.
      await db.execute(insertOf("task-y"))
      expect(inserts(await journal(run.remote), "task-y")).toBe(1)
    })

    it("during the push: unknown while it is in flight, committed once it lands", async () => {
      const { remote } = await seeded()
      const run = await harness(remote)
      const base = await remote.head()
      const hook = join(remote.gitDir, "hooks", "pre-receive")
      await writeFile(hook, "#!/bin/sh\nsleep 4\n", { mode: 0o755 })
      const crashed = await run.worker("write", "task-x", "duringPush")
      expect(crashed.child.child.signalCode).toBe("SIGKILL")
      const pending = (await run.store().readPendingPublication()) as NativeGitPendingPublication
      expect(pending).toMatchObject({ expectedRevision: base, outcome: null })
      // The push is still held by the remote: the expected base proves nothing.
      await expect(run.store().resolvePendingPublication()).resolves.toMatchObject({
        reason: "remoteAtExpected",
        status: "unknown",
      })
      await expectConfirmedView(run.store(), base, BASE_TASKS)
      await waitUntil(async () => (await remoteHead(remote)) !== base, 30_000)
      await rm(hook)
      expect(await remoteHead(remote)).toBe(pending.candidateRevision)
      const settled = await run.store().resolvePendingPublication()
      expect(settled).toMatchObject({
        attemptId: pending.attemptId,
        evidence: "remoteTip",
        observedRevision: pending.candidateRevision,
        status: "committed",
      })
      await expectIdempotent(run.store, settled, pending.attemptId)
      expect(await run.control.pushes()).toHaveLength(1)
      expect(inserts(await journal(remote), "task-x")).toBe(1)
      await expectConfirmedView(run.store(), pending.candidateRevision, WITH_X)
    })

    it("after the remote accepted, before local promotion: committed from the tip or ancestry", async () => {
      const run = await crashedWrite("afterAccept")
      const pending = (await run.store().readPendingPublication()) as NativeGitPendingPublication
      expect(await remoteHead(run.remote)).toBe(pending.candidateRevision)
      // Nothing local was promoted: reads still serve the base.
      await expectConfirmedView(run.store(), run.base, BASE_TASKS)
      // Another writer advances past the candidate before anyone resolves.
      const other = await GitDb.open({
        store: lab.native({ cacheDir: await lab.cacheDir(), remote: run.remote.url }),
      })
      await other.execute(insertOf("task-z"))
      const tip = await remoteHead(run.remote)
      const settled = await run.store().resolvePendingPublication()
      expect(settled).toMatchObject({
        evidence: "remoteAncestry",
        observedRevision: tip,
        status: "committed",
      })
      await expectIdempotent(run.store, settled, pending.attemptId)
      // Only the candidate is confirmed, never the later revision it was found in.
      expect(await refAt(run.cache, run.store().confirmedRevisionRef)).toBe(
        pending.candidateRevision,
      )
      expect(await run.control.pushes()).toHaveLength(1)
      const sql = await journal(run.remote)
      expect(inserts(sql, "task-x")).toBe(1)
      expect(inserts(sql, "task-z")).toBe(1)
    })

    for (const crash of ["afterOutcome", "beforeClear"] as const) {
      it(`${crash} (interrupted settlement): the recorded outcome is kept and finished`, async () => {
        // The process is killed while settling an acknowledged push.
        const run = await crashedWrite(crash)
        const pending = (await run.store().readPendingPublication()) as NativeGitPendingPublication
        expect(pending.outcome).toMatchObject({
          attemptId: pending.attemptId,
          evidence: "acknowledgement",
          status: "committed",
        })
        expect(await refAt(run.cache, run.store().confirmedRevisionRef)).toBe(
          crash === "afterOutcome" ? run.base : pending.candidateRevision,
        )
        // Still pending: writes stay blocked until resolution finishes it.
        const db = await GitDb.open({ store: run.store() })
        await expect(db.execute(insertOf("task-y"))).rejects.toBeInstanceOf(
          GitDbPublicationPendingError,
        )
        const networkBefore = (await run.control.networkCalls()).length
        const settled = await run
          .store(run.control.binary)
          .resolvePendingPublication({ retry: true })
        expect(settled).toEqual(pending.outcome)
        expect(await run.control.networkCalls()).toHaveLength(networkBefore)
        await expectIdempotent(run.store, settled, pending.attemptId)
        expect(await refAt(run.cache, run.store().confirmedRevisionRef)).toBe(
          pending.candidateRevision,
        )
        expect(inserts(await journal(run.remote), "task-x")).toBe(1)
      })
    }
  })

  it("an acknowledged write whose settlement fails stays acknowledged and is finished by resolution", async () => {
    const { remote } = await seeded()
    const run = await harness(remote)
    const db = await GitDb.open({ store: run.store(run.control.binary) })
    await run.control.arm("failClear")
    await db.execute(insertOf("task-x"))
    await run.control.disarm("failClear")
    // The write is installed: the remote acknowledged it.
    expect(await db.query(TASKS)).toEqual(WITH_X)
    const pending = (await run.store().readPendingPublication()) as NativeGitPendingPublication
    expect(pending.outcome).toMatchObject({ evidence: "acknowledgement", status: "committed" })
    expect(db.getRevision()?.revision).toBe(pending.candidateRevision)
    await expect(db.execute(insertOf("task-y"))).rejects.toBeInstanceOf(
      GitDbPublicationPendingError,
    )
    const settled = await run.store().resolvePendingPublication()
    expect(settled).toEqual(pending.outcome)
    await db.execute(insertOf("task-y"))
    const sql = await journal(remote)
    expect(inserts(sql, "task-x")).toBe(1)
    expect(inserts(sql, "task-y")).toBe(1)
  })

  describe("non-commit and incomplete evidence", () => {
    it("settles not committed only on verified append-only exclusion", async () => {
      const run = await crashedWrite("beforePush")
      const pending = (await run.store().readPendingPublication()) as NativeGitPendingPublication
      // Incomplete evidence never settles it: unreachable remote, truncated history.
      const reconnect = await disconnect(run.remote)
      await expect(run.store().resolvePendingPublication()).resolves.toMatchObject({
        observed: { status: "unknown" },
        reason: "remoteUnavailable",
        status: "unknown",
      })
      await reconnect()
      await run.legacy.table(Task).insert({ claimed_by: "", id: "task-z", status: "pending" })
      const advanced = await remoteHead(run.remote)
      await writeFile(join(run.cache, "shallow"), `${run.base}\n`)
      await expect(run.store().resolvePendingPublication()).resolves.toMatchObject({
        reason: "historyIncomplete",
        status: "unknown",
      })
      await rm(join(run.cache, "shallow"))
      expect(await run.store().readPendingPublication()).toEqual(pending)

      // The ref advanced append-only past the lease's value without the candidate.
      const settled = await run.store().resolvePendingPublication({ retry: true })
      expect(settled).toMatchObject({
        attemptId: pending.attemptId,
        evidence: "excluded",
        observedRevision: advanced,
        status: "notCommitted",
      })
      await expectIdempotent(run.store, settled, pending.attemptId)
      expect(await run.control.pushes()).toHaveLength(1)
      expect(await refAt(run.cache, run.store().confirmedRevisionRef)).toBe(run.base)
      expect(inserts(await journal(run.remote), "task-x")).toBe(0)
      // Writes continue; the application decides whether to write again.
      const db = await GitDb.open({ store: run.store() })
      await db.execute(insertOf("task-x"))
      expect(inserts(await journal(run.remote), "task-x")).toBe(1)
    })

    it("reports deleted or rewritten history explicitly and keeps the attempt", async () => {
      const run = await crashedWrite("beforePush")
      const pending = (await run.store().readPendingPublication()) as NativeGitPendingPublication
      const ref = run.remote.ref
      const root = (
        await runGit(["--git-dir", run.remote.gitDir, "rev-list", "--max-parents=0", ref])
      ).stdout
        .toString("utf8")
        .trim()
      await runGit(["--git-dir", run.remote.gitDir, "update-ref", ref, root])
      await expect(run.store().resolvePendingPublication({ retry: true })).resolves.toMatchObject({
        attempt: { attemptId: pending.attemptId },
        kind: "rewritten",
        observedRevision: root,
        status: "historyViolation",
      })
      // The first violation is recorded durably for the attempt and kept.
      const recorded = {
        ...pending,
        historyViolation: expect.objectContaining({ kind: "rewritten", observedRevision: root }),
      }
      expect(await run.store().readPendingPublication()).toEqual(recorded)
      await runGit(["--git-dir", run.remote.gitDir, "update-ref", "-d", ref])
      await expect(run.store().resolvePendingPublication({ retry: true })).resolves.toMatchObject({
        attempt: { historyViolation: { kind: "rewritten" } },
        kind: "deleted",
        observedRevision: null,
        status: "historyViolation",
      })
      expect(await run.store().readPendingPublication()).toEqual(recorded)
      expect(await run.control.pushes()).toHaveLength(1)
      // Restored to the expected base, the outcome is unknown again, never cleared.
      await runGit(["--git-dir", run.remote.gitDir, "update-ref", ref, run.base])
      await expect(run.store().resolvePendingPublication()).resolves.toMatchObject({
        attempt: { historyViolation: { kind: "rewritten" } },
        reason: "remoteAtExpected",
        status: "unknown",
      })
      expect(await run.store().readPendingPublication()).toEqual(recorded)
    })
  })

  describe("initialization takes the same recovery path", () => {
    it("on an existing branch: a crash after the record, then an exact retry", async () => {
      const remote = await lab.remote()
      const base = await remote.head()
      const run = await harness(remote)
      const crashed = await run.worker("initialize", undefined, "beforePush")
      expect(crashed.child.child.signalCode).toBe("SIGKILL")
      const pending = (await run.store().readPendingPublication()) as NativeGitPendingPublication
      expect(pending).toMatchObject({ expectedRevision: base, operation: "initialize" })
      // Initializing again is refused; a reopen serves the verified uninitialized base.
      await expect(
        GitDb.open({ initialize: "ifMissing", store: run.store() }),
      ).rejects.toBeInstanceOf(GitDbPublicationPendingError)
      const unsettled = await GitDb.open({ store: run.store() })
      expect(unsettled.getRevision()).toMatchObject({ revision: base, sequence: 0 })
      const settled = await run.store(run.control.binary).resolvePendingPublication({ retry: true })
      expect(settled).toMatchObject({ evidence: "acknowledgement", status: "committed" })
      expect((await run.control.pushes()).at(-1)).toContain(
        `--force-with-lease=${remote.ref}:${base}`,
      )
      await expectIdempotent(run.store, settled, pending.attemptId)
      const opened = await GitDb.open({ initialize: "ifMissing", store: run.store() })
      expect(opened.getRevision()).toMatchObject({ revision: pending.candidateRevision })
      expect(opened.getRevision()?.initialization).toBeUndefined()
      expect(await run.control.pushes()).toHaveLength(2)
    })

    it("on an absent branch: create-only, both after acceptance and on retry", async () => {
      for (const crash of ["afterAccept", "beforePush"] as const) {
        const remote = await BareGitHubRemote.createEmpty("main", ref === undefined ? {} : { ref })
        extra.push(() => remote.dispose())
        const run = await harness(remote)
        const crashed = await run.worker("initialize", undefined, crash)
        expect(crashed.child.child.signalCode).toBe("SIGKILL")
        const pending = (await run.store().readPendingPublication()) as NativeGitPendingPublication
        expect(pending).toMatchObject({ expectedRevision: null, operation: "initialize" })
        await expectConfirmedView(run.store(), null, [])
        const settled = await run
          .store(run.control.binary)
          .resolvePendingPublication({ retry: true })
        expect(settled).toMatchObject({
          evidence: crash === "afterAccept" ? "remoteTip" : "acknowledgement",
          expectedRevision: null,
          status: "committed",
        })
        const pushes = await run.control.pushes()
        expect(pushes).toHaveLength(crash === "afterAccept" ? 1 : 2)
        // Create-only lease (an empty expected value) on every push of the candidate.
        for (const pushed of pushes) {
          expect(pushed).toContain(`--force-with-lease=${remote.ref}: --`)
          expect(pushed).toContain(`${pending.candidateRevision}:${remote.ref}`)
        }
        expect(await remoteHead(remote)).toBe(pending.candidateRevision)
        expect(await parentsOf(remote, pending.candidateRevision)).toEqual([])
        await expectIdempotent(run.store, settled, pending.attemptId)
        expect(await refAt(run.cache, run.store().confirmedRevisionRef)).toBe(
          pending.candidateRevision,
        )
      }
    })
  })

  it("concurrent recovery and cache cleanup from independent processes on one bare cache", async () => {
    const run = await crashedWrite("beforePush")
    const pending = (await run.store().readPendingPublication()) as NativeGitPendingPublication
    const plain = (await runGit(["--exec-path"])).stdout.toString("utf8").trim()
    const git = `${plain}/git`
    // One cleanup process at a time: Git itself refuses a second concurrent `git gc`.
    const cleaners = () => [run.worker("clean", "3", undefined, git)]

    // Observing resolvers and cleanups race: nothing settles, nothing is lost.
    const observing = await Promise.all([
      run.worker("resolve", undefined, undefined, git),
      run.worker("resolve", undefined, undefined, git),
      run.worker("resolve", undefined, undefined, git),
      ...cleaners(),
    ])
    for (const { events, stderr } of observing.slice(0, 3)) {
      expect(events.at(-1), stderr).toMatchObject({
        event: "resolved",
        resolution: { reason: "remoteAtExpected", status: "unknown" },
      })
    }
    for (const { events, stderr } of observing.slice(3)) {
      expect(events.at(-1), stderr).toEqual({ event: "cleaned" })
    }
    await runGit(["--git-dir", run.cache, "gc", "--quiet", "--prune=now"])
    expect(await hasObject(run.cache, pending.candidateRevision)).toBe(true)
    expect(await run.store().readPendingPublication()).toEqual(pending)

    // All resolvers target the same durable attempt. A slow worker may start after the winner clears pending.
    const retrying = await Promise.all([
      run.worker("retry", pending.attemptId, undefined, run.control.binary),
      run.worker("retry", pending.attemptId, undefined, run.control.binary),
      run.worker("retry", pending.attemptId, undefined, run.control.binary),
      ...cleaners(),
    ])
    const outcomes = retrying.slice(0, 3).map(({ events, stderr }) => {
      expect(events.at(-1), stderr).toMatchObject({ event: "resolved" })
      return events.at(-1)?.["resolution"]
    })
    expect(outcomes[0]).toMatchObject({
      attemptId: pending.attemptId,
      candidateRevision: pending.candidateRevision,
      status: "committed",
    })
    expect(outcomes[1]).toEqual(outcomes[0])
    expect(outcomes[2]).toEqual(outcomes[0])
    const late = await run.worker("retry", pending.attemptId, undefined, run.control.binary)
    expect(late.events.at(-1), late.stderr).toEqual({ event: "resolved", resolution: outcomes[0] })
    expect(await remoteHead(run.remote)).toBe(pending.candidateRevision)
    expect(await parentsOf(run.remote, pending.candidateRevision)).toEqual([run.base])
    await runGit(["--git-dir", run.cache, "gc", "--quiet", "--prune=now"])
    await expectIdempotent(
      run.store,
      outcomes[0] as NativeGitPublicationResolution,
      pending.attemptId,
    )
    expect(await refAt(run.cache, run.store().confirmedRevisionRef)).toBe(pending.candidateRevision)
    expect(inserts(await journal(run.remote), "task-x")).toBe(1)
    await expectConfirmedView(run.store(), pending.candidateRevision, WITH_X)
  })

  it("a held publication: parallel resolution stays unknown, a parallel writer gets its typed conflict", async () => {
    const { remote } = await seeded()
    const run = await harness(remote)
    const base = await remote.head()
    const writer = await GitDb.open({ store: run.store(run.control.binary) })
    const competitor = await GitDb.open({ store: run.store() })
    await run.control.arm("slowPush")
    const held = writer.execute(insertOf("task-x"))
    await waitUntil(async () => (await run.store().readPendingPublication()) !== null)
    const pending = (await run.store().readPendingPublication()) as NativeGitPendingPublication
    const competing = competitor.execute(insertOf("task-c")).catch((error: unknown) => error)
    // An independent resolver while the push is held: the base proves nothing.
    const plain = `${(await runGit(["--exec-path"])).stdout.toString("utf8").trim()}/git`
    const resolver = await run.worker("resolve", undefined, undefined, plain)
    expect(resolver.events.at(-1), resolver.stderr).toMatchObject({
      resolution: { reason: "remoteAtExpected", status: "unknown" },
    })
    await held
    await run.control.disarm("slowPush")
    expect(await writer.query(TASKS)).toEqual(WITH_X)
    const conflict = await competing
    expect(conflict).toBeInstanceOf(GitDbRevisionConflictError)
    expect(conflict).toMatchObject({
      expectedRevision: base,
      observed: { revision: pending.candidateRevision, status: "observed" },
    })
    // Both attempts are settled: the held one committed, the loser not committed.
    expect(await run.store().readPendingPublication()).toBeNull()
    await expect(
      run.store().resolvePendingPublication({ attemptId: pending.attemptId }),
    ).resolves.toMatchObject({ evidence: "acknowledgement", status: "committed" })
    // The loser refreshes its handle and decides again, as in #10.
    await competitor.refresh({ target: pending.candidateRevision })
    expect(await competitor.query(TASKS)).toEqual(WITH_X)
    const sql = await journal(remote)
    expect(inserts(sql, "task-x")).toBe(1)
    expect(inserts(sql, "task-c")).toBe(0)
  })

  /**
   * A deterministic wrapper gate: the first matching Git command of a store
   * using `binary` reports that it was reached, then waits until the test
   * opens the gate (no timing assumptions). `after` gates once the command
   * has run.
   */
  async function gatedGit(pattern: string, after = false) {
    const dir = await lab.scratch("gate")
    const reached = join(dir, "reached")
    const opened = join(dir, "open")
    const control = await gitControl(await lab.scratch("git"), {
      gate: {
        after,
        pattern,
        script: `if [ ! -e '${reached}' ]; then : > '${reached}'; while [ ! -e '${opened}' ]; do sleep 0.02; done; fi`,
      },
    })
    await control.arm("gate")
    return {
      binary: control.binary,
      control,
      open: async () => await writeFile(opened, ""),
      reached: async () => await waitUntil(async () => await exists(reached)),
    }
  }

  async function exists(path: string): Promise<boolean> {
    return await stat(path).then(
      () => true,
      () => false,
    )
  }

  async function rootOf(remote: BareGitHubRemote): Promise<string> {
    const ref = remote.ref
    return (await runGit(["--git-dir", remote.gitDir, "rev-list", "--max-parents=0", ref])).stdout
      .toString("utf8")
      .trim()
  }

  async function setRemote(remote: BareGitHubRemote, revision: string): Promise<void> {
    await runGit(["--git-dir", remote.gitDir, "update-ref", remote.ref, revision])
  }

  /** The settled attempt ids of the cache, from its outcome refs. */
  async function settledAttempts(cache: string): Promise<string[]> {
    const listed = await runGit([
      "--git-dir",
      cache,
      "for-each-ref",
      "--format=%(refname)",
      "refs/gitdb/revisions/",
    ])
    return listed.stdout
      .toString("utf8")
      .split("\n")
      .filter((ref) => ref.includes("/settled/"))
      .map((ref) => ref.slice(ref.lastIndexOf("/") + 1))
  }

  describe("review regressions", () => {
    it("a handle opened while an attempt is pending writes on its exact revision once it is settled", async () => {
      const run = await crashedWrite("beforePush")
      const pending = (await run.store().readPendingPublication()) as NativeGitPendingPublication
      // Opened while pending: the last confirmed view, at exactly the base.
      const db = await GitDb.open({ store: run.store(run.control.binary) })
      expect(db.getRevision()?.revision).toBe(run.base)
      await expect(db.execute(insertOf("task-y"))).rejects.toBeInstanceOf(
        GitDbPublicationPendingError,
      )
      // Another writer wins; the attempt is excluded append-only and settled.
      await run.legacy.table(Task).insert({ claimed_by: "", id: "task-z", status: "pending" })
      const winner = (await remoteHead(run.remote)) as string
      await expect(run.store().resolvePendingPublication()).resolves.toMatchObject({
        attemptId: pending.attemptId,
        evidence: "excluded",
        status: "notCommitted",
      })
      const pendingRef = run.store().confirmedRevisionRef.replace(/\/confirmed(?=\/|$)/, "/pending")
      expect(await refAt(run.cache, pendingRef)).toBeNull()
      // The handle keeps its exact installed revision: nothing is replayed or promoted.
      await expect(db.refresh({ freshness: "cached" })).resolves.toMatchObject({
        materialization: { kind: "unchanged" },
        revision: run.base,
      })
      expect(db.getRevision()?.revision).toBe(run.base)
      // Its next write is an ordinary exact-base attempt: the typed conflict, with the winner.
      const pushes = (await run.control.pushes()).length
      const conflict = await db.execute(insertOf("task-y")).catch((error: unknown) => error)
      expect(conflict).toBeInstanceOf(GitDbRevisionConflictError)
      expect(conflict).toMatchObject({
        expectedRevision: run.base,
        observed: { revision: winner, status: "observed" },
      })
      expect(await run.control.pushes()).toHaveLength(pushes + 1)
      expect(await db.query(TASKS)).toEqual(BASE_TASKS)
      // The caller refreshes, re-reads and decides to write again on the same handle.
      await expect(db.refresh({ target: winner })).resolves.toMatchObject({ revision: winner })
      const withZ = [...BASE_TASKS, { id: "task-z", status: "pending" }]
      expect(await db.query(TASKS)).toEqual(withZ)
      await db.execute(insertOf("task-y"))
      expect(await db.query(TASKS)).toEqual([
        ...BASE_TASKS,
        { id: "task-y", status: "pending" },
        { id: "task-z", status: "pending" },
      ])
      const sql = await journal(run.remote)
      expect(inserts(sql, "task-x")).toBe(0)
      expect(inserts(sql, "task-y")).toBe(1)
    })

    it("a detected history violation is durable: no later exclusion, positive evidence still settles", async () => {
      const run = await crashedWrite("afterAccept")
      const pending = (await run.store().readPendingPublication()) as NativeGitPendingPublication
      expect(pending.historyViolation).toBeNull()
      // The remote really accepted the candidate.
      expect(await remoteHead(run.remote)).toBe(pending.candidateRevision)
      const root = await rootOf(run.remote)
      await setRemote(run.remote, root)
      await expect(run.store().resolvePendingPublication()).resolves.toMatchObject({
        kind: "rewritten",
        observedRevision: root,
        status: "historyViolation",
      })
      // Recorded per attempt: a fresh store (another process, a restart) reads it.
      const violation = { kind: "rewritten", observedRevision: root }
      expect(await run.store().readPendingPublication()).toMatchObject({
        attemptId: pending.attemptId,
        historyViolation: violation,
        outcome: null,
      })
      // A failed observation keeps the attempt and its earlier evidence.
      const reconnect = await disconnect(run.remote)
      await expect(run.store().resolvePendingPublication()).resolves.toMatchObject({
        attempt: { historyViolation: violation },
        reason: "remoteUnavailable",
        status: "unknown",
      })
      await reconnect()
      // Restored to the base, then a sibling of the landed candidate becomes the tip.
      await setRemote(run.remote, run.base)
      await run.legacy.table(Task).insert({ claimed_by: "", id: "task-z", status: "pending" })
      const sibling = (await remoteHead(run.remote)) as string
      // A descendant of the base that does not contain the landed candidate.
      const ancestor = async (commit: string, descendant: string) =>
        (
          await runGitAllowFailure([
            "--git-dir",
            run.remote.gitDir,
            "merge-base",
            "--is-ancestor",
            commit,
            descendant,
          ])
        ).exitCode === 0
      expect(await ancestor(run.base, sibling)).toBe(true)
      expect(await ancestor(pending.candidateRevision, sibling)).toBe(false)
      for (const retry of [false, true]) {
        await expect(run.store().resolvePendingPublication({ retry })).resolves.toMatchObject({
          attempt: { attemptId: pending.attemptId, historyViolation: violation },
          kind: "rewritten",
          observedRevision: sibling,
          status: "historyViolation",
        })
      }
      // Still pending and pinned; nothing was confirmed or pushed.
      expect(await run.store().readPendingPublication()).toMatchObject({
        attemptId: pending.attemptId,
        historyViolation: violation,
      })
      await runGit(["--git-dir", run.cache, "gc", "--quiet", "--prune=now"])
      expect(await hasObject(run.cache, pending.candidateRevision)).toBe(true)
      expect(await refAt(run.cache, run.store().confirmedRevisionRef)).toBe(run.base)
      expect(await run.control.pushes()).toHaveLength(1)
      // Explicit positive evidence still settles it, and keeps the violation on record.
      await setRemote(run.remote, pending.candidateRevision)
      const settled = await run.store().resolvePendingPublication()
      expect(settled).toMatchObject({
        attemptId: pending.attemptId,
        evidence: "remoteTip",
        historyViolation: violation,
        observation: { revision: pending.candidateRevision, status: "observed" },
        status: "committed",
      })
      await expectIdempotent(run.store, settled, pending.attemptId)
      expect(await refAt(run.cache, run.store().confirmedRevisionRef)).toBe(
        pending.candidateRevision,
      )
      await runGit(["--git-dir", run.cache, "gc", "--quiet", "--prune=now"])
      expect(await hasObject(run.cache, pending.candidateRevision)).toBe(true)
    })

    it("a resolver holding stale exclusion evidence never settles past a newer recorded violation", async () => {
      const run = await crashedWrite("beforePush")
      const pending = (await run.store().readPendingPublication()) as NativeGitPendingPublication
      await run.legacy.table(Task).insert({ claimed_by: "", id: "task-z", status: "pending" })
      const advanced = (await remoteHead(run.remote)) as string
      // The slow resolver has fetched the append-only tip and stops right after.
      const gate = await gatedGit('*" fetch "*', true)
      const slow = run.store(gate.binary).resolvePendingPublication()
      await gate.reached()
      // Meanwhile the history is rewritten and another resolver records it.
      await setRemote(run.remote, await rootOf(run.remote))
      await expect(run.store().resolvePendingPublication()).resolves.toMatchObject({
        kind: "rewritten",
        status: "historyViolation",
      })
      await setRemote(run.remote, advanced)
      await gate.open()
      await expect(slow).resolves.toMatchObject({
        attempt: { attemptId: pending.attemptId },
        kind: "rewritten",
        status: "historyViolation",
      })
      expect(await run.store().readPendingPublication()).toMatchObject({
        attemptId: pending.attemptId,
        outcome: null,
      })
      expect(await refAt(run.cache, run.store().confirmedRevisionRef)).toBe(run.base)
    })

    it("an observing resolver never eclipses an in-progress publisher's acknowledgement", async () => {
      const { legacy, remote } = await seeded()
      const run = await harness(remote)
      const base = (await remote.head()) as string
      // The publisher is held at its push, after recording its attempt, under the lock.
      const held = await gatedGit('*" push "*')
      const writer = await GitDb.open({ store: run.store(held.binary) })
      const publishing = writer.execute(insertOf("task-x"))
      await held.reached()
      const pending = (await run.store().readPendingPublication()) as NativeGitPendingPublication
      // Another writer moves the ref past the base: it looks append-only excluded.
      await legacy.table(Task).insert({ claimed_by: "", id: "task-z", status: "pending" })
      const advanced = (await remoteHead(remote)) as string
      const observed = await gatedGit('*" fetch "*', true)
      const resolving = run.store(observed.binary).resolvePendingPublication()
      await observed.reached()
      // The ref is put back to the base (undetectably for that resolver) and the push lands.
      await setRemote(remote, base)
      await observed.open()
      await held.open()
      await publishing
      expect(await remoteHead(remote)).toBe(pending.candidateRevision)
      const settled = await resolving
      expect(settled).toMatchObject({
        attemptId: pending.attemptId,
        evidence: "acknowledgement",
        status: "committed",
      })
      await expect(
        run.store().resolvePendingPublication({ attemptId: pending.attemptId }),
      ).resolves.toEqual(settled)
      expect(advanced).not.toBe(pending.candidateRevision)
      expect(await writer.query(TASKS)).toEqual(WITH_X)
    })

    it("a first-push conflict records the post-rejection observation it already made", async () => {
      const { legacy, remote } = await seeded()
      const run = await harness(remote)
      const base = await remote.head()
      const reader = await GitDb.open({ store: run.store(run.control.binary) })
      await legacy.table(Task).insert({ claimed_by: "", id: "task-z", status: "pending" })
      const winner = await remoteHead(remote)
      const network = (await run.control.networkCalls()).length
      const conflict = await reader.execute(insertOf("task-x")).catch((error: unknown) => error)
      expect(conflict).toBeInstanceOf(GitDbRevisionConflictError)
      expect(conflict).toMatchObject({ observed: { revision: winner, status: "observed" } })
      // One push and the one existing post-rejection fetch: nothing more.
      const calls = (await run.control.networkCalls()).slice(network)
      expect(calls.map((call) => (call.includes(" push ") ? "push" : "fetch"))).toEqual([
        "push",
        "fetch",
      ])
      const [attemptId] = await settledAttempts(run.cache)
      expect(await settledAttempts(run.cache)).toHaveLength(1)
      const outcome = await run
        .store()
        .resolvePendingPublication({ attemptId: attemptId as string })
      expect(outcome).toMatchObject({
        evidence: "conflict",
        expectedRevision: base,
        observation: { revision: winner, status: "observed" },
        observedRevision: winner,
        status: "notCommitted",
      })
    })

    it("a definite refusal stays definite when it could not be observed, and says so", async () => {
      const { legacy, remote } = await seeded()
      const run = await harness(remote)
      const faults = await gitControl(await lab.scratch("git"), {
        noFetch: { pattern: '*" fetch "*', script: "exit 128" },
      })
      const reader = await GitDb.open({ store: run.store(faults.binary) })
      await legacy.table(Task).insert({ claimed_by: "", id: "task-z", status: "pending" })
      await faults.arm("noFetch")
      const conflict = await reader.execute(insertOf("task-x")).catch((error: unknown) => error)
      await faults.disarm("noFetch")
      expect(conflict).toBeInstanceOf(GitDbRevisionConflictError)
      expect(conflict).toMatchObject({ observed: { status: "unknown" } })
      const [conflicted] = await settledAttempts(run.cache)
      const recorded = await run.store().resolvePendingPublication({
        attemptId: conflicted as string,
      })
      expect(recorded).toMatchObject({
        evidence: "conflict",
        observation: { status: "unavailable" },
        status: "notCommitted",
      })
      expect(recorded).not.toHaveProperty("observedRevision")

      // A hook refusal is not observed at all: no fetch is added to learn the tip.
      await reader.refresh()
      const hook = join(remote.gitDir, "hooks", "pre-receive")
      await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 })
      const network = (await faults.networkCalls()).length
      await expect(reader.execute(insertOf("task-x"))).rejects.toBeInstanceOf(
        GitDbPublicationRejectedError,
      )
      await rm(hook)
      expect((await faults.networkCalls()).slice(network)).toHaveLength(1)
      const refused = (await settledAttempts(run.cache)).find((id) => id !== conflicted)
      const rejected = await run.store().resolvePendingPublication({ attemptId: refused as string })
      expect(rejected).toMatchObject({
        evidence: "rejected",
        observation: { status: "unobserved" },
        status: "notCommitted",
      })
      expect(rejected).not.toHaveProperty("observedRevision")
      expect(await run.store().readPendingPublication()).toBeNull()
    })
  })

  it("an unknown first push is reported with its pending attempt and never retried implicitly", async () => {
    const { remote } = await seeded()
    const run = await harness(remote)
    const db = await GitDb.open({ store: run.store(run.control.binary) })
    // A push that reports nothing.
    const noPush = await gitControl(await lab.scratch("git"), {
      noPush: { pattern: '*" push "*', script: "exit 128" },
    })
    const quiet = await GitDb.open({ store: run.store(noPush.binary) })
    await noPush.arm("noPush")
    const unknown = await quiet.execute(insertOf("task-x")).catch((error: unknown) => error)
    expect(unknown).toBeInstanceOf(GitDbPublicationUncertainError)
    const pending = await run.store().readPendingPublication()
    expect(pending?.candidateRevision).toBe(
      (unknown as GitDbPublicationUncertainError).candidateRevision,
    )
    // Another handle on the same authority is blocked too, before any push.
    const pushes = (await run.control.pushes()).length
    await expect(db.execute(insertOf("task-y"))).rejects.toBeInstanceOf(
      GitDbPublicationPendingError,
    )
    expect(await run.control.pushes()).toHaveLength(pushes)
    // A different prefix on the same cache is a different authority.
    const other = lab.native({
      cacheDir: run.cache,
      prefix: "other/v1",
      publication: "remoteAuthoritative",
      remote: remote.url,
    })
    expect(await other.readPendingPublication()).toBeNull()
  })
})
