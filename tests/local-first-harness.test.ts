import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { GitDb, NativeGitPlaintextStore, type NativeGitSyncCycleEvent } from "../src/index.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"

/**
 * The local-first benchmark harness (#20): its pure helpers, and the
 * transport instrumentation that attributes every Git process to the code
 * path that spawned it, so "zero network operations on the transaction path"
 * is measured rather than assumed.
 */

type GitEvent = {
  readonly command: string
  readonly exitCode: number | null
  readonly ms: number
  readonly origin?: string
  readonly startedAt?: number
  readonly stdoutBytes: number
  readonly storeMethod: string | null
}

type Recorder = {
  install(): void
  mark(): number
  since(mark: number): readonly GitEvent[]
  uninstall(): void
}

type Split = {
  readonly background: number
  readonly total: number
  readonly transactionPath: number
}

type LfStats = {
  readonly captureOrigin: () => string
  readonly confirmationTimes: (
    commits: readonly string[],
    confirmations: readonly { readonly at: number; readonly candidate: string }[],
  ) => readonly (number | null)[]
  readonly evaluateTargets: (input: {
    readonly hotQueryMedians: readonly number[]
    readonly mode: string
    readonly networkPerTransaction: number | null
    readonly reopen: number | null
    readonly write1: number | null
  }) => readonly { readonly met: boolean | null; readonly metric: string }[]
  readonly networkSplit: (events: readonly Partial<GitEvent>[]) => Split
  readonly redactPaths: <T>(value: T, roots: readonly (readonly [string, string])[]) => T
  readonly spawnOrigin: (stack: string) => string
  readonly throughput: (commits: number, elapsedMs: number) => number | null
  readonly transitionPlan: (input: {
    readonly transitions: number
    readonly workflows: number
  }) => readonly { readonly index: number; readonly step: number }[]
  readonly transitionStatements: (input: {
    readonly index: number
    readonly owner: string
    readonly step: number
  }) => readonly string[]
  readonly verifyFactoryState: (input: {
    readonly events: readonly { readonly seq: number; readonly workflow_id: string }[]
    readonly rows: readonly {
      readonly id: string
      readonly state: string
      readonly version: number
    }[]
    readonly transitions: number
    readonly workflows: number
  }) => { readonly ok: boolean; readonly problems: readonly string[] }
}

type RecorderModule = {
  readonly GitSpawnRecorder: {
    create(options?: { readonly origin?: () => string }): Promise<Recorder>
  }
}

async function load<T>(relative: string): Promise<T> {
  return (await import(new URL(relative, import.meta.url).href)) as T
}

const lf = await load<LfStats>("../scripts/local-first/lf-stats.mjs")
const recorderModule = await load<RecorderModule>("../scripts/compare/git-recorder.mjs")

