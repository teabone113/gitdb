import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { z } from "zod"
import { ConfigError } from "../src/errors.js"
import {
  defineTable,
  GitDb,
  GitDbMultiRefConflictError,
  type GitDbParticipantRefresh,
  GitDbRevisionHistoryError,
  GitDbRevisionTargetError,
  LocalPlaintextStore,
  NativeGitPlaintextStore,
  participantConflictState,
  refreshConflictedHandles,
} from "../src/index.js"
import { runGit } from "../src/native-git/git-cli.js"
import {
  observeMultiRefConflict,
  observeRefsAfterRejection,
} from "../src/native-git/native-git-ref-observation.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { disconnect, gitControl } from "./support/git-control.js"
import {
  pushGroupAtomically,
  stageOnHandle,
  type TestParticipant,
} from "./support/multi-ref-test-transport.js"

/**
 * #29: multi-ref conflicts reuse the Phase 3 single-ref model
 * (`GitDbObservedRevision`, expected/observed per ref) and the Phase 3
 * existing-handle refresh (`GitDb.refresh`). The group refusals here come
 * from a TEST-ONLY hermetic transport (`git push --atomic` with one lease per
 * ref against a real bare remote); it is not the #31 publisher and nothing
 * here claims released multi-ref atomicity.
 */

const SHA_A = "a".repeat(40)
const SHA_B = "b".repeat(40)
/** The native store's default database prefix. */
const PREFIX = "gitdb/v1"

const Claim = defineTable({
  columns: { owner: "STRING", task: "STRING" },
  name: "claims",
  primaryKey: "task",
  row: z.object({ owner: z.string(), task: z.string() }),
})

describe("multi-ref conflict model", () => {
  it("classifies verified stale, not shown stale and unavailable refs, present or absent", () => {
    const cases = [
      { expected: SHA_A, observed: { revision: SHA_B, status: "observed" }, state: "stale" },
      { expected: SHA_A, observed: { revision: null, status: "observed" }, state: "stale" },
      { expected: null, observed: { revision: SHA_B, status: "observed" }, state: "stale" },
      {
        expected: SHA_A,
        observed: { revision: SHA_A, status: "observed" },
        state: "notShownStale",
      },
      { expected: null, observed: { revision: null, status: "observed" }, state: "notShownStale" },
      { expected: SHA_A, observed: { reason: "offline", status: "unknown" }, state: "unavailable" },
      { expected: null, observed: { reason: "offline", status: "unknown" }, state: "unavailable" },
    ] as const
    for (const { expected, observed, state } of cases) {
      expect(
        participantConflictState(expected, observed),
        JSON.stringify({ expected, observed }),
      ).toBe(state)
    }
    const conflict = new GitDbMultiRefConflictError("group refused", {
      participants: cases.map((entry, index) => ({
        expectedRevision: entry.expected,
        observed: entry.observed,
        prefix: ".gitdb",
        ref: `refs/gitdb-data/p/${index}`,
      })),
      repository: "repo-key",
    })
    expect(conflict).toBeInstanceOf(Error)
    expect(conflict.name).toBe("GitDbMultiRefConflictError")
    expect(conflict.participants.map((participant) => participant.state)).toEqual(
      cases.map((entry) => entry.state),
    )
    expect(conflict.stale).toHaveLength(3)
    expect(conflict.notShownStale).toHaveLength(2)
    expect(conflict.unavailable).toHaveLength(2)
    expect(conflict.message).toContain("not a consistent snapshot")
    expect(Object.isFrozen(conflict.participants)).toBe(true)
    expect(Object.isFrozen(conflict.participants[0]?.observed)).toBe(true)
    expect(
      conflict.participant({ prefix: ".gitdb", ref: "refs/gitdb-data/p/0", repository: "repo-key" })
        ?.state,
    ).toBe("stale")
    expect(
      conflict.participant({ prefix: ".gitdb", ref: "refs/gitdb-data/p/0", repository: "other" }),
    ).toBeUndefined()
  })

  it("refuses ambiguous participant sets", () => {
    const observed = { revision: SHA_B, status: "observed" } as const
    const make =
      (participants: ConstructorParameters<typeof GitDbMultiRefConflictError>[1]["participants"]) =>
      () =>
        new GitDbMultiRefConflictError("x", { participants, repository: "r" })
    expect(make([])).toThrow(ConfigError)
    const one = { expectedRevision: SHA_A, observed, prefix: ".gitdb", ref: "refs/x/a" }
    expect(make([one, one])).toThrow(/more than once/)
    expect(make([one, { ...one, expectedRevision: SHA_B, prefix: "other" }])).toThrow(
      /two different expected revisions/,
    )
    expect(
      make([one, { ...one, observed: { reason: "x", status: "unknown" }, prefix: "other" }]),
    ).toThrow(/two observations/)
    // Two databases sharing one ref share its lease and its observation.
    const shared = new GitDbMultiRefConflictError("x", {
      participants: [one, { ...one, prefix: "other" }],
      repository: "r",
    })
    expect(shared.participants).toHaveLength(2)
    expect(
      () => new GitDbMultiRefConflictError("x", { participants: [one], repository: "" }),
    ).toThrow(ConfigError)
  })
})

