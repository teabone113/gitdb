import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { GitDb } from "../src/index.js"
import { runGitAllowFailure } from "../src/native-git/git-cli.js"
import { NativeGitPlaintextStore } from "../src/native-git/native-git-plaintext-store.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"

type GitEvent = {
  readonly command: string
  readonly exitCode: number | null
  readonly ms: number
  readonly stdoutBytes: number
  readonly storeMethod: string | null
}

type GitAggregate = {
  readonly byCommand: Record<string, { readonly count: number; readonly failures: number }>
  readonly commands: number
  readonly failedNetworkCommands: number
  readonly fetches: number
  readonly networkCommands: number
  readonly publicationCalls: number
  readonly refAdvances: number
}

type Recorder = {
  readonly kind: string
  aggregate(events: readonly GitEvent[]): GitAggregate
  install(): void
  mark(): number
  paused<T>(work: () => Promise<T>): Promise<T>
  since(mark: number): readonly GitEvent[]
  storeMethod: string | null
  uninstall(): void
}

type RecorderModule = {
  readonly aggregateGit: (events: readonly GitEvent[]) => GitAggregate
  readonly gitSubcommand: (args: readonly string[]) => string | null
  readonly GitSpawnRecorder: { create(options?: { countHttp: boolean }): Promise<Recorder> }
}

type Speed = {
  readonly claim: string | null
  readonly medianRatio?: number | null
  readonly pairedRatio?: { readonly median: number | null; readonly n: number }
  readonly reason?: string
}

type CompareStatsModule = {
  readonly auditPublications: (input: {
    readonly instrumentedRefAdvances: number
    readonly remoteCommits: number
  }) => { readonly matches: boolean }
  readonly methodSplit: (
    sample: object,
  ) => Record<
    string,
    { readonly calls: number; readonly localGitMs: number; readonly networkMs: number }
  >
  readonly pairOrder: (index: number) => readonly string[]
  readonly publications: (sample: object) => {
    readonly publicationCalls: number | null
    readonly refAdvances: number | null
    readonly snapshotWrites: number
  }
  readonly relativeSpeed: (rest: readonly number[], native: readonly number[]) => Speed
  readonly timeSplit: (sample: object) => {
    readonly engineMs: number
    readonly localGitMs: number
    readonly networkMs: number
    readonly storeOtherMs: number
  }
}

type NativeEnvModule = {
  readonly CREDENTIAL_HELPER: string
  readonly nativeGitEnv: () => Record<string, string>
}

type Call = { readonly method: string; readonly ms: number }

type WorkloadsModule = {
  readonly measureWriteSample: (input: {
    readonly db: GitDb
    readonly expected: Map<string, number>
    readonly recorder: Recorder
    readonly sample: number
    readonly statements: readonly { id: string; revision: number; sql: string }[]
    readonly storeCalls: Call[]
  }) => Promise<{
    readonly error: string | null
    readonly git?: GitAggregate
    readonly gitCommands?: readonly GitEvent[]
    readonly storeSummary: Record<string, { readonly count: number }>
  }>
  readonly writeStatements: (input: {
    readonly mutations: number
    readonly offset: number
    readonly revision: number
    readonly rows: number
    readonly sample: number
  }) => readonly { id: string; revision: number; sql: string }[]
}

type InstrumentationModule = {
  readonly traceStore: <T extends object>(
    store: T,
    input: { readonly calls: Call[]; readonly recorder?: Recorder },
  ) => T
}

async function load<T>(relative: string): Promise<T> {
  return (await import(new URL(relative, import.meta.url).href)) as T
}

const recorderModule = await load<RecorderModule>("../scripts/compare/git-recorder.mjs")
const stats = await load<CompareStatsModule>("../scripts/compare/compare-stats.mjs")
const nativeEnv = await load<NativeEnvModule>("../scripts/compare/native-env.mjs")
const workloads = await load<WorkloadsModule>("../scripts/baseline/workloads.mjs")
const instrumentation = await load<InstrumentationModule>("../scripts/baseline/instrumentation.mjs")