describe("local-first benchmark helpers", () => {
  it("attributes a Git process to publication only when the synchronizer spawned it", () => {
    expect(
      lf.spawnOrigin(
        "at async #publishOnce (dist/src/native-git/native-git-synchronizer.js:280:13)",
      ),
    ).toBe("publication")
    expect(
      lf.spawnOrigin("at run (dist/src/native-git/native-git-plaintext-store.js:405:27)"),
    ).toBe("store")
  })

  it("counts any network process outside publication as on the transaction path", () => {
    const split = lf.networkSplit([
      { command: "push", ms: 5, origin: "publication" },
      { command: "fetch", ms: 2, origin: "store" },
      { command: "cat-file", ms: 1, origin: "store" },
    ])
    expect(split).toMatchObject({ background: 1, total: 2, transactionPath: 1 })
  })

  it("assigns each linear commit the time its own or a later candidate was confirmed", () => {
    expect(
      lf.confirmationTimes(
        ["a", "b", "c", "d"],
        [
          { at: 30, candidate: "b" },
          { at: 90, candidate: "d" },
        ],
      ),
    ).toEqual([30, 30, 90, 90])
    expect(lf.confirmationTimes(["a", "b"], [])).toEqual([null, null])
    expect(lf.throughput(10, 2000)).toBe(5)
    expect(lf.throughput(10, 0)).toBeNull()
  })

  it("evaluates the Phase 2 targets strictly and leaves unmeasured ones open", () => {
    const rows = lf.evaluateTargets({
      hotQueryMedians: [0.01, 0.4],
      mode: "manual",
      networkPerTransaction: 0,
      reopen: 99.9,
      write1: 200,
    })
    expect(rows.map((row) => row.met)).toEqual([true, false, true, true])
    const open = lf.evaluateTargets({
      hotQueryMedians: [],
      mode: "manual",
      networkPerTransaction: null,
      reopen: null,
      write1: null,
    })
    expect(open.map((row) => row.met)).toEqual([null, null, null, null])
  })

  it("plans factory transitions round-robin and verifies the handed-over state exactly", () => {
    const plan = lf.transitionPlan({ transitions: 2, workflows: 2 })
    expect(plan).toEqual([
      { index: 0, step: 1 },
      { index: 1, step: 1 },
      { index: 0, step: 2 },
      { index: 1, step: 2 },
    ])
    expect(lf.transitionStatements({ index: 1, owner: "a", step: 1 })).toEqual([
      "UPDATE workflows SET state = 'claimed', owner = 'a', version = 1 WHERE id = 'wf001'",
      "INSERT INTO workflow_events VALUES ('wf001-1', 'wf001', 1, 'queued', 'claimed', 'a')",
    ])
    const rows = [
      { id: "wf000", state: "planning", version: 2 },
      { id: "wf001", state: "planning", version: 2 },
    ]
    const events = [
      { seq: 1, workflow_id: "wf000" },
      { seq: 2, workflow_id: "wf000" },
      { seq: 1, workflow_id: "wf001" },
      { seq: 2, workflow_id: "wf001" },
    ]
    expect(lf.verifyFactoryState({ events, rows, transitions: 2, workflows: 2 }).ok).toBe(true)
    const duplicated = lf.verifyFactoryState({
      events: [...events, { seq: 2, workflow_id: "wf001" }],
      rows,
      transitions: 2,
      workflows: 2,
    })
    expect(duplicated.problems).toEqual(["wf001: events [1,2,2]"])
  })

  it("replaces local paths in evidence", () => {
    expect(
      lf.redactPaths({ a: "/tmp/x/cache.git", b: ["/tmp/x"] }, [["/tmp/x", "<scratch>"]]),
    ).toEqual({ a: "<scratch>/cache.git", b: ["<scratch>"] })
  })
})

describe("transaction-path instrumentation", { timeout: 60_000 }, () => {
  let remote: BareGitHubRemote
  let scratch: string

  beforeAll(async () => {
    hermeticGitEnvironment()
    remote = await BareGitHubRemote.create()
    scratch = await mkdtemp(join(tmpdir(), "gitdb-lf-harness-"))
  })

  afterAll(async () => {
    await remote.dispose()
    await rm(scratch, { force: true, recursive: true })
  })

  it("records no network process on the local-first commit path, and the background push as publication", async () => {
    const recorder = await recorderModule.GitSpawnRecorder.create({ origin: lf.captureOrigin })
    const confirmed: string[] = []
    const store = new NativeGitPlaintextStore({
      bootstrap: "remote",
      cacheDir: join(scratch, "cache.git"),
      publication: "localFirst",
      remote: remote.url,
      synchronization: {
        delayMs: 50,
        mode: "automatic",
        onCycle: (event: NativeGitSyncCycleEvent) => confirmed.push(event.publication.status),
      },
    })
    recorder.install()
    try {
      const db = await GitDb.open({ store })
      const mark = recorder.mark()
      await db.execute("CREATE TABLE items (id STRING, revision INT)")
      const commit = recorder.since(mark)
      // Then: the commit ran local Git only, attributed to the store.
      // A background push may already overlap the window under load; it must be publication.
      expect(lf.networkSplit(commit)).toMatchObject({ transactionPath: 0 })
      expect(commit.length).toBeGreaterThan(0)
      // Background publication work may overlap the commit; it is told apart by origin.
      expect(commit.some((event) => event.origin === "store")).toBe(true)
      expect(
        commit
          .filter((event) => event.origin !== "store")
          .every((event) => event.command !== "push"),
      ).toBe(true)
      // Then: the background cycle pushed, attributed to publication.
      const deadline = Date.now() + 30_000
      while (!confirmed.includes("confirmed") && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(confirmed).toContain("confirmed")
      const after = recorder.since(mark)
      const pushes = after.filter((event) => event.command === "push")
      expect(pushes).toHaveLength(1)
      expect(pushes[0]?.origin).toBe("publication")
      expect(lf.networkSplit(after)).toMatchObject({ background: 1, transactionPath: 0 })
      expect(typeof pushes[0]?.startedAt).toBe("number")
    } finally {
      recorder.uninstall()
      await store.stopSynchronization()
    }
  })
})
