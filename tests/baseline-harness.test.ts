import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { GitDb } from "../src/index.js"
import { LocalPlaintextStore } from "../src/storage/local-plaintext-store.js"

type Summary = {
  readonly max: number | null
  readonly median: number | null
  readonly min: number | null
  readonly n: number
  readonly p95: number | null
}

type HttpEvent = {
  readonly contentsKind?: string
  readonly ms: number
  readonly operation: string
  readonly requestBytes: number
  readonly responseBytes: number
  readonly status: number
  readonly storeMethod?: string | null
}

type HttpAggregate = {
  readonly byOperation: Record<string, { readonly count: number }>
  readonly errors: number
  readonly publicationCalls: number
  readonly refAdvances: number
  readonly requestBytes: number
  readonly requests: number
  readonly responseBytes: number
}

type StatsModule = {
  readonly aggregateHttp: (events: readonly HttpEvent[]) => HttpAggregate
  readonly assertNoSecrets: (serialized: string, secrets?: readonly string[]) => void
  readonly classifyGitHubRequest: (
    method: string,
    url: string,
  ) => { readonly operation: string; readonly target: string }
  readonly contentsKind: (target: string, prefix: string) => string
  readonly percentile: (values: readonly number[], fraction: number) => number | null
  readonly summarize: (values: readonly number[]) => Summary
}

type Profile = { readonly commits: number; readonly id: string; readonly rows: number }

type ProfilesModule = {
  readonly commitPlan: (profile: Profile) => readonly string[]
  readonly DEFAULT_PROFILE_IDS: readonly string[]
  readonly profileById: (id: string) => Profile
  readonly writeTargets: (input: {
    readonly mutations: number
    readonly rows: number
    readonly sample: number
  }) => readonly string[]
}

type Call = { readonly method: string }

type InstrumentationModule = {
  readonly HttpRecorder: new (input: {
    readonly prefix: string
  }) => {
    install(): void
    uninstall(): void
    since(mark: number): readonly HttpEvent[]
    storeMethod: string | null
  }
  readonly traceStore: <T extends object>(
    store: T,
    input: { readonly calls: Call[]; readonly hideVisibleSnapshot?: boolean },
  ) => T
}

async function load<T>(relative: string): Promise<T> {
  const specifier = new URL(relative, import.meta.url).href
  return (await import(specifier)) as T
}

const stats = await load<StatsModule>("../scripts/baseline/stats.mjs")
const profiles = await load<ProfilesModule>("../scripts/baseline/profiles.mjs")
const instrumentation = await load<InstrumentationModule>("../scripts/baseline/instrumentation.mjs")

describe("baseline statistics", () => {
  it("uses nearest-rank p95 and an interpolated median", () => {
    const values = Array.from({ length: 20 }, (_, index) => index + 1)

    expect(stats.percentile(values, 0.95)).toBe(19)
    expect(stats.summarize([3, 1, 2, 4])).toMatchObject({ max: 4, median: 2.5, min: 1, n: 4 })
    expect(stats.summarize([5]).p95).toBe(5)
    expect(stats.summarize([]).median).toBeNull()
  })
})

describe("GitHub request classification", () => {
  const base = "https://api.github.com/repos/o/r"

  it("separates reads, ref plumbing and publication calls", () => {
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      ["GET", `${base}/contents/gitdb/v1/manifest.json?ref=x`, "contents.read"],
      ["GET", `${base}/git/ref/heads%2Fgitdb-baseline%2Fa`, "git.getRef"],
      ["GET", `${base}/git/commits/abc`, "git.getCommit"],
      ["POST", `${base}/git/trees`, "git.createTree"],
      ["POST", `${base}/git/commits`, "git.createCommit"],
      ["PATCH", `${base}/git/refs/heads/gitdb-baseline/a`, "git.updateRef"],
      ["GET", base, "repos.get"],
    ]

    for (const [method, url, operation] of cases) {
      expect(stats.classifyGitHubRequest(method, url).operation).toBe(operation)
    }
  })

  it("labels contents paths relative to the GitDB prefix", () => {
    const kind = (path: string) => stats.contentsKind(path, "gitdb/v1")

    expect(kind("gitdb/v1")).toBe("prefix-listing")
    expect(kind("gitdb/v1/manifest.json")).toBe("manifest")
    expect(kind("gitdb/v1/snapshot.json")).toBe("snapshot-checkpoint")
    expect(kind("gitdb/v1/log/00000000000000000001.json")).toBe("log-segment")
    expect(kind("gitdb/v1/items/schema.json")).toBe("table-schema")
    expect(kind("gitdb/v1/items/pages.json")).toBe("table-page-index")
    expect(kind("gitdb/v1/items/pages/000000.json")).toBe("table-page")
  })

  it("counts publication calls and successful ref advances", () => {
    const event = (operation: string, status = 200): HttpEvent => ({
      ms: 1,
      operation,
      requestBytes: 10,
      responseBytes: 5,
      status,
    })

    const aggregate = stats.aggregateHttp([
      { ...event("contents.read"), contentsKind: "manifest" },
      event("git.createTree", 201),
      event("git.createCommit", 201),
      event("git.updateRef"),
      event("git.updateRef", 422),
    ])

    expect(aggregate).toMatchObject({
      errors: 1,
      publicationCalls: 4,
      refAdvances: 1,
      requestBytes: 50,
      requests: 5,
      responseBytes: 25,
    })
    expect(aggregate.byOperation["contents.read:manifest"]?.count).toBe(1)
  })
})