describe("multi-ref conflict observation and refresh on a real bare remote", {
  timeout: 300_000,
}, () => {
  const cleanup: (() => Promise<void>)[] = []
  const TASKS = "refs/gitdb-data/tasks/t1"
  const LEASES = "refs/gitdb-data/leases/t1"
  const INDEX = "refs/gitdb-data/index"
  const OTHER = "refs/gitdb-data/tasks/t2"

  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    for (const dispose of cleanup.splice(0).reverse()) await dispose()
  })

  async function scratch(label: string): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), `gitdb-multi-ref-${label}-`))
    cleanup.push(() => rm(root, { force: true, recursive: true }))
    return root
  }

  async function emptyRemote(): Promise<BareGitHubRemote> {
    const remote = await BareGitHubRemote.createEmpty()
    cleanup.push(() => remote.dispose())
    return remote
  }

  type Claimant = {
    arm(fault: string): Promise<void>
    calls(): Promise<readonly string[]>
    readonly cacheDir: string
    readonly gitBinary: string
    readonly handles: Readonly<Record<string, TestParticipant>>
    networkCalls(): Promise<readonly string[]>
  }

  /**
   * One claimant: a private cache shared by its stores of `refs`, opened
   * through the public path. `remote` overrides the configured remote spelling
   * (such as a remote name), and `configure` runs `git` commands on the new
   * bare cache before anything is opened.
   */
  async function claimant(
    remote: BareGitHubRemote,
    refs: readonly string[],
    options: {
      readonly initialize?: boolean
      readonly remote?: string
      readonly configure?: readonly (readonly string[])[]
      readonly faults?: Parameters<typeof gitControl>[1]
    } = {},
  ): Promise<Claimant> {
    const root = await scratch("claimant")
    const control = await gitControl(root, options.faults)
    const cacheDir = join(root, "cache.git")
    if (options.configure !== undefined) {
      await runGit(["init", "--bare", "--quiet", cacheDir])
      for (const args of options.configure) await runGit(["--git-dir", cacheDir, ...args])
    }
    const handles: Record<string, TestParticipant> = {}
    for (const ref of refs) {
      const store = new NativeGitPlaintextStore({
        cacheDir,
        gitBinary: control.binary,
        publication: "remoteAuthoritative",
        ref,
        remote: options.remote ?? remote.url,
      })
      const db = await GitDb.open({
        store,
        ...(options.initialize === true
          ? {
              initialize: "ifMissing",
              syncSchema: true,
              tables: [Claim],
            }
          : {}),
      })
      handles[ref] = { db, store }
    }
    return {
      arm: control.arm,
      cacheDir,
      calls: control.calls,
      gitBinary: control.binary,
      handles,
      networkCalls: control.networkCalls,
    }
  }

  async function seeded(refs: readonly string[]): Promise<BareGitHubRemote> {
    const remote = await emptyRemote()
    await claimant(remote, refs, { initialize: true })
    return remote
  }

  async function owners(participant: TestParticipant): Promise<readonly unknown[]> {
    return await participant.db.query("SELECT task, owner FROM claims ORDER BY task")
  }

  async function publishGroup(
    who: Claimant,
    remote: BareGitHubRemote,
    writes: Readonly<Record<string, string>>,
  ) {
    const participants = []
    for (const [ref, sql] of Object.entries(writes)) {
      participants.push(await stageOnHandle(who.handles[ref] as TestParticipant, sql))
    }
    const outcome = await pushGroupAtomically({
      cacheDir: who.cacheDir,
      gitBinary: who.gitBinary,
      participants,
      remote: remote.url,
    })
    return { outcome, participants }
  }

  function installed(refresh: GitDbParticipantRefresh | undefined) {
    if (refresh?.outcome !== "installed")
      throw new Error(`expected installed, got ${refresh?.outcome}`)
    return refresh
  }

  it("a losing claimant refreshes its handles, re-evaluates the whole claim and does not retry it", async () => {
    const remote = await seeded([TASKS, LEASES])
    const a = await claimant(remote, [TASKS, LEASES])
    const b = await claimant(remote, [TASKS, LEASES])
    let evaluations = 0
    // The caller's own claim logic: read both databases, decide, stage. Never run by GitDB.
    const evaluate = async (who: Claimant): Promise<boolean> => {
      evaluations += 1
      const claimed = await (who.handles[TASKS] as TestParticipant).db.query(
        "SELECT owner FROM claims WHERE task = 't1'",
      )
      const leased = await (who.handles[LEASES] as TestParticipant).db.query(
        "SELECT owner FROM claims WHERE task = 't1'",
      )
      return claimed.length === 0 && leased.length === 0
    }
    expect(await evaluate(a)).toBe(true)
    expect(await evaluate(b)).toBe(true)

    const won = await publishGroup(a, remote, {
      [LEASES]: "INSERT INTO claims (task, owner) VALUES ('t1', 'A')",
      [TASKS]: "INSERT INTO claims (task, owner) VALUES ('t1', 'A')",
    })
    expect(won.outcome.status).toBe("accepted")
    const afterWinner = await remote.allRefs()

    const lost = await publishGroup(b, remote, {
      [LEASES]: "INSERT INTO claims (task, owner) VALUES ('t1', 'B')",
      [TASKS]: "INSERT INTO claims (task, owner) VALUES ('t1', 'B')",
    })
    expect(lost.outcome.status).toBe("refused")
    // The loser published none of its candidates.
    expect(await remote.allRefs()).toEqual(afterWinner)

    const callsBefore = (await b.networkCalls()).length
    const { conflict, networkOperations } = await observeMultiRefConflict({
      cacheDir: b.cacheDir,
      gitBinary: b.gitBinary,
      message: "test group refused",
      participants: lost.participants,
      remote: remote.url,
    })
    // Both refs observed by one batched fetch, only after the refusal.
    expect(networkOperations).toBe(1)
    expect((await b.networkCalls()).slice(callsBefore)).toHaveLength(1)
    expect(conflict.repository).toBe(
      (await (b.handles[TASKS] as TestParticipant).store.resolveDatabaseIdentity()).repository,
    )
    expect(conflict.participants.map((participant) => participant.state)).toEqual([
      "stale",
      "stale",
    ])
    for (const participant of conflict.participants) {
      const ref = participant.identity.ref
      expect(participant.expectedRevision).toBe(b.handles[ref]?.db.getRevision()?.revision)
      expect(participant.observed).toEqual({
        revision: afterWinner[ref],
        status: "observed",
      })
    }

    const beforeRefresh = {
      leases: b.handles[LEASES]?.db,
      tasks: b.handles[TASKS]?.db,
    }
    const refreshed = await refreshConflictedHandles(conflict, [
      (b.handles[TASKS] as TestParticipant).db,
      (b.handles[LEASES] as TestParticipant).db,
    ])
    expect(refreshed.snapshot).toBe("independent")
    expect(refreshed.refreshes).toHaveLength(2)
    for (const refresh of refreshed.refreshes) {
      const done = installed(refresh)
      expect(done.result.revision).toBe(afterWinner[done.participant.identity.ref])
      expect(done.result.requestedRevision).toBe(afterWinner[done.participant.identity.ref])
      expect(done.result.newerThanRequested).toBe(false)
      expect(done.newerThanObserved).toBe(false)
      expect(done.result.previousRevision).toBe(done.participant.expectedRevision)
      // Phase 3 refresh semantics: incremental where safe, otherwise full with a reason.
      const materialization = done.result.materialization
      expect(["incremental", "full"]).toContain(materialization.kind)
      if (materialization.kind === "full") expect(materialization.fallbackReason).toBeTruthy()
    }
    // The same handle objects, refreshed in place: nothing was reopened.
    expect(b.handles[TASKS]?.db).toBe(beforeRefresh.tasks)
    expect(b.handles[LEASES]?.db).toBe(beforeRefresh.leases)
    // The caller re-reads and re-evaluates; the claim is taken, so no retry.
    expect(await evaluate(b)).toBe(false)
    expect(evaluations).toBe(3)
    expect(await owners(b.handles[TASKS] as TestParticipant)).toEqual([{ owner: "A", task: "t1" }])

    // Final state: the winner's claim alone, on both refs, through a fresh public open.
    expect(await remote.allRefs()).toEqual(afterWinner)
    const reopened = await claimant(remote, [TASKS, LEASES])
    for (const ref of [TASKS, LEASES]) {
      expect(await owners(reopened.handles[ref] as TestParticipant)).toEqual([
        { owner: "A", task: "t1" },
      ])
    }
  })

  it("a claimant whose shared ref went stale re-evaluates and explicitly retries the whole transaction", async () => {
    const remote = await seeded([INDEX, TASKS, OTHER])
    const a = await claimant(remote, [INDEX, TASKS])
    const b = await claimant(remote, [INDEX, OTHER])
    const won = await publishGroup(a, remote, {
      [INDEX]: "INSERT INTO claims (task, owner) VALUES ('t1', 'A')",
      [TASKS]: "INSERT INTO claims (task, owner) VALUES ('t1', 'A')",
    })
    expect(won.outcome.status).toBe("accepted")
    const lost = await publishGroup(b, remote, {
      [INDEX]: "INSERT INTO claims (task, owner) VALUES ('t2', 'B')",
      [OTHER]: "INSERT INTO claims (task, owner) VALUES ('t2', 'B')",
    })
    expect(lost.outcome.status).toBe("refused")
    const { conflict } = await observeMultiRefConflict({
      cacheDir: b.cacheDir,
      gitBinary: b.gitBinary,
      message: "test group refused",
      participants: lost.participants,
      remote: remote.url,
    })
    expect(conflict.stale.map((participant) => participant.identity.ref)).toEqual([INDEX])
    expect(conflict.notShownStale.map((participant) => participant.identity.ref)).toEqual([OTHER])

    const otherBefore = b.handles[OTHER]?.db.getRevision()?.revision
    const callsBefore = (await b.networkCalls()).length
    const refreshed = await refreshConflictedHandles(conflict, [
      (b.handles[INDEX] as TestParticipant).db,
      (b.handles[OTHER] as TestParticipant).db,
    ])
    expect(refreshed.refreshes.map((refresh) => refresh.outcome)).toEqual(["installed", "skipped"])
    expect(refreshed.refreshes[1]).toMatchObject({ reason: "notShownStale" })
    // Only the stale ref's handle ran a network operation (its own validating fetch).
    expect((await b.networkCalls()).slice(callsBefore)).toHaveLength(1)
    expect(b.handles[OTHER]?.db.getRevision()?.revision).toBe(otherBefore)

    // Re-evaluate: t2 is still free in the refreshed index, so retry explicitly,
    // re-staging every write on the refreshed revisions (nothing is replayed by GitDB).
    expect(
      await (b.handles[INDEX] as TestParticipant).db.query(
        "SELECT owner FROM claims WHERE task = 't2'",
      ),
    ).toEqual([])
    const retried = await publishGroup(b, remote, {
      [INDEX]: "INSERT INTO claims (task, owner) VALUES ('t2', 'B')",
      [OTHER]: "INSERT INTO claims (task, owner) VALUES ('t2', 'B')",
    })
    expect(retried.outcome.status).toBe("accepted")
    expect(retried.participants.map((participant) => participant.expectedRevision)).toEqual([
      conflict.stale[0]?.observed.status === "observed" ? conflict.stale[0].observed.revision : "",
      otherBefore,
    ])

    const reopened = await claimant(remote, [INDEX, TASKS, OTHER])
    expect(await owners(reopened.handles[INDEX] as TestParticipant)).toEqual([
      { owner: "A", task: "t1" },
      { owner: "B", task: "t2" },
    ])
    expect(await owners(reopened.handles[TASKS] as TestParticipant)).toEqual([
      { owner: "A", task: "t1" },
    ])
    expect(await owners(reopened.handles[OTHER] as TestParticipant)).toEqual([
      { owner: "B", task: "t2" },
    ])
  })

  it("reports a newer installed revision and a failed refresh per ref, keeping the failed handle's state", async () => {
    const remote = await seeded([TASKS, LEASES])
    const a = await claimant(remote, [TASKS, LEASES])
    const b = await claimant(remote, [TASKS, LEASES])
    await publishGroup(a, remote, {
      [LEASES]: "INSERT INTO claims (task, owner) VALUES ('t1', 'A')",
      [TASKS]: "INSERT INTO claims (task, owner) VALUES ('t1', 'A')",
    })
    const lost = await publishGroup(b, remote, {
      [LEASES]: "INSERT INTO claims (task, owner) VALUES ('t1', 'B')",
      [TASKS]: "INSERT INTO claims (task, owner) VALUES ('t1', 'B')",
    })
    expect(lost.outcome.status).toBe("refused")
    const { conflict } = await observeMultiRefConflict({
      cacheDir: b.cacheDir,
      gitBinary: b.gitBinary,
      message: "test group refused",
      participants: lost.participants,
      remote: remote.url,
    })
    // After the observation: TASKS moves on through an ordinary single-ref write
    // (the test transport does not promote the winner's handle, so it refreshes
    // first), and LEASES is deleted, so its observed target can no longer be verified.
    await (a.handles[TASKS] as TestParticipant).db.refresh()
    await (a.handles[TASKS] as TestParticipant).db.execute(
      "INSERT INTO claims (task, owner) VALUES ('t9', 'A')",
    )
    const newer = await remote.refAt(TASKS)
    await runGit(["--git-dir", remote.gitDir, "update-ref", "-d", LEASES])
    const leasesBefore = b.handles[LEASES]?.db.getRevision()
    const leaseRows = await owners(b.handles[LEASES] as TestParticipant)

    const refreshed = await refreshConflictedHandles(conflict, [
      (b.handles[LEASES] as TestParticipant).db,
      (b.handles[TASKS] as TestParticipant).db,
    ])
    // One result per participant, in conflict order, whatever order handles came in.
    expect(refreshed.refreshes.map((refresh) => refresh.participant.identity.ref)).toEqual([
      LEASES,
      TASKS,
    ])
    const failed = refreshed.refreshes[0]
    expect(failed?.outcome).toBe("failed")
    if (failed?.outcome === "failed") {
      expect(failed.error).toBeInstanceOf(GitDbRevisionHistoryError)
      expect(failed.revision).toBe(leasesBefore?.revision)
    }
    expect(b.handles[LEASES]?.db.getRevision()).toEqual(leasesBefore)
    expect(await owners(b.handles[LEASES] as TestParticipant)).toEqual(leaseRows)
    const tasks = installed(refreshed.refreshes[1])
    expect(tasks.result.revision).toBe(newer)
    expect(tasks.result.newerThanRequested).toBe(true)
    expect(tasks.newerThanObserved).toBe(true)
  })

  it("observes present, absent and unavailable refs distinctly, with one fetch per missing ref at most", async () => {
    const remote = await seeded([TASKS])
    const b = await claimant(remote, [TASKS])
    const tip = await remote.refAt(TASKS)
    const present = await observeRefsAfterRejection({
      cacheDir: b.cacheDir,
      refs: [TASKS, TASKS],
      remote: remote.url,
    })
    expect(present.networkOperations).toBe(1)
    expect([...present.observations]).toEqual([[TASKS, { revision: tip, status: "observed" }]])

    const mixed = await observeRefsAfterRejection({
      cacheDir: b.cacheDir,
      refs: [LEASES, TASKS, OTHER],
      remote: remote.url,
    })
    expect(mixed.networkOperations).toBeLessThanOrEqual(3)
    expect(mixed.observations.get(TASKS)).toEqual({ revision: tip, status: "observed" })
    expect(mixed.observations.get(LEASES)).toEqual({ revision: null, status: "observed" })
    expect(mixed.observations.get(OTHER)).toEqual({ revision: null, status: "observed" })

    const conflict = (
      await observeMultiRefConflict({
        cacheDir: b.cacheDir,
        message: "x",
        participants: [
          { expectedRevision: tip, prefix: PREFIX, ref: TASKS },
          { expectedRevision: null, prefix: PREFIX, ref: LEASES },
          { expectedRevision: tip, prefix: PREFIX, ref: OTHER },
        ],
        remote: remote.url,
      })
    ).conflict
    expect(conflict.participants.map((participant) => participant.state)).toEqual([
      "notShownStale",
      "notShownStale",
      "stale",
    ])

    // No private observation pin is left in the cache.
    const pins = await runGit([
      "--git-dir",
      b.cacheDir,
      "for-each-ref",
      "--format=%(refname)",
      "refs/gitdb/observations/",
    ])
    expect(pins.stdout.toString("utf8")).toBe("")

    const reconnect = await disconnect(remote)
    try {
      const offline = await observeMultiRefConflict({
        cacheDir: b.cacheDir,
        message: "x",
        participants: [
          { expectedRevision: tip, prefix: PREFIX, ref: TASKS },
          { expectedRevision: null, prefix: PREFIX, ref: LEASES },
        ],
        remote: remote.url,
      })
      expect(offline.conflict.unavailable).toHaveLength(2)
      expect(offline.conflict.stale).toHaveLength(0)
      // Unavailable refs are refreshed without a target; offline, that fails and keeps the state.
      const before = b.handles[TASKS]?.db.getRevision()
      const refreshed = await refreshConflictedHandles(offline.conflict, [
        (b.handles[TASKS] as TestParticipant).db,
      ])
      expect(refreshed.refreshes.map((refresh) => refresh.outcome)).toEqual(["failed", "skipped"])
      expect(refreshed.refreshes[1]).toMatchObject({ reason: "noHandle" })
      expect(b.handles[TASKS]?.db.getRevision()).toEqual(before)
    } finally {
      await reconnect()
    }
  })

  it("refuses foreign, duplicate and identity-less handles before refreshing anything", async () => {
    const remote = await seeded([TASKS, LEASES])
    const elsewhere = await seeded([TASKS])
    const b = await claimant(remote, [TASKS, LEASES])
    const foreign = await claimant(elsewhere, [TASKS])
    const conflict = new GitDbMultiRefConflictError("x", {
      participants: [TASKS, LEASES].map((ref) => ({
        expectedRevision: SHA_A,
        observed: { revision: SHA_B, status: "observed" as const },
        prefix: PREFIX,
        ref,
      })),
      repository: (await (b.handles[TASKS] as TestParticipant).store.resolveDatabaseIdentity())
        .repository,
    })
    const callsBefore = (await b.networkCalls()).length
    const tasks = (b.handles[TASKS] as TestParticipant).db
    await expect(
      refreshConflictedHandles(conflict, [tasks, (foreign.handles[TASKS] as TestParticipant).db]),
    ).rejects.toThrow(/not a participant/)
    await expect(refreshConflictedHandles(conflict, [tasks, tasks])).rejects.toThrow(/two handles/)
    const legacy = await GitDb.open({
      store: new LocalPlaintextStore({ root: await scratch("legacy") }),
    })
    await expect(refreshConflictedHandles(conflict, [tasks, legacy])).rejects.toThrow(ConfigError)
    await expect(
      refreshConflictedHandles(conflict, [tasks], { notShownStale: "sometimes" as "skip" }),
    ).rejects.toThrow(ConfigError)
    expect((await b.networkCalls()).slice(callsBefore)).toEqual([])
  })

  it("an uncontended group acceptance runs exactly one push and no observation", async () => {
    const remote = await seeded([TASKS, LEASES])
    const a = await claimant(remote, [TASKS, LEASES])
    const before = (await a.networkCalls()).length
    const allBefore = (await a.calls()).length
    const { outcome } = await publishGroup(a, remote, {
      [LEASES]: "INSERT INTO claims (task, owner) VALUES ('t1', 'A')",
      [TASKS]: "INSERT INTO claims (task, owner) VALUES ('t1', 'A')",
    })
    expect(outcome.status).toBe("accepted")
    const calls = (await a.networkCalls()).slice(before)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatch(/ push --atomic /)
    // Staging and the accepted push run no repository identity resolution either.
    expect(
      (await a.calls()).slice(allBefore).filter((line) => / get-url |insteadof/.test(line)),
    ).toEqual([])
  })

  /** A conflict observed through `who`'s cache after its TASKS handle fell behind. */
  async function staleConflict(who: Claimant, remote: string) {
    const expected = (who.handles[TASKS] as TestParticipant).db.getRevision()?.revision ?? null
    return (
      await observeMultiRefConflict({
        cacheDir: who.cacheDir,
        gitBinary: who.gitBinary,
        message: "test group refused",
        participants: [{ expectedRevision: expected, prefix: PREFIX, ref: TASKS }],
        remote,
      })
    ).conflict
  }

  /** Advances TASKS on `remote` through a fresh claimant's ordinary write. */
  async function advance(remote: BareGitHubRemote, owner: string): Promise<string> {
    const writer = await claimant(remote, [TASKS])
    await (writer.handles[TASKS] as TestParticipant).db.execute(
      `INSERT INTO claims (task, owner) VALUES ('${owner}', '${owner}')`,
    )
    return (await remote.refAt(TASKS)) as string
  }

  async function expectNothingRefreshed(
    conflict: GitDbMultiRefConflictError,
    handles: readonly Claimant[],
    pattern: RegExp,
  ) {
    const before = handles.map((who) => (who.handles[TASKS] as TestParticipant).db.getRevision())
    const calls = await Promise.all(handles.map(async (who) => (await who.networkCalls()).length))
    await expect(
      refreshConflictedHandles(
        conflict,
        handles.map((who) => (who.handles[TASKS] as TestParticipant).db),
      ),
    ).rejects.toThrow(pattern)
    for (const [index, who] of handles.entries()) {
      expect((who.handles[TASKS] as TestParticipant).db.getRevision()).toEqual(before[index])
      expect((await who.networkCalls()).slice(calls[index])).toEqual([])
    }
  }

  it("binds identities to the repository each cache really uses, not to a shared remote alias", async () => {
    const repoA = await seeded([TASKS])
    const repoB = await seeded([TASKS])
    const a = await claimant(repoA, [TASKS], {
      configure: [["remote", "add", "origin", repoA.url]],
      remote: "origin",
    })
    const b = await claimant(repoB, [TASKS], {
      configure: [["remote", "add", "origin", repoB.url]],
      remote: "origin",
    })
    // The same configured URL, rewritten per cache to different repositories.
    const shared = "https://gitdb.invalid/shared/tasks.git"
    const c = await claimant(repoA, [TASKS], {
      configure: [["config", `url.${repoA.url}.insteadOf`, shared]],
      remote: shared,
    })
    const d = await claimant(repoB, [TASKS], {
      configure: [["config", `url.${repoB.url}.insteadOf`, shared]],
      remote: shared,
    })
    // Explicit URLs keep their identity, and every spelling of one repository matches it.
    const explicitA = await claimant(repoA, [TASKS])
    const identity = async (who: Claimant) => {
      const resolved = await (who.handles[TASKS] as TestParticipant).db.resolveDatabaseIdentity()
      if (resolved === undefined) throw new Error("the native store states its identity")
      return resolved
    }
    const idA = await identity(explicitA)
    expect(idA).toEqual({ prefix: PREFIX, ref: TASKS, repository: expect.any(String) })
    expect(await identity(a)).toEqual(idA)
    expect(await identity(c)).toEqual(idA)
    const idB = await identity(b)
    expect(idB.repository).not.toBe(idA.repository)
    expect(await identity(d)).toEqual(idB)

    await advance(repoA, "A1")
    for (const [owner, alias, remote] of [
      [a, b, "origin"],
      [c, d, shared],
    ] as const) {
      const conflict = await staleConflict(owner, remote)
      expect(conflict.repository).toBe(idA.repository)
      expect(conflict.stale).toHaveLength(1)
      // The other repository's handle is never a participant, alone or together with A's.
      await expectNothingRefreshed(conflict, [alias], /not a participant/)
      await expectNothingRefreshed(conflict, [owner, alias], /not a participant/)
      // A's own handle and the explicit-URL handle of the same repository still match.
      const refreshed = await refreshConflictedHandles(conflict, [
        (owner.handles[TASKS] as TestParticipant).db,
      ])
      expect(installed(refreshed.refreshes[0]).newerThanObserved).toBe(false)
    }
    const conflict = await staleConflict(explicitA, repoA.url)
    expect(conflict.repository).toBe(idA.repository)
    expect(
      installed(
        (await refreshConflictedHandles(conflict, [explicitA.handles[TASKS]?.db as GitDb]))
          .refreshes[0],
      ).newerThanObserved,
    ).toBe(false)
  })

  it("keys an explicit URL by the insteadOf rule Git applies even when GIT_CONFIG redirects git config", async () => {
    const repoA = await seeded([TASKS])
    const shared = "https://gitdb.invalid/shared/tasks.git"
    const c = await claimant(repoA, [TASKS], {
      configure: [["config", `url.${repoA.url}.insteadOf`, shared]],
      remote: shared,
    })
    const explicitA = await claimant(repoA, [TASKS])
    const identity = async (who: Claimant) =>
      await (who.handles[TASKS] as TestParticipant).db.resolveDatabaseIdentity()
    const idA = await identity(explicitA)
    await advance(repoA, "A1")
    const saved = process.env["GIT_CONFIG"]
    // `GIT_CONFIG` is honored by `git config` only; fetch and push still
    // rewrite `shared` to repository A, so the identity must stay A's.
    process.env["GIT_CONFIG"] = "/dev/null"
    try {
      expect(await identity(c)).toEqual(idA)
      expect((await staleConflict(c, shared)).repository).toBe(idA?.repository)
    } finally {
      if (saved === undefined) delete process.env["GIT_CONFIG"]
      else process.env["GIT_CONFIG"] = saved
    }
  })

  it("refuses remotes whose repository is ambiguous or changes, without refreshing any handle", async () => {
    const repoA = await seeded([TASKS])
    const repoB = await seeded([TASKS])
    const a = await claimant(repoA, [TASKS], {
      configure: [["remote", "add", "origin", repoA.url]],
      remote: "origin",
    })
    await advance(repoA, "A1")
    const conflict = await staleConflict(a, "origin")
    const unverifiable = /cannot be verified/

    // A fetch/push split through a named remote's pushurl.
    const split = await claimant(repoA, [TASKS], {
      configure: [
        ["remote", "add", "origin", repoA.url],
        ["config", "remote.origin.pushurl", repoB.url],
      ],
      remote: "origin",
    })
    // A fetch/push split through pushInsteadOf on an explicit URL.
    const pushRewrite = await claimant(repoA, [TASKS], {
      configure: [["config", `url.${repoB.url}.pushInsteadOf`, repoA.url]],
    })
    // Several URLs on one remote name.
    const several = await claimant(repoA, [TASKS], {
      configure: [
        ["remote", "add", "origin", repoA.url],
        ["config", "--add", "remote.origin.url", repoB.url],
      ],
      remote: "origin",
    })
    for (const who of [split, pushRewrite, several]) {
      await expect(
        (who.handles[TASKS] as TestParticipant).db.resolveDatabaseIdentity(),
      ).rejects.toThrow(ConfigError)
      const calls = (await who.networkCalls()).length
      await expect(
        observeMultiRefConflict({
          cacheDir: who.cacheDir,
          gitBinary: who.gitBinary,
          message: "refused",
          participants: [{ expectedRevision: SHA_A, prefix: PREFIX, ref: TASKS }],
          remote: who === pushRewrite ? repoA.url : "origin",
        }),
      ).rejects.toThrow(unverifiable)
      // Refused before anything was fetched.
      expect((await who.networkCalls()).slice(calls)).toEqual([])
      await expectNothingRefreshed(conflict, [a, who], unverifiable)
    }

    // The publisher's verified repository no longer matches: nothing is observed.
    const calls = (await a.networkCalls()).length
    await expect(
      observeMultiRefConflict({
        cacheDir: a.cacheDir,
        gitBinary: a.gitBinary,
        message: "refused",
        participants: [{ expectedRevision: SHA_A, prefix: PREFIX, ref: TASKS }],
        remote: "origin",
        repository: "0".repeat(32),
      }),
    ).rejects.toThrow(/no longer resolves/)
    expect((await a.networkCalls()).slice(calls)).toEqual([])

    // Mutable configuration is checked again at refresh: once origin points to
    // B, A's handle is no longer a participant of the conflict observed in A.
    await runGit(["--git-dir", a.cacheDir, "remote", "set-url", "origin", repoB.url])
    await expectNothingRefreshed(conflict, [a], /not a participant/)
    await runGit(["--git-dir", a.cacheDir, "remote", "set-url", "origin", repoA.url])
    expect(
      installed(
        (await refreshConflictedHandles(conflict, [a.handles[TASKS]?.db as GitDb])).refreshes[0],
      ).newerThanObserved,
    ).toBe(false)
  })

  it("does not attribute an observation to a repository whose resolution changed while observing", async () => {
    const repoA = await seeded([TASKS])
    const repoB = await seeded([TASKS])
    const a = await claimant(repoA, [TASKS], {
      configure: [["remote", "add", "origin", repoA.url]],
      faults: {
        swap: {
          after: true,
          pattern: "*' fetch '*refs/gitdb/observations/*",
          script: `git --git-dir "$GITDB_SWAP_CACHE" remote set-url origin '${repoB.url}'`,
        },
      },
      remote: "origin",
    })
    process.env["GITDB_SWAP_CACHE"] = a.cacheDir
    try {
      await a.arm("swap")
      const conflict = await staleConflict(a, "origin")
      expect(conflict.unavailable).toHaveLength(1)
      expect(conflict.participants[0]?.observed).toMatchObject({
        reason: expect.stringMatching(/changed while observing/),
        status: "unknown",
      })
    } finally {
      delete process.env["GITDB_SWAP_CACHE"]
    }
  })

  it("leaves the handle and its confirmed cache unchanged if the refresh fetch is redirected", async () => {
    const repoA = await seeded([TASKS])
    const repoB = await emptyRemote()
    const a = await claimant(repoA, [TASKS], {
      configure: [["remote", "add", "origin", repoA.url]],
      faults: {
        redirect: {
          pattern: "*' fetch '*",
          script: `git --git-dir "$GITDB_REFRESH_CACHE" remote set-url origin '${repoB.url}'`,
        },
      },
      remote: "origin",
    })
    const participant = a.handles[TASKS] as TestParticipant
    const before = participant.db.getRevision()
    const identity = await participant.db.resolveDatabaseIdentity()
    if (before?.revision == null || identity === undefined)
      throw new Error("expected a pinned database")
    // The other repository extends the same history. An ancestry check alone
    // would accept its revision when the conflict supplied no target.
    await runGit(["--git-dir", a.cacheDir, "push", repoB.url, `${before.revision}:${TASKS}`])
    await advance(repoB, "other-repository")
    const conflict = new GitDbMultiRefConflictError("test group refused", {
      participants: [
        {
          expectedRevision: before.revision,
          observed: { reason: "the observation was unavailable", status: "unknown" },
          prefix: PREFIX,
          ref: TASKS,
        },
      ],
      repository: identity.repository,
    })
    process.env["GITDB_REFRESH_CACHE"] = a.cacheDir
    try {
      const calls = (await a.networkCalls()).length
      await a.arm("redirect")
      const { refreshes } = await refreshConflictedHandles(conflict, [participant.db])
      expect((await a.networkCalls()).slice(calls)).toHaveLength(1)
      expect(refreshes[0]).toMatchObject({
        error: expect.any(ConfigError),
        outcome: "failed",
        revision: before.revision,
      })
      expect(participant.db.getRevision()).toEqual(before)
      expect(await owners(participant)).toEqual([])
      const cached = await GitDb.open({ freshness: "cached", store: participant.store })
      expect(cached.getRevision()?.revision).toBe(before.revision)
    } finally {
      delete process.env["GITDB_REFRESH_CACHE"]
    }
  })

  it("refreshes a handle behind the observation only to the observed revision or a newer one containing it", async () => {
    const remote = await seeded([TASKS])
    const base = (await remote.refAt(TASKS)) as string
    // Two old handles still serving the base revision.
    const rewound = await claimant(remote, [TASKS])
    const advanced = await claimant(remote, [TASKS])
    const observedRevision = await advance(remote, "A1")
    // The group's lease was on the observed revision (staged through a newer
    // handle), so the participant is observed exactly at it: not shown stale.
    const conflict = (
      await observeMultiRefConflict({
        cacheDir: rewound.cacheDir,
        gitBinary: rewound.gitBinary,
        message: "test group refused",
        participants: [{ expectedRevision: observedRevision, prefix: PREFIX, ref: TASKS }],
        remote: remote.url,
      })
    ).conflict
    expect(conflict.notShownStale).toHaveLength(1)
    const old = (who: Claimant) => (who.handles[TASKS] as TestParticipant).db
    // Default: skipped, with no network operation.
    expect((await refreshConflictedHandles(conflict, [old(rewound)])).refreshes[0]).toMatchObject({
      outcome: "skipped",
      reason: "notShownStale",
    })
    const rows = await owners(rewound.handles[TASKS] as TestParticipant)
    const refresh = async (who: Claimant) =>
      (await refreshConflictedHandles(conflict, [old(who)], { notShownStale: "refresh" }))
        .refreshes[0]

    // The remote reverts to the handle's older base: never accepted as the observation.
    await runGit(["--git-dir", remote.gitDir, "update-ref", TASKS, base])
    const reverted = await refresh(rewound)
    expect(reverted?.outcome).toBe("failed")
    if (reverted?.outcome === "failed") {
      expect(reverted.error).toBeInstanceOf(GitDbRevisionTargetError)
      expect(reverted.revision).toBe(base)
    }
    expect(old(rewound).getRevision()?.revision).toBe(base)
    expect(await owners(rewound.handles[TASKS] as TestParticipant)).toEqual(rows)

    // A sibling extends the older base without the observed revision: refused too.
    const sibling = await advance(remote, "S1")
    expect(sibling).not.toBe(observedRevision)
    const moved = await refresh(rewound)
    expect(moved?.outcome).toBe("failed")
    if (moved?.outcome === "failed") expect(moved.error).toBeInstanceOf(GitDbRevisionTargetError)
    expect(old(rewound).getRevision()?.revision).toBe(base)
    expect(await owners(rewound.handles[TASKS] as TestParticipant)).toEqual(rows)

    // Back at exactly the observed revision: installed, and not newer.
    await runGit(["--git-dir", remote.gitDir, "update-ref", TASKS, observedRevision])
    const exact = installed(await refresh(rewound))
    expect(exact.result.revision).toBe(observedRevision)
    expect(exact.result.requestedRevision).toBe(observedRevision)
    expect(exact.newerThanObserved).toBe(false)

    // The ref advances past the observation: a verified newer revision containing it.
    const newer = await advance(remote, "A2")
    const ahead = installed(await refresh(advanced))
    expect(ahead.result.previousRevision).toBe(base)
    expect(ahead.result.revision).toBe(newer)
    expect(ahead.result.requestedRevision).toBe(observedRevision)
    expect(ahead.newerThanObserved).toBe(true)
  })
})