describe("git command parsing", () => {
  it("skips global options and their values", () => {
    expect(recorderModule.gitSubcommand(["--git-dir", "/x", "fetch", "--quiet"])).toBe("fetch")
    expect(recorderModule.gitSubcommand(["-c", "a=b", "-C", "/y", "cat-file", "blob", "z"])).toBe(
      "cat-file",
    )
    expect(recorderModule.gitSubcommand(["--no-pager"])).toBeNull()
  })

  it("counts publications as pushes and ref advances as successful pushes", () => {
    const event = (command: string, exitCode = 0): GitEvent => ({
      command,
      exitCode,
      ms: 10,
      stdoutBytes: 3,
      storeMethod: null,
    })
    const aggregate = recorderModule.aggregateGit([
      event("fetch"),
      event("cat-file"),
      event("push"),
      event("push", 1),
    ])

    expect(aggregate).toMatchObject({
      commands: 4,
      failedNetworkCommands: 1,
      fetches: 1,
      networkCommands: 3,
      publicationCalls: 2,
      refAdvances: 1,
    })
    expect(aggregate.byCommand["push"]).toMatchObject({ count: 2, failures: 1 })
  })
})

describe("comparison statistics", () => {
  it("makes no relative-speed claim when one side did not complete", () => {
    const missing = stats.relativeSpeed([], [10, 12])

    expect(missing.claim).toBeNull()
    expect(missing.reason).toMatch(/REST store did not complete/)
    expect(stats.relativeSpeed([1], []).reason).toMatch(/native store did not complete/)
  })

  it("reports median and paired ratios when both sides completed", () => {
    const speed = stats.relativeSpeed([20, 40, 30], [10, 10, 10])

    expect(speed.claim).toBe("measured")
    expect(speed.medianRatio).toBe(3)
    expect(speed.pairedRatio).toMatchObject({ median: 3, n: 3 })
  })

  it("alternates which store goes first", () => {
    expect(stats.pairOrder(0)).toEqual(["rest", "native"])
    expect(stats.pairOrder(1)).toEqual(["native", "rest"])
  })

  it("separates network, local Git, other store and engine time", () => {
    const sample = {
      git: { localMs: 5, networkMs: 40 },
      gitCommands: [
        { command: "fetch", ms: 40, storeMethod: "readManifest" },
        { command: "cat-file", ms: 5, storeMethod: "readVisibleSnapshot" },
      ],
      ms: 100,
      storeCalls: [
        { method: "readManifest", ms: 45 },
        { method: "readVisibleSnapshot", ms: 15 },
      ],
    }

    expect(stats.timeSplit(sample)).toMatchObject({
      engineMs: 40,
      localGitMs: 5,
      networkMs: 40,
      storeOtherMs: 15,
    })
    expect(stats.methodSplit(sample)["readManifest"]).toMatchObject({ calls: 1, networkMs: 40 })
    expect(stats.methodSplit(sample)["readVisibleSnapshot"]).toMatchObject({ localGitMs: 5 })
  })

  it("flags a remote whose commit count differs from instrumented publications", () => {
    expect(stats.auditPublications({ instrumentedRefAdvances: 4, remoteCommits: 4 }).matches).toBe(
      true,
    )
    expect(stats.auditPublications({ instrumentedRefAdvances: 4, remoteCommits: 3 }).matches).toBe(
      false,
    )
  })
})