describe("credential guard", () => {
  it("rejects evidence containing the live credential or token-shaped values", () => {
    const secret = "not-a-real-credential-value"

    expect(() => stats.assertNoSecrets(`{"x":"${secret}"}`, [secret])).toThrow(/credential/)
    expect(() => stats.assertNoSecrets(`{"x":"ghp_${"a".repeat(36)}"}`)).toThrow(/token-shaped/)
    expect(() =>
      stats.assertNoSecrets('{"x":"gitdb-baseline/run/p1-small"}', [secret]),
    ).not.toThrow()
  })
})

describe("scaling profiles", () => {
  it("produces exactly one mutation per commit with every row inserted", () => {
    for (const id of profiles.DEFAULT_PROFILE_IDS) {
      const profile = profiles.profileById(id)
      const plan = profiles.commitPlan(profile)
      const inserted = plan
        .filter((sql) => sql.startsWith("INSERT"))
        .reduce((sum, sql) => sum + (sql.match(/\('p\d+'/g)?.length ?? 0), 0)

      expect(plan).toHaveLength(profile.commits)
      expect(inserted).toBe(profile.rows)
    }
  })

  it("builds the fixture through GitDb with the expected rows and manifest sequence", async () => {
    const root = await mkdtemp(join(tmpdir(), "gitdb-baseline-plan-"))
    try {
      const profile = { commits: 25, id: "test", rows: 40 }
      const db = await GitDb.open({ store: new LocalPlaintextStore({ root }) })
      for (const sql of profiles.commitPlan(profile)) {
        await db.execute(sql)
      }

      const reopened = await GitDb.open({ store: new LocalPlaintextStore({ root }) })
      const [count] = await reopened.query("SELECT COUNT(*) AS n FROM items")
      const manifest = await new LocalPlaintextStore({ root }).readManifest()

      expect(count?.["n"]).toBe(40)
      expect(manifest?.sequence).toBe(25)
    } finally {
      await rm(root, { force: true, recursive: true })
    }
  })

  it("chooses distinct write targets within a batch", () => {
    const targets = profiles.writeTargets({ mutations: 10, rows: 100, sample: 2 })

    expect(new Set(targets).size).toBe(10)
    expect(targets[0]).toBe("p20")
  })
})

describe("instrumentation", () => {
  it("traces store calls while preserving private-field access", async () => {
    class PrivateStore {
      readonly #value = 7
      async readManifest(): Promise<number> {
        return this.#value
      }
      async readVisibleSnapshot(): Promise<string> {
        return "snapshot"
      }
    }
    const calls: Call[] = []

    const traced = instrumentation.traceStore(new PrivateStore(), { calls })
    const hidden = instrumentation.traceStore(new PrivateStore(), {
      calls,
      hideVisibleSnapshot: true,
    })

    expect(await traced.readManifest()).toBe(7)
    expect(await hidden.readVisibleSnapshot()).toBeNull()
    expect(calls.map((call) => call.method)).toEqual([
      "readManifest",
      "readVisibleSnapshot(hidden)",
    ])
  })

  it("records fetch calls without reading request headers", async () => {
    const original = globalThis.fetch
    const seen: string[] = []
    globalThis.fetch = async (input: string | URL | Request) => {
      seen.push(String(input))
      return new Response('{"ok":true}', { status: 200 })
    }
    const recorder = new instrumentation.HttpRecorder({ prefix: "gitdb/v1" })
    try {
      recorder.install()
      recorder.storeMethod = "readManifest"
      await fetch("https://api.github.com/repos/o/r/contents/gitdb/v1/manifest.json", {
        headers: { authorization: "Bearer not-a-real-credential-value" },
      })
    } finally {
      recorder.uninstall()
      globalThis.fetch = original
    }

    const [event] = recorder.since(0)
    expect(seen).toHaveLength(1)
    expect(event).toMatchObject({
      contentsKind: "manifest",
      operation: "contents.read",
      responseBytes: 11,
      storeMethod: "readManifest",
    })
    expect(JSON.stringify(recorder.since(0))).not.toContain("not-a-real-credential-value")
  })
})

type GitHubTarget = { readonly owner: string; readonly pushUrl: string; readonly repo: string }
type FetchLike = (url: string) => Promise<Response>

type RemoteModule = {
  readonly lsRemoteRef: (input: {
    readonly branch: string
    readonly directory: string
    readonly pushUrl: string
  }) => Promise<string | null>
  readonly publishFixture: (input: {
    readonly branch: string
    readonly directory: string
    readonly fetchImpl: FetchLike
    readonly sha: string
    readonly target: GitHubTarget
    readonly token: string
  }) => Promise<{ readonly refSha: string | null; readonly push: { readonly lsRemote: string } }>
  readonly pushNewRef: (input: {
    readonly branch: string
    readonly directory: string
    readonly pushUrl: string
    readonly sha: string
  }) => Promise<void>
  readonly resolveGitHubTarget: (env: Record<string, string | undefined>) => GitHubTarget
  readonly validateRunId: (runId: unknown) => string
}

const remote = await load<RemoteModule>("../scripts/baseline/remote.mjs")

describe("live target guards", () => {
  it("accepts only a single safe path and ref component as the run id", () => {
    expect(remote.validateRunId("20261128T005848Z")).toBe("20261128T005848Z")
    expect(remote.validateRunId("run_2-a")).toBe("run_2-a")
    for (const bad of [
      "",
      "..",
      "../escape",
      "a/b",
      "a\\b",
      ".hidden",
      "-flag",
      "x.lock",
      "a b",
      "a@{1}",
      "a~1",
      "a:b",
      "x".repeat(65),
      undefined,
    ]) {
      expect(() => remote.validateRunId(bad), String(bad)).toThrow(/invalid run id/)
    }
  })

  it("binds the push URL to the configured owner and repo", () => {
    const env = { GITDB_BASELINE_OWNER: "teabone113", GITDB_BASELINE_REPO: "gitdb_store" }

    expect(remote.resolveGitHubTarget(env)).toEqual({
      owner: "teabone113",
      pushUrl: "git@github.com:teabone113/gitdb_store.git",
      repo: "gitdb_store",
    })
    expect(
      remote.resolveGitHubTarget({
        ...env,
        GITDB_BASELINE_PUSH_URL: "https://github.com/teabone113/gitdb_store.git",
      }).pushUrl,
    ).toBe("https://github.com/teabone113/gitdb_store.git")

    for (const pushUrl of [
      "git@github.com:teabone113/other_repo.git",
      "git@github.com:someone-else/gitdb_store.git",
      "https://github.com/someone-else/gitdb_store",
      "git@gitlab.com:teabone113/gitdb_store.git",
      "https://user:secret@github.com/teabone113/gitdb_store.git",
      "file:///tmp/gitdb_store.git",
      "/tmp/gitdb_store.git",
    ]) {
      expect(
        () => remote.resolveGitHubTarget({ ...env, GITDB_BASELINE_PUSH_URL: pushUrl }),
        pushUrl,
      ).toThrow(/GITDB_BASELINE_PUSH_URL/)
    }
    expect(() => remote.resolveGitHubTarget({ GITDB_BASELINE_OWNER: "teabone113" })).toThrow(
      /required/,
    )
    expect(() =>
      remote.resolveGitHubTarget({ ...env, GITDB_BASELINE_REPO: "../gitdb_store" }),
    ).toThrow(/invalid GITDB_BASELINE_REPO/)
  })
})

describe("fixture publication", () => {
  const branch = "gitdb-baseline/run1/p1-small"
  const token = "not-a-real-credential-value"

  async function git(cwd: string, args: readonly string[]): Promise<string> {
    const { execFile } = await import("node:child_process")
    const { promisify } = await import("node:util")
    const { stdout } = await promisify(execFile)(
      "git",
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd },
    )
    return stdout.trim()
  }

  // A fixture repo with two commits (base -> candidate) and an empty bare remote
  // standing in for the configured GitHub repository's Git transport.
  async function setup() {
    const root = await mkdtemp(join(tmpdir(), "gitdb-baseline-publish-"))
    const work = join(root, "work")
    const bare = join(root, "remote.git")
    await git(root, ["init", "--quiet", "--bare", bare])
    await git(root, ["init", "--quiet", "--initial-branch=fixture", work])
    await git(work, ["commit", "--quiet", "--allow-empty", "-m", "base"])
    const base = await git(work, ["rev-parse", "HEAD"])
    await git(work, ["commit", "--quiet", "--allow-empty", "-m", "candidate"])
    const candidate = await git(work, ["rev-parse", "HEAD"])
    const target: GitHubTarget = { owner: "teabone113", pushUrl: bare, repo: "gitdb_store" }
    const remoteRef = async () =>
      await remote.lsRemoteRef({ branch, directory: work, pushUrl: bare })
    return { bare, base, candidate, remoteRef, root, target, work }
  }

  // GitHub REST stand-in: repository metadata is configurable; the ref endpoint
  // reports the bare remote's ref unless overridden.
  function fakeGitHub(
    bare: string,
    options: {
      readonly fullName?: string
      readonly private?: boolean
      readonly refSha?: () => Promise<string | null>
    } = {},
  ): { readonly fetchImpl: FetchLike; readonly urls: string[] } {
    const urls: string[] = []
    const fetchImpl: FetchLike = async (url) => {
      urls.push(url)
      if (url === "https://api.github.com/repos/teabone113/gitdb_store") {
        return Response.json({
          full_name: options.fullName ?? "teabone113/gitdb_store",
          private: options.private ?? true,
        })
      }
      if (url === `https://api.github.com/repos/teabone113/gitdb_store/git/ref/heads/${branch}`) {
        const sha =
          options.refSha === undefined
            ? await git(bare, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).catch(
                () => null,
              )
            : await options.refSha()
        return sha === null || sha === ""
          ? new Response("{}", { status: 404 })
          : Response.json({ object: { sha }, ref: `refs/heads/${branch}` })
      }
      return new Response("{}", { status: 500 })
    }
    return { fetchImpl, urls }
  }

  it("creates a fresh ref and verifies it through both views", async () => {
    const env = await setup()
    try {
      const { fetchImpl } = fakeGitHub(env.bare)

      const result = await remote.publishFixture({
        branch,
        directory: env.work,
        fetchImpl,
        sha: env.candidate,
        target: env.target,
        token,
      })

      expect(result.refSha).toBe(env.candidate)
      expect(result.push.lsRemote).toBe(env.candidate)
      expect(await env.remoteRef()).toBe(env.candidate)
    } finally {
      await rm(env.root, { force: true, recursive: true })
    }
  })

  it("refuses a public repository before pushing", async () => {
    const env = await setup()
    try {
      const { fetchImpl, urls } = fakeGitHub(env.bare, { private: false })

      await expect(
        remote.publishFixture({
          branch,
          directory: env.work,
          fetchImpl,
          sha: env.candidate,
          target: env.target,
          token,
        }),
      ).rejects.toThrow(/non-private/)
      expect(await env.remoteRef()).toBeNull()
      expect(urls).toHaveLength(1)
    } finally {
      await rm(env.root, { force: true, recursive: true })
    }
  })

  it("refuses a repository whose canonical identity differs before pushing", async () => {
    const env = await setup()
    try {
      const { fetchImpl } = fakeGitHub(env.bare, { fullName: "someone-else/gitdb_store" })

      await expect(
        remote.publishFixture({
          branch,
          directory: env.work,
          fetchImpl,
          sha: env.candidate,
          target: env.target,
          token,
        }),
      ).rejects.toThrow(/identity mismatch/)
      expect(await env.remoteRef()).toBeNull()
    } finally {
      await rm(env.root, { force: true, recursive: true })
    }
  })

  it("refuses an existing ref the candidate would fast-forward", async () => {
    const env = await setup()
    try {
      await git(env.work, ["push", "--quiet", env.bare, `${env.base}:refs/heads/${branch}`])

      // Seen through REST.
      await expect(
        remote.publishFixture({
          branch,
          directory: env.work,
          fetchImpl: fakeGitHub(env.bare).fetchImpl,
          sha: env.candidate,
          target: env.target,
          token,
        }),
      ).rejects.toThrow(/existing ref/)
      // Seen only on the Git transport.
      await expect(
        remote.publishFixture({
          branch,
          directory: env.work,
          fetchImpl: fakeGitHub(env.bare, { refSha: async () => null }).fetchImpl,
          sha: env.candidate,
          target: env.target,
          token,
        }),
      ).rejects.toThrow(/existing ref .* push remote/)
      // Created by a competitor after the checks: the lease rejects the push.
      await expect(
        remote.pushNewRef({
          branch,
          directory: env.work,
          pushUrl: env.bare,
          sha: env.candidate,
        }),
      ).rejects.toThrow()
      expect(await env.remoteRef()).toBe(env.base)
    } finally {
      await rm(env.root, { force: true, recursive: true })
    }
  })

  it("fails when the REST read-back disagrees with the pushed commit", async () => {
    const env = await setup()
    try {
      let calls = 0
      const { fetchImpl } = fakeGitHub(env.bare, {
        refSha: async () => {
          calls += 1
          return calls === 1 ? null : env.base
        },
      })

      await expect(
        remote.publishFixture({
          branch,
          directory: env.work,
          fetchImpl,
          sha: env.candidate,
          target: env.target,
          token,
        }),
      ).rejects.toThrow(/REST read-back mismatch/)
    } finally {
      await rm(env.root, { force: true, recursive: true })
    }
  })
})

