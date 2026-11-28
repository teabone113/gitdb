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