describe("native Git environment", () => {
  it("clears inherited helpers and keeps the credential out of the configuration", () => {
    const env = nativeEnv.nativeGitEnv()
    const values = Object.values(env).join("\n")

    expect(env["GIT_CONFIG_GLOBAL"]).toBe("/dev/null")
    expect(env["GIT_CONFIG_NOSYSTEM"]).toBe("1")
    expect(env["GIT_CONFIG_KEY_0"]).toBe("credential.helper")
    expect(env["GIT_CONFIG_VALUE_0"]).toBe("")
    expect(env["GIT_CONFIG_KEY_1"]).toBe("credential.https://github.com.helper")
    expect(values).not.toMatch(/gh[pousr]_|github_pat_/)
  })

  it("answers only credential get requests for github.com with the environment token", async () => {
    const fake = "fake-value-for-test"
    const env = { ...nativeEnv.nativeGitEnv(), GITDB_GITHUB_TOKEN: fake }
    const fill = await runGitAllowFailure(["credential", "fill"], {
      env,
      input: "protocol=https\nhost=github.com\n\n",
    })
    const other = await runGitAllowFailure(["credential", "fill"], {
      env: { ...env, GIT_ASKPASS: "/usr/bin/false", SSH_ASKPASS: "/usr/bin/false" },
      input: "protocol=https\nhost=example.invalid\n\n",
    })

    expect(fill.stdout.toString("utf8")).toContain(`password=${fake}`)
    expect(fill.stdout.toString("utf8")).toContain("username=x-access-token")
    expect(other.stdout.toString("utf8")).not.toContain(fake)
  })
})

describe("git spawn recorder on the native store", () => {
  let remote: BareGitHubRemote
  let scratch: string

  beforeAll(async () => {
    hermeticGitEnvironment()
    remote = await BareGitHubRemote.create()
    scratch = await mkdtemp(join(tmpdir(), "gitdb-compare-recorder-"))
  })

  afterAll(async () => {
    await remote.dispose()
    await rm(scratch, { force: true, recursive: true })
  })

  it("counts native HTTP requests without retaining Git trace headers or URLs", async () => {
    let hits = 0
    const server = createServer((_request, response) => {
      hits++
      response.writeHead(404, { "X-Fixture": "private-response-value" })
      response.end()
    })
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", resolve)
    })
    const recorder = await recorderModule.GitSpawnRecorder.create({ countHttp: true })
    recorder.install()
    try {
      const address = server.address()
      if (!address || typeof address === "string") throw new Error("missing server port")
      const url = `http://127.0.0.1:${address.port}/private-fixture.git`
      const result = await runGitAllowFailure(
        ["-c", "http.extraHeader=X-Fixture: private-request-value", "ls-remote", "--", url],
        { env: { NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" } },
      )
      expect(result.exitCode).not.toBe(0)
      expect(hits).toBe(1)
      const events = recorder.since(0)
      expect(events).toMatchObject([{ command: "ls-remote", httpRequests: hits }])
      expect(JSON.stringify(events)).not.toMatch(/private-|127\.0\.0\.1|X-Fixture/i)
    } finally {
      recorder.uninstall()
      server.close()
    }
  })

  it("counts fetches, pushes and local plumbing without recording arguments", async () => {
    const recorder = await recorderModule.GitSpawnRecorder.create()
    const calls: Call[] = []
    const store = () =>
      new NativeGitPlaintextStore({
        branch: remote.branch,
        cacheDir: join(scratch, "cache.git"),
        remote: remote.url,
      })
    recorder.install()
    try {
      const seed = await GitDb.open({ store: store() })
      await seed.execute("CREATE TABLE items (id STRING, revision INT)")
      await seed.execute("INSERT INTO items VALUES ('p0', 0), ('p1', 0)")

      const openMark = recorder.mark()
      const db = await GitDb.open({
        snapshotPolicy: { mode: "everyMutation" },
        store: instrumentation.traceStore(store(), { calls, recorder }),
      })
      const open = recorder.aggregate(recorder.since(openMark))

      expect(open.fetches).toBe(1)
      expect(open.publicationCalls).toBe(0)
      expect(open.byCommand["cat-file"]?.count).toBeGreaterThan(0)

      const commitsBefore = (await remote.history()).length
      const expected = new Map<string, number>()
      const statements = workloads.writeStatements({
        mutations: 2,
        offset: 0,
        revision: 10,
        rows: 2,
        sample: 0,
      })
      const write = await workloads.measureWriteSample({
        db,
        expected,
        recorder,
        sample: 0,
        statements,
        storeCalls: calls,
      })

      expect(write.error).toBeNull()
      // Data commit (commitBatch) and visible-snapshot commit: two confirmed pushes.
      expect(write.git).toMatchObject({ fetches: 0, publicationCalls: 2, refAdvances: 2 })
      expect(stats.publications(write)).toMatchObject({ refAdvances: 2, snapshotWrites: 1 })
      expect(write.gitCommands?.filter((event) => event.command === "push")).toHaveLength(2)
      expect(new Set(write.gitCommands?.map((event) => event.storeMethod))).toEqual(
        new Set(["commitBatch", "writeVisibleSnapshot"]),
      )
      for (const event of write.gitCommands ?? []) {
        expect(Object.keys(event).sort()).toEqual([
          "command",
          "exitCode",
          "ms",
          "stdoutBytes",
          "storeMethod",
        ])
      }
      expect([...expected]).toEqual([
        ["p0", 11],
        ["p1", 12],
      ])
      expect((await remote.history()).length).toBe(commitsBefore + 2)

      const reopened = await GitDb.open({ store: store() })
      expect(await reopened.query("SELECT revision FROM items ORDER BY id")).toEqual([
        { revision: 11 },
        { revision: 12 },
      ])

      const pausedMark = recorder.mark()
      await recorder.paused(async () => await GitDb.open({ store: store() }))
      expect(recorder.since(pausedMark)).toHaveLength(0)
    } finally {
      recorder.uninstall()
    }

    const after = recorder.mark()
    await GitDb.open({ store: store() })
    expect(recorder.mark()).toBe(after)
  })
})