type WorkloadsModule = {
  readonly measureWrites: (input: {
    readonly db: unknown
    readonly paceMs: number
    readonly plan: ReadonlyArray<{ readonly mutations: number; readonly samples: number }>
    readonly revisionBase: number
    readonly rows: number
    readonly storeCalls: readonly Call[]
  }) => Promise<{
    readonly expected: Map<string, number>
    readonly samples: ReadonlyArray<{
      readonly error: string | null
      readonly snapshotError: string | null
    }>
  }>
  readonly verifyCommittedState: (input: {
    readonly db: unknown
    readonly expected: Map<string, number>
  }) => Promise<{
    readonly checkedRows: number
    readonly mismatches: readonly unknown[]
  }>
}

const workloads = await load<WorkloadsModule>("../scripts/baseline/workloads.mjs")

describe("write workload expected state", () => {
  it("keeps checking a row's earlier revision after a failed overlapping write", async () => {
    const root = await mkdtemp(join(tmpdir(), "gitdb-baseline-writes-"))
    try {
      const db = await GitDb.open({ store: new LocalPlaintextStore({ root }) })
      for (const sql of profiles.commitPlan({ commits: 3, id: "w", rows: 4 })) {
        await db.execute(sql)
      }
      let executes = 0
      const flaky = {
        execute: async (sql: string) => {
          executes += 1
          if (executes === 2) throw new Error("simulated publish failure")
          return await db.execute(sql)
        },
        getEngine: () => ({
          getLastVisibleSnapshotError: () =>
            executes === 2 ? new Error("simulated snapshot failure") : undefined,
        }),
      }

      // rows: 1 makes both samples target p0; the second write fails.
      const result = await workloads.measureWrites({
        db: flaky,
        paceMs: 0,
        plan: [{ mutations: 1, samples: 2 }],
        revisionBase: 100,
        rows: 1,
        storeCalls: [],
      })

      expect(result.samples.map((sample) => sample.error)).toEqual([
        null,
        "Error: simulated publish failure",
      ])
      expect(result.samples[1]?.snapshotError).toBe("Error: simulated snapshot failure")
      expect([...result.expected]).toEqual([["p0", 101]])

      const reopened = await GitDb.open({ store: new LocalPlaintextStore({ root }) })
      const verification = await workloads.verifyCommittedState({
        db: reopened,
        expected: result.expected,
      })
      expect(verification).toMatchObject({ checkedRows: 1, mismatches: [] })
    } finally {
      await rm(root, { force: true, recursive: true })
    }
  })
})
