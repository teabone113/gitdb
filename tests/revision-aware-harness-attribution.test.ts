import { describe, expect, it } from "vitest"

/**
 * Outcome attribution of the coordination workload (#13 review). A worker may
 * count a write as its own claim or completion only when it was confirmed to
 * it, or when its OWN uncertain attempt (exact attempt ID and candidate) was
 * resolved committed. A refusal because some attempt is pending published
 * nothing; that attempt (usually another process's on a shared cache) is
 * never attributed to the refused worker, whatever its outcome. Resolution
 * never retries a push.
 */

type Resolution = Record<string, unknown> & { readonly status: string }
type FakeStore = {
  readonly calls: Record<string, unknown>[]
  readPendingPublication(): Promise<Record<string, unknown> | null>
  resolvePendingPublication(input: Record<string, unknown>): Promise<Resolution>
}
type Attribution = Record<string, unknown> & {
  readonly attemptId: string | null
  readonly resolution: unknown
}
type Recovery = {
  readonly attributeOwnUncertain: (input: {
    readonly store: FakeStore
    readonly error: unknown
    readonly attemptIdOf: (candidate: string) => Promise<string | null>
    readonly attempts?: number
    readonly pause?: () => Promise<void>
  }) => Promise<Attribution>
  readonly handlePending: (input: {
    readonly store: FakeStore
    readonly error: unknown
    readonly own: Map<string, { candidate: string; kind: string; task: string }>
    readonly attempts?: number
    readonly pause?: () => Promise<void>
  }) => Promise<Attribution & { readonly own: boolean }>
}
type Stats = {
  readonly auditTasks: (input: Record<string, unknown>) => Record<string, unknown>
  readonly summarizeScenario: (input: Record<string, unknown>) => Record<string, unknown>
}

const SCRIPTS = new URL("../scripts/revision-aware/", import.meta.url)
const recovery = (await import(new URL("ra-recovery.mjs", SCRIPTS).href)) as Recovery
const ra = (await import(new URL("ra-stats.mjs", SCRIPTS).href)) as Stats

const OURS = { attemptId: "a".repeat(32), candidate: "1".repeat(40) }
const THEIRS = { attemptId: "b".repeat(32), candidate: "2".repeat(40) }
const pause = async () => undefined

function outcome(status: "committed" | "notCommitted", attempt: typeof OURS): Resolution {
  return {
    attemptId: attempt.attemptId,
    candidateRevision: attempt.candidate,
    evidence: status === "committed" ? "remoteTip" : "excluded",
    status,
  }
}

/** A fake store: `pending` is what is pending now; `results` answers resolutions by attempt ID. */
function store(
  pending: typeof OURS | null,
  results: Record<string, Resolution | Resolution[]>,
): FakeStore {
  const calls: Record<string, unknown>[] = []
  return {
    calls,
    readPendingPublication: async () =>
      pending === null
        ? null
        : { attemptId: pending.attemptId, candidateRevision: pending.candidate },
    resolvePendingPublication: async (input) => {
      calls.push(input)
      const id = String(input["attemptId"])
      const answer = results[id] ?? { attemptId: id, status: "notFound" }
      return Array.isArray(answer)
        ? (answer.shift() ?? { attemptId: id, status: "notFound" })
        : answer
    },
  }
}

const uncertain = (candidate: string) => ({
  candidateRevision: candidate,
  name: "GitDbPublicationUncertainError",
})
const pendingError = (attemptId: string) => ({ attemptId, name: "GitDbPublicationPendingError" })
const noTrailer = async () => null