type SummaryModule = {
  readonly overviewMarkdown: (all: readonly object[]) => string
  readonly sampleStats: (samples: readonly object[]) => {
    readonly error: string | null
    readonly median: number | null
    readonly n: number
    readonly publicationCalls: string | null
    readonly refAdvances: string | null
  }
}

const summary = await load<SummaryModule>("../scripts/compare/summarize-compare.mjs")

describe("comparison summary", () => {
  const gitWrite = (ms: number, refAdvances: number) => ({
    error: null,
    git: {
      commands: 19,
      localMs: 1,
      networkCommands: 2,
      networkMs: 2,
      publicationCalls: 2,
      refAdvances,
    },
    gitCommands: [],
    ms,
    mutations: 1,
    snapshotError: null,
    storeCalls: [],
    storeSummary: { writeVisibleSnapshot: { count: 1 } },
  })

  it("reports actual confirmed publications rather than requested writes", () => {
    const stats = summary.sampleStats([
      gitWrite(10, 2),
      gitWrite(30, 1),
      { ...gitWrite(5, 0), error: "Error: rejected" },
    ])

    expect(stats).toMatchObject({ error: "Error: rejected", median: 20, n: 2, refAdvances: "1–2" })
  })

  it("states no relative-speed claim for a workload one store could not complete", () => {
    const open = (ms: number) => ({
      git: { commands: 5, localMs: 1, networkCommands: 1, networkMs: 1 },
      gitCommands: [],
      ms,
      ok: true,
      storeCalls: [],
    })
    const evidence = {
      fixture: { id: "p4-large-probe" },
      sides: {
        native: { coldOpen: { samples: [open(100), open(120)] } },
        rest: {
          coldOpen: {
            samples: [{ error: "SyntaxError: Unexpected end of JSON input", ok: false }],
          },
        },
      },
    }

    const table = summary.overviewMarkdown([evidence])

    expect(table).toContain("no claim: REST store did not complete this workload")
    expect(table).toContain("fails (SyntaxError")
  })
})