describe("coordination workload: outcome attribution", () => {
  it("resolves its own uncertain write by its exact attempt ID, without retrying a push", async () => {
    const fake = store(OURS, { [OURS.attemptId]: outcome("committed", OURS) })
    const result = await recovery.attributeOwnUncertain({
      attemptIdOf: noTrailer,
      error: uncertain(OURS.candidate),
      store: fake,
    })
    expect(result).toMatchObject({ attemptId: OURS.attemptId, resolution: "committed" })
    expect(fake.calls).toEqual([{ attemptId: OURS.attemptId }])
  })

  it("never takes another process's pending attempt as its own uncertain write", async () => {
    // Another process settled ours and has its own attempt pending now; its
    // outcome is committed. Ours is found by its candidate's trailer instead.
    const fake = store(THEIRS, {
      [OURS.attemptId]: outcome("notCommitted", OURS),
      [THEIRS.attemptId]: outcome("committed", THEIRS),
    })
    const result = await recovery.attributeOwnUncertain({
      attemptIdOf: async (candidate) => (candidate === OURS.candidate ? OURS.attemptId : null),
      error: uncertain(OURS.candidate),
      store: fake,
    })
    expect(result).toMatchObject({ attemptId: OURS.attemptId, resolution: "notCommitted" })
    expect(fake.calls).toEqual([{ attemptId: OURS.attemptId }])
  })

  it("leaves an attempt it cannot identify, or whose outcome names another candidate, unresolved", async () => {
    const unknown = await recovery.attributeOwnUncertain({
      attemptIdOf: noTrailer,
      error: uncertain(OURS.candidate),
      store: store(THEIRS, { [THEIRS.attemptId]: outcome("committed", THEIRS) }),
    })
    expect(unknown).toMatchObject({ attemptId: null, resolution: "unresolved" })

    const mismatched = await recovery.attributeOwnUncertain({
      attemptIdOf: noTrailer,
      error: uncertain(OURS.candidate),
      store: store(OURS, {
        [OURS.attemptId]: { ...outcome("committed", OURS), candidateRevision: THEIRS.candidate },
      }),
    })
    expect(mismatched).toMatchObject({ resolution: "unresolved" })
  })

  it("bounds repeated non-terminal resolutions and reports them unresolved", async () => {
    const stillPending = { attempt: { attemptId: OURS.attemptId }, status: "unknown" }
    const fake = store(OURS, { [OURS.attemptId]: Array.from({ length: 10 }, () => stillPending) })
    const result = await recovery.attributeOwnUncertain({
      attemptIdOf: noTrailer,
      attempts: 3,
      error: uncertain(OURS.candidate),
      pause,
      store: fake,
    })
    expect(result).toMatchObject({ resolution: "unresolved" })
    expect(fake.calls).toHaveLength(3)
    expect(fake.calls.every((call) => call["retry"] === undefined)).toBe(true)

    const recovered = store(OURS, {
      [OURS.attemptId]: [stillPending, outcome("committed", OURS)],
    })
    await expect(
      recovery.attributeOwnUncertain({
        attemptIdOf: noTrailer,
        attempts: 3,
        error: uncertain(OURS.candidate),
        pause,
        store: recovered,
      }),
    ).resolves.toMatchObject({ resolution: "committed" })
  })

  it("helps resolve another process's pending attempt but never attributes it", async () => {
    const fake = store(THEIRS, { [THEIRS.attemptId]: outcome("committed", THEIRS) })
    const result = await recovery.handlePending({
      error: pendingError(THEIRS.attemptId),
      own: new Map(),
      store: fake,
    })
    expect(result).toMatchObject({
      attemptId: THEIRS.attemptId,
      own: false,
      resolution: { status: "committed" },
    })
    expect(result).not.toHaveProperty("kind")
    expect(fake.calls).toEqual([{ attemptId: THEIRS.attemptId }])
  })

  it("attributes a pending attempt only when it is one of its own earlier unresolved writes", async () => {
    const fake = store(OURS, { [OURS.attemptId]: outcome("committed", OURS) })
    const own = new Map([
      [OURS.attemptId, { candidate: OURS.candidate, kind: "claim", task: "t0" }],
    ])
    const result = await recovery.handlePending({
      error: pendingError(OURS.attemptId),
      own,
      store: fake,
    })
    expect(result).toMatchObject({ kind: "claim", own: true, resolution: "committed", task: "t0" })
  })

  it("audits resolved, unresolved and refused outcomes separately from confirmed throughput", () => {
    const task = (id: string, worker: string) => ({
      claimed_by: worker,
      completed_by: worker,
      id,
      ord: 0,
      status: "done",
    })
    const committed = {
      claims: [{ task_id: "t0", worker: "w1" }],
      completions: [{ task_id: "t0", worker: "w1" }],
      limit: 1,
      tasks: [task("t0", "w1")],
    }
    // The claim was the worker's own uncertain write, resolved committed.
    const resolved = ra.auditTasks({
      ...committed,
      reported: [
        { kind: "claim", resolution: "committed", task: "t0", worker: "w1" },
        { kind: "completion", task: "t0", worker: "w1" },
      ],
    })
    expect(resolved).toMatchObject({
      healthy: true,
      verifiedConfirmed: 1,
      verifiedConfirmedCompletions: 1,
      verifiedResolvedCommitted: 1,
    })
    // Resolved not committed, yet committed: a problem.
    expect(
      ra.auditTasks({
        ...committed,
        reported: [
          { kind: "claim", resolution: "notCommitted", task: "t0", worker: "w1" },
          { kind: "completion", task: "t0", worker: "w1" },
        ],
      }),
    ).toMatchObject({
      healthy: false,
      problems: ["resolved not committed claim:t0:w1 is committed"],
    })
    // Still unresolved: counted separately, not claimed by anyone.
    expect(
      ra.auditTasks({
        ...committed,
        reported: [
          { kind: "claim", resolution: "unresolved", task: "t0", worker: "w1" },
          { kind: "completion", task: "t0", worker: "w1" },
        ],
      }),
    ).toMatchObject({ committedUnresolved: 1, healthy: true, indeterminateUnresolved: 1 })

    const net = { fetches: 0, network: 1, pushes: 1 }
    const summary = ra.summarizeScenario({
      audits: [
        {
          completions: 1,
          healthy: true,
          verifiedConfirmed: 1,
          verifiedConfirmedCompletions: 1,
          verifiedResolvedCommitted: 1,
        },
      ],
      elapsedMs: 1000,
      workers: [
        {
          attempts: [
            { callbacks: 1, git: net, ms: 100, outcome: "indeterminate" },
            { callbacks: 0, git: { ...net, network: 0, pushes: 0 }, ms: 5, outcome: "pending" },
            { callbacks: 1, git: net, ms: 100, outcome: "confirmed" },
          ],
          callbacks: 2,
          conflictRefreshes: [],
          cycleRefreshes: [],
          errors: [],
        },
      ],
    })
    expect(summary).toMatchObject({
      callbacks: 2,
      confirmedTasksPerSecond: 1,
      indeterminate: 1,
      indeterminateResolvedCommitted: 1,
      refusedPending: 1,
      tasksCompletedConfirmed: 1,
      verifiedConfirmedWrites: 1,
      verifiedConfirmedWritesPerSecond: 1,
    })
  })
})
