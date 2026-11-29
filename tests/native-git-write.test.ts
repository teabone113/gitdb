import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import {
  type Backend,
  EXPECTED_FINAL,
  runBackendSwitch,
} from "../examples/backend-switching/round-trip.mjs"
import { ConfigError } from "../src/errors.js"
import type { GitHubConfig } from "../src/github/types.js"
import {
  defineTable,
  GitDb,
  type GitDbStore,
  GitHubPlaintextStore,
  NativeGitPlaintextStore,
  type NativeGitPlaintextStoreConfig,
  NativeGitPublicationRejectedError,
  NativeGitPublicationUncertainError,
  NativeGitRefConflictError,
  type SnapshotPolicy,
} from "../src/index.js"
import { runGit } from "../src/native-git/git-cli.js"
import { stringifyPlaintext } from "../src/storage/plaintext-codec.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { jsonSize, phase1VisibleSnapshotFiles } from "./visible-pages-reference.js"

const github = vi.hoisted(() => ({ remote: undefined as { octokit(): unknown } | undefined }))

vi.mock("@octokit/rest", () => ({
  Octokit: vi.fn(function MockOctokit() {
    if (github.remote === undefined) {
      throw new Error("no bare GitHub remote configured for this test")
    }
    return github.remote.octokit()
  }),
}))

const TeamTable = defineTable({
  columns: { id: "STRING", name: "STRING" },
  name: "teams",
  primaryKey: "id",
  row: z.object({ id: z.string(), name: z.string() }),
})

const PersonTable = defineTable({
  columns: { id: "STRING", name: "STRING", team_id: "STRING" },
  name: "people",
  primaryKey: "id",
  row: z.object({ id: z.string(), name: z.string(), team_id: z.string() }),
})

const TABLES = [TeamTable, PersonTable]
const JOIN_SQL =
  "SELECT p.id AS person, t.name AS team FROM people p JOIN teams t ON p.team_id = t.id ORDER BY p.id"
const NO_SNAPSHOTS: SnapshotPolicy = { mode: "interval", mutations: 1_000 }
const EVERY_MUTATION: SnapshotPolicy = { mode: "everyMutation" }
const UNRELATED_FILES = {
  "docs/notes.md": "# Shared notes\n",
  "gitdb/NOTICE": "owned by another tool\n",
  "gitdb/v1-archive/keep.json": '{"keep":true}\n',
} as const

type AdapterName = "rest" | "native"
type StoreFactory = () => GitDbStore
type StoreOptions = { readonly visibleSnapshotPageSizeBytes?: number }

const ADAPTERS: readonly AdapterName[] = ["rest", "native"]

describe("NativeGitPlaintextStore publication", { timeout: 120_000 }, () => {
  const cleanup: (() => Promise<void>)[] = []

  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    github.remote = undefined
    await Promise.all(cleanup.splice(0).map((dispose) => dispose()))
  })

  async function scratch(label: string): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), `gitdb-native-${label}-`))
    cleanup.push(() => rm(root, { force: true, recursive: true }))
    return root
  }

  async function bareRemote(): Promise<BareGitHubRemote> {
    const remote = await BareGitHubRemote.create()
    github.remote = remote
    cleanup.push(() => remote.dispose())
    return remote
  }

  async function emptyRemote(): Promise<BareGitHubRemote> {
    const remote = await BareGitHubRemote.createEmpty()
    cleanup.push(() => remote.dispose())
    return remote
  }

  async function cacheDir(): Promise<string> {
    return join(await scratch("cache"), "cache.git")
  }

  function restStore(remote: BareGitHubRemote, options: StoreOptions = {}): GitHubPlaintextStore {
    return new GitHubPlaintextStore(
      {
        branch: remote.branch,
        owner: remote.owner,
        prefix: "gitdb/v1",
        repo: remote.repo,
        token: "redacted-token",
      } satisfies GitHubConfig,
      options,
    )
  }

  function nativeStore(
    remote: BareGitHubRemote,
    cache: string,
    options: Partial<NativeGitPlaintextStoreConfig> = {},
  ): NativeGitPlaintextStore {
    return new NativeGitPlaintextStore({ cacheDir: cache, remote: remote.url, ...options })
  }

  /** A store factory per adapter; native reopens share one persistent cache. */
  async function storeFactory(
    adapter: AdapterName,
    remote: BareGitHubRemote,
    options: StoreOptions = {},
  ): Promise<StoreFactory> {
    if (adapter === "rest") {
      return () => restStore(remote, options)
    }
    const cache = await cacheDir()
    return () => nativeStore(remote, cache, options)
  }

  /** A git wrapper that logs invocations and replaces the first `push` with a scripted outcome. */
  async function scriptedGit(pushScript: string): Promise<{
    readonly binary: string
    pushes(): Promise<number>
  }> {
    const root = await scratch("git-wrap")
    const log = join(root, "calls.log")
    await writeFile(log, "")
    const realGit = `${(await runGit(["--exec-path"])).stdout.toString("utf8").trim()}/git`
    const binary = join(root, "git")
    await writeFile(
      binary,
      [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> '${log}'`,
        `REAL_GIT='${realGit}'`,
        `MARK='${join(root, "scripted")}'`,
        'for arg in "$@"; do',
        '  if [ "$arg" = "push" ] && [ ! -e "$MARK" ]; then',
        '    touch "$MARK"',
        pushScript,
        "  fi",
        "done",
        'exec "$REAL_GIT" "$@"',
        "",
      ].join("\n"),
    )
    await chmod(binary, 0o755)
    return {
      binary,
      pushes: async () =>
        (await readFile(log, "utf8")).split("\n").filter((line) => / push /.test(` ${line} `))
          .length,
    }
  }

  describe("shared behavior with GitHubPlaintextStore", () => {
    it("initializes schema on a nonempty ref and round-trips CRUD after reopen", async () => {
      const results: Record<string, unknown> = {}
      for (const adapter of ADAPTERS) {
        // Given: a ref that already holds unrelated files but no database.
        const remote = await bareRemote()
        await remote.commitFiles(UNRELATED_FILES, "unrelated content")
        const store = await storeFactory(adapter, remote)

        // When: the schema is initialized and rows are created, updated, upserted and deleted.
        const db = await GitDb.open({
          snapshotPolicy: EVERY_MUTATION,
          store: store(),
          syncSchema: true,
          tables: TABLES,
        })
        await db.table(TeamTable).insertMany([
          { id: "t1", name: "Storage" },
          { id: "t2", name: "Runtime" },
        ])
        await db.table(PersonTable).insert({ id: "p1", name: "Lin", team_id: "t1" })
        await db.table(PersonTable).insertMany([
          { id: "p2", name: "Mara", team_id: "t2" },
          { id: "p3", name: "Oskar", team_id: "t1" },
        ])
        await db.execute("UPDATE people SET name = 'Lin Q' WHERE id = 'p1'")
        await db.table(PersonTable).upsertMany([
          { id: "p2", name: "Mara", team_id: "t1" },
          { id: "p4", name: "Quill", team_id: "t2" },
        ])
        await expect(db.table(PersonTable).deleteWhere({ id: "p3" })).resolves.toBe(1)

        // Then: a fresh store instance (and schema sync on reopen) sees the committed rows.
        const reopened = await GitDb.open({ store: store(), syncSchema: true, tables: TABLES })
        const state = await committedState(reopened)
        expect(state.people, adapter).toEqual([
          { id: "p1", name: "Lin Q", team_id: "t1" },
          { id: "p2", name: "Mara", team_id: "t1" },
          { id: "p4", name: "Quill", team_id: "t2" },
        ])
        expect(state.join, adapter).toEqual([
          { person: "p1", team: "Storage" },
          { person: "p2", team: "Storage" },
          { person: "p4", team: "Runtime" },
        ])
        // Then: unrelated tree entries and the original README survive every write.
        for (const [path, content] of Object.entries(UNRELATED_FILES)) {
          await expect(remote.fileAt(path), `${adapter} ${path}`).resolves.toBe(content)
        }
        await expect(remote.fileAt("README.md")).resolves.toBe("# GitDB fixture\n")
        results[adapter] = { history: await historyPaths(remote), state }
      }
      // Then: both adapters publish the same commits touching the same paths.
      expect(results["native"]).toEqual(results["rest"])
    })

    it("publishes a multi-statement transaction as one manifest and journal commit", async () => {
      const results: Record<string, unknown> = {}
      for (const adapter of ADAPTERS) {
        // Given: a database with a committed schema and one row.
        const remote = await bareRemote()
        const store = await storeFactory(adapter, remote)
        const db = await GitDb.open({
          snapshotPolicy: NO_SNAPSHOTS,
          store: store(),
          syncSchema: true,
          tables: TABLES,
        })
        await db.table(TeamTable).insert({ id: "t1", name: "Storage" })
        const before = await remote.head()
        const manifestBefore = await manifestAt(remote)

        // When: one transaction runs three statements.
        await db.transaction(async (tx) => {
          await tx.execute("INSERT INTO teams VALUES ('t2', 'Runtime')")
          await tx.execute("INSERT INTO people VALUES ('p1', 'Lin', 't2')")
          await tx.execute("UPDATE teams SET name = 'Storage 2' WHERE id = 't1'")
        })

        // Then: exactly one commit carries all three journal segments and the manifest.
        const history = await remote.history()
        const index = history.findIndex((entry) => entry.sha === before)
        expect(index, adapter).toBe(1)
        const manifest = await manifestAt(remote)
        const added = manifest.logSegments.slice(manifestBefore.logSegments.length)
        expect(manifest.sequence).toBe(manifestBefore.sequence + 3)
        expect(added).toHaveLength(3)
        expect([...(history[0]?.paths ?? [])].sort()).toEqual(
          ["gitdb/v1/manifest.json", ...added.map((id) => `gitdb/v1/log/${id}.json`)].sort(),
        )

        // When: a later transaction fails after executing a statement.
        const head = await remote.head()
        await expect(
          db.transaction(async (tx) => {
            await tx.execute("INSERT INTO teams VALUES ('t9', 'Never')")
            throw new Error("abort transaction")
          }),
        ).rejects.toThrow("abort transaction")

        // Then: nothing is published and both the open and reopened state are unchanged.
        await expect(remote.head()).resolves.toBe(head)
        await expect(db.query("SELECT id FROM teams WHERE id = 't9'")).resolves.toEqual([])
        const state = await committedState(await GitDb.open({ store: store() }))
        expect(state.teams).toEqual([
          { id: "t1", name: "Storage 2" },
          { id: "t2", name: "Runtime" },
        ])
        expect(state.join).toEqual([{ person: "p1", team: "Runtime" }])
        results[adapter] = { history: await historyPaths(remote), state }
      }
      expect(results["native"]).toEqual(results["rest"])
    })

    it("returns the same rows, filters, joins and transaction results", async () => {
      const results: Record<string, unknown> = {}
      for (const adapter of ADAPTERS) {
        // Given: one adapter serves every phase of the backend-switching scenario.
        const remote = await bareRemote()
        await remote.commitFiles(UNRELATED_FILES, "unrelated content")
        const store = await storeFactory(adapter, remote)

        // When: inserts, upserts, deletes, transactions and a rollback run and reopen.
        const result = await runBackendSwitch({
          gitdb: { defineTable, GitDb },
          openStore: () => store(),
          snapshotPolicy: { mode: "interval", mutations: 3 },
        })

        // Then: operation results and every reopened state match the expected values.
        expect(result.finalState, adapter).toEqual(EXPECTED_FINAL)
        results[adapter] = { history: await historyPaths(remote), result }
      }
      // Then: both adapters return the same results and publish the same commits.
      expect(results["native"]).toEqual(results["rest"])
    })

    it.each([
      { expectedSnapshot: 7, name: "every mutation", policy: EVERY_MUTATION },
      // Commits land at sequences 1, 2, 4, 5, 6 and 7; every second sequence snapshots.
      { expectedSnapshot: 6, name: "interval 2", policy: { mode: "interval", mutations: 2 } },
      { expectedSnapshot: null, name: "interval 1000", policy: NO_SNAPSHOTS },
    ] satisfies readonly {
      readonly expectedSnapshot: number | null
      readonly name: string
      readonly policy: SnapshotPolicy
    }[])("keeps the $name snapshot cadence and layout", async ({ expectedSnapshot, policy }) => {
      const results: Record<string, unknown> = {}
      for (const adapter of ADAPTERS) {
        // Given: equal small page sizes so visible snapshots span several pages.
        const remote = await bareRemote()
        await remote.commitFiles(UNRELATED_FILES, "unrelated content")
        const store = await storeFactory(adapter, remote, { visibleSnapshotPageSizeBytes: 64 })

        // When: the same workload runs under the snapshot policy.
        const db = await GitDb.open({ snapshotPolicy: policy, store: store() })
        await seedWorkload(db)

        // Then: the visible snapshot checkpoint follows the configured cadence.
        const checkpoint = await remote.fileAt("gitdb/v1/snapshot.json")
        expect(checkpoint === null ? null : JSON.parse(checkpoint).sequence, adapter).toBe(
          expectedSnapshot,
        )
        if (expectedSnapshot !== null) {
          const pages = JSON.parse((await remote.fileAt("gitdb/v1/people/pages.json")) ?? "{}")
          expect(pages.pages.length, adapter).toBeGreaterThan(1)
        }
        // Then: reopen returns the full state, and unrelated files survive snapshot writes.
        const state = await committedState(await GitDb.open({ store: store() }))
        expect(state.join).toEqual([
          { person: "p1", team: "Storage" },
          { person: "p2", team: "Runtime" },
          { person: "p3", team: "Storage" },
        ])
        for (const [path, content] of Object.entries(UNRELATED_FILES)) {
          await expect(remote.fileAt(path)).resolves.toBe(content)
        }
        results[adapter] = {
          history: await historyPaths(remote),
          paths: await remote.paths(),
          snapshot: await store().readVisibleSnapshot?.(),
          state,
        }
      }
      // Then: native Git publishes the same files, commits and snapshot content as REST.
      expect(results["native"]).toEqual(results["rest"])
    })

    it("publishes Phase 1 page bytes for multibyte and escaped rows at an exact-fit budget", async () => {
      // Given: people whose names need multibyte UTF-8, escapes and control characters.
      const people = [
        { id: "p1", name: "Zoë 日本 🚀", team_id: "t1" },
        // Double quotes are left out: the table API already drops them before encoding.
        { id: "p2", name: "back \\ slash", team_id: "t2" },
        { id: "p3", name: "line\nbreak\ttab \u0001", team_id: "t1" },
        { id: "p4", name: "separators \u2028\u2029 👩‍💻", team_id: "t2" },
        { id: "p5", name: "plain", team_id: "t1" },
      ]
      const write = async (store: GitDbStore) => {
        const db = await GitDb.open({ snapshotPolicy: EVERY_MUTATION, store })
        await db.createTable(PersonTable)
        await db.table(PersonTable).insertMany(people)
      }
      // Given: a page budget equal to the encoded size of the first three snapshot rows.
      const probe = await bareRemote()
      const probeStore = await storeFactory("rest", probe)
      await write(probeStore())
      const probeRows = (await probeStore().readVisibleSnapshot?.())?.tables.find(
        (table) => table.name === "people",
      )?.rows
      const budget = jsonSize(probeRows?.slice(0, 3))

      const results: Record<string, unknown> = {}
      for (const adapter of ADAPTERS) {
        const remote = await bareRemote()
        const store = await storeFactory(adapter, remote, { visibleSnapshotPageSizeBytes: budget })

        // When: the same rows are written with the same snapshot settings.
        await write(store())

        // Then: every published snapshot file has the Phase 1 encoder's path and bytes.
        const snapshot = await store().readVisibleSnapshot?.()
        if (snapshot === null || snapshot === undefined) {
          return fail()
        }
        const expected = phase1VisibleSnapshotFiles(snapshot, budget)
        for (const file of expected) {
          await expect(remote.fileAt(`gitdb/v1/${file.path}`), file.path).resolves.toBe(
            stringifyPlaintext(file.value),
          )
        }
        // Then: the first page is an exact fit and reopen returns every row in order.
        const firstPage = (await remote.fileAt("gitdb/v1/people/pages/000000.json")) ?? fail()
        expect(Buffer.byteLength(firstPage, "utf8"), adapter).toBe(budget)
        const reopened = await GitDb.open({ store: store() })
        expect(await reopened.table(PersonTable).select(), adapter).toEqual(people)
        results[adapter] = { paths: await remote.paths(), snapshot }
      }
      // Then: native Git and REST publish identical snapshot files.
      expect(results["native"]).toEqual(results["rest"])
    })
  })

  it.each([
    { name: "visible snapshot", policy: EVERY_MUTATION, replay: false },
    { name: "journal replay", policy: NO_SNAPSHOTS, replay: true },
  ] satisfies readonly {
    readonly name: string
    readonly policy: SnapshotPolicy
    readonly replay: boolean
  }[])("switches REST, native Git, REST on one ref from a REST $name fixture", async ({
    policy,
    replay,
  }) => {
    // Given: a REST-only run of the backend-switching scenario as the reference.
    const reference = await bareRemote()
    const restOnly = await storeFactory("rest", reference)
    await runBackendSwitch({
      gitdb: { defineTable, GitDb },
      openStore: restOnly,
      snapshotPolicy: policy,
    })
    const expected = {
      history: await historyPaths(reference),
      paths: await reference.paths(),
      snapshot: await restOnly().readVisibleSnapshot?.(),
    }

    // When: the same scenario switches stores on one ref (REST, native, REST) with
    // REST producing the fixture and one native cache reused across native phases.
    const remote = await bareRemote()
    const opened: {
      readonly backend: Backend
      readonly readMutations: { mock: { calls: unknown[] } }
    }[] = []
    const factories = {
      native: await storeFactory("native", remote),
      rest: await storeFactory("rest", remote),
    }
    const result = await runBackendSwitch({
      gitdb: { defineTable, GitDb },
      openStore: (backend) => {
        const store = factories[backend]()
        opened.push({ backend, readMutations: vi.spyOn(store, "readMutations") })
        return store
      },
      snapshotPolicy: policy,
    })

    // Then: every phase observed the previous writer's state and the final state matches.
    expect(result.phases.map((phase) => phase.backend)).toEqual(["rest", "native", "rest"])
    expect(result.finalState).toEqual(EXPECTED_FINAL)
    // Then: the native reopen of the REST fixture, and the REST reopen of native writes,
    // read through the snapshot or replay the journal according to the fixture.
    const [, nativeReopen, restReopen] = opened
    expect(nativeReopen?.backend).toBe("native")
    expect(restReopen?.backend).toBe("rest")
    for (const reopen of [nativeReopen, restReopen]) {
      expect(reopen?.readMutations.mock.calls.length).toBe(replay ? 1 : 0)
    }
    // Then: the journal holds every mutation once, and the snapshot is fresh or absent.
    const manifest = (await restStore(remote).readManifest()) ?? fail()
    await expect(restStore(remote).readMutations(manifest.logSegments)).resolves.toHaveLength(
      manifest.sequence,
    )
    const checkpoint = await remote.fileAt("gitdb/v1/snapshot.json")
    expect(checkpoint === null ? null : JSON.parse(checkpoint).sequence).toBe(
      replay ? null : manifest.sequence,
    )
    // Then: switching publishes the same commits, files and snapshot as REST alone.
    expect({
      history: await historyPaths(remote),
      paths: await remote.paths(),
      snapshot: await restStore(remote).readVisibleSnapshot(),
    }).toEqual(expected)
  })

  it("initializes and reopens a database on an absent ref", async () => {
    // Given: a bare remote whose database branch does not exist.
    const remote = await emptyRemote()
    const store = nativeStore(remote, await cacheDir())

    // When: the schema is initialized and a row is written.
    const db = await GitDb.open({ store, syncSchema: true, tables: TABLES })
    await db.table(TeamTable).insert({ id: "t1", name: "Storage" })

    // Then: the branch is created from a root commit holding only database files.
    const history = await remote.history()
    expect(history.at(-1)?.paths).toEqual(["gitdb/v1/manifest.json"])
    expect((await remote.paths()).every((path) => path.startsWith("gitdb/v1/"))).toBe(true)
    // Then: a cold cache reopens the committed rows.
    const reopened = await GitDb.open({ store: nativeStore(remote, await cacheDir()) })
    await expect(reopened.table(TeamTable).select()).resolves.toEqual([
      { id: "t1", name: "Storage" },
    ])
  })

  it("rejects publication after a real ref advance without overwriting it", async () => {
    // Given: native Git opens the database, then REST publishes from another runtime.
    const remote = await bareRemote()
    await seedWorkload(
      await GitDb.open({ snapshotPolicy: EVERY_MUTATION, store: restStore(remote) }),
    )
    const cache = await cacheDir()
    const native = await GitDb.open({
      snapshotPolicy: NO_SNAPSHOTS,
      store: nativeStore(remote, cache),
    })
    const other = await GitDb.open({ snapshotPolicy: EVERY_MUTATION, store: restStore(remote) })
    await other.table(PersonTable).insert({ id: "p-rest", name: "Other", team_id: "t1" })
    const advanced = await remote.head()

    // When/Then: the native write and transaction are rejected as ref conflicts.
    await expect(
      native.table(PersonTable).insert({ id: "p-native", name: "Late", team_id: "t1" }),
    ).rejects.toBeInstanceOf(NativeGitRefConflictError)
    await expect(
      native.transaction(async (tx) => {
        await tx.execute("INSERT INTO people VALUES ('p-native-2', 'Late', 't1')")
      }),
    ).rejects.toBeInstanceOf(NativeGitRefConflictError)

    // Then: the other publication is intact and the rejected rows were not committed.
    await expect(remote.head()).resolves.toBe(advanced)
    await expect(native.query("SELECT id FROM people WHERE id LIKE 'p-native%'")).resolves.toEqual(
      [],
    )
    const state = await committedState(await GitDb.open({ store: restStore(remote) }))
    expect(state.people.map((row) => row.id)).toEqual(["p-rest", "p1", "p2", "p3"])

    // When: native Git reopens on the advanced ref.
    const reopened = await GitDb.open({ store: nativeStore(remote, cache) })
    await reopened.table(PersonTable).insert({ id: "p-native", name: "Retry", team_id: "t1" })

    // Then: the new write builds on the other publication.
    const after = await committedState(await GitDb.open({ store: restStore(remote) }))
    expect(after.people.map((row) => row.id)).toEqual(["p-native", "p-rest", "p1", "p2", "p3"])
  })

  it("rejects a stale native writer after another native writer advances the ref", async () => {
    // Given: two native stores with separate caches open the same database.
    const remote = await emptyRemote()
    const first = await GitDb.open({
      store: nativeStore(remote, await cacheDir()),
      syncSchema: true,
      tables: TABLES,
    })
    const second = await GitDb.open({ store: nativeStore(remote, await cacheDir()) })

    // When: the first writer publishes, then the second publishes from its older base.
    await first.table(TeamTable).insert({ id: "t1", name: "First" })
    const advanced = await remote.head()
    await expect(second.table(TeamTable).insert({ id: "t2", name: "Second" })).rejects.toThrow(
      NativeGitRefConflictError,
    )

    // Then: the first writer's commit remains the ref head with only its row.
    await expect(remote.head()).resolves.toBe(advanced)
    const reopened = await GitDb.open({ store: nativeStore(remote, await cacheDir()) })
    await expect(reopened.table(TeamTable).select()).resolves.toEqual([{ id: "t1", name: "First" }])
  })

  it("compares the expected manifest sequence at the candidate base commit", async () => {
    // Given: a native database at manifest sequence 2.
    const remote = await emptyRemote()
    const store = nativeStore(remote, await cacheDir())
    const db = await GitDb.open({ store, syncSchema: true, tables: TABLES })
    const head = await remote.head()
    const manifest = await store.readManifest()
    expect(manifest?.sequence).toBe(2)

    // When/Then: a batch expecting another sequence is rejected before any push.
    await expect(
      store.commitBatch({
        compareAndSwap: { expectedSequence: 1 },
        manifest: { ...(manifest ?? fail()), sequence: 3 },
        mutations: [{ at: new Date().toISOString(), sequence: 3, sql: "DELETE FROM teams" }],
      }),
    ).rejects.toThrow("manifest compare-and-swap failed: expected sequence 1, got 2")
    await expect(remote.head()).resolves.toBe(head)
    await expect(db.query("SELECT * FROM teams")).resolves.toEqual([])
  })

  it("surfaces an uncertain push once and never overwrites the landed commit", async () => {
    // Given: a git wrapper whose push lands on the remote but then reports a transport failure.
    const remote = await emptyRemote()
    const cache = await cacheDir()
    await GitDb.open({ store: nativeStore(remote, cache), syncSchema: true, tables: TABLES })
    const git = await scriptedGit(
      '    "$REAL_GIT" "$@" > /dev/null 2>&1; echo "fatal: the remote end hung up unexpectedly" >&2; exit 128',
    )
    const db = await GitDb.open({ store: nativeStore(remote, cache, { gitBinary: git.binary }) })
    const before = await remote.head()

    // When/Then: the write fails as uncertain after exactly one push attempt.
    await expect(db.table(TeamTable).insert({ id: "t1", name: "Landed" })).rejects.toBeInstanceOf(
      NativeGitPublicationUncertainError,
    )
    expect(await git.pushes()).toBe(1)
    const landed = await remote.head()
    expect(landed).not.toBe(before)

    // When/Then: the next write is conditioned on the old base and is rejected, not forced.
    await expect(db.table(TeamTable).insert({ id: "t2", name: "Next" })).rejects.toBeInstanceOf(
      NativeGitRefConflictError,
    )
    await expect(remote.head()).resolves.toBe(landed)
    // Then: reopening observes the landed row exactly once.
    const reopened = await GitDb.open({ store: nativeStore(remote, cache) })
    await expect(reopened.table(TeamTable).select()).resolves.toEqual([
      { id: "t1", name: "Landed" },
    ])
  })

  it("surfaces an uncertain push that did not land and leaves the ref unchanged", async () => {
    // Given: a git wrapper whose push fails before reaching the remote.
    const remote = await emptyRemote()
    const cache = await cacheDir()
    await GitDb.open({ store: nativeStore(remote, cache), syncSchema: true, tables: TABLES })
    const git = await scriptedGit('    echo "fatal: unable to connect" >&2; exit 128')
    const db = await GitDb.open({ store: nativeStore(remote, cache, { gitBinary: git.binary }) })
    const before = await remote.head()

    // When/Then: the outcome is uncertain, the ref did not move and the row is not visible.
    await expect(db.table(TeamTable).insert({ id: "t1", name: "Lost" })).rejects.toThrow(
      NativeGitPublicationUncertainError,
    )
    expect(await git.pushes()).toBe(1)
    await expect(remote.head()).resolves.toBe(before)
    await expect(db.query("SELECT * FROM teams")).resolves.toEqual([])
  })

  it("surfaces a remote-declined update as a rejection, not a conflict", async () => {
    // Given: a remote whose pre-receive hook declines every update.
    const remote = await emptyRemote()
    const cache = await cacheDir()
    await GitDb.open({ store: nativeStore(remote, cache), syncSchema: true, tables: TABLES })
    const hook = join(remote.gitDir, "hooks", "pre-receive")
    await writeFile(hook, "#!/bin/sh\necho 'database is frozen' >&2\nexit 1\n")
    await chmod(hook, 0o755)
    const db = await GitDb.open({ store: nativeStore(remote, cache) })
    const before = await remote.head()

    // When/Then: the write is rejected and the ref is unchanged.
    const failure = db.table(TeamTable).insert({ id: "t1", name: "Frozen" })
    await expect(failure).rejects.toBeInstanceOf(NativeGitPublicationRejectedError)
    await expect(failure).rejects.not.toBeInstanceOf(NativeGitRefConflictError)
    await expect(remote.head()).resolves.toBe(before)
  })

  it("resolves a confirmed write when local tracking-ref bookkeeping fails", async () => {
    // Given: a git wrapper whose post-push tracking-ref update fails, while push succeeds on the remote.
    const remote = await emptyRemote()
    const cache = await cacheDir()
    await GitDb.open({ store: nativeStore(remote, cache), syncSchema: true, tables: TABLES })
    const root = await scratch("git-update-ref")
    const log = join(root, "update-ref.log")
    await writeFile(log, "")
    const realGit = `${(await runGit(["--exec-path"])).stdout.toString("utf8").trim()}/git`
    const binary = join(root, "git")
    await writeFile(
      binary,
      [
        "#!/bin/sh",
        'case " $* " in',
        `  *' update-ref refs/gitdb/local/'*'/tracking/'*) printf '%s\\n' "$*" >> '${log}'; echo "fatal: cannot lock ref" >&2; exit 128 ;;`,
        "esac",
        `exec '${realGit}' "$@"`,
        "",
      ].join("\n"),
    )
    await chmod(binary, 0o755)
    const db = await GitDb.open({
      snapshotPolicy: NO_SNAPSHOTS,
      store: nativeStore(remote, cache, { gitBinary: binary }),
    })

    // When: two public API writes run, each after a confirmed push.
    await expect(db.table(TeamTable).insert({ id: "t1", name: "First" })).resolves.toEqual({
      inserted: 1,
    })
    const afterFirst = await remote.head()
    await expect(db.table(TeamTable).select()).resolves.toEqual([{ id: "t1", name: "First" }])
    await db.table(TeamTable).insert({ id: "t2", name: "Second" })

    // Then: the bookkeeping fault was injected, and the second write built on the first.
    const failures = (await readFile(log, "utf8")).split("\n").filter((line) => line !== "")
    expect(failures.length).toBeGreaterThanOrEqual(2)
    const head = await remote.head()
    expect(head).not.toBe(afterFirst)
    const parent = await runGit(["--git-dir", remote.gitDir, "rev-parse", `${head}^`])
    expect(parent.stdout.toString("utf8").trim()).toBe(afterFirst)
    const expected = [
      { id: "t1", name: "First" },
      { id: "t2", name: "Second" },
    ]
    expect([...(await db.table(TeamTable).select())].sort(byId)).toEqual(expected)

    // Then: both the warm cache (with a stale tracking ref) and a cold cache read remote truth.
    for (const reopenCache of [cache, await cacheDir()]) {
      const reopened = await GitDb.open({ store: nativeStore(remote, reopenCache) })
      expect([...(await reopened.table(TeamTable).select())].sort(byId)).toEqual(expected)
    }
  })

  it("rejects a sync write without pushing when the local ref guard cannot be prepared", async () => {
    // Given: a committed database and a git wrapper whose guard transaction
    // (`update-ref --stdin`) fails with a generic error while plain ref updates work.
    const remote = await emptyRemote()
    const cache = await cacheDir()
    const seeded = await GitDb.open({
      snapshotPolicy: NO_SNAPSHOTS,
      store: nativeStore(remote, cache),
      syncSchema: true,
      tables: TABLES,
    })
    await seeded.table(TeamTable).insert({ id: "t1", name: "Committed" })
    const before = await remote.head()
    const root = await scratch("git-guard")
    const log = join(root, "calls.log")
    await writeFile(log, "")
    const realGit = `${(await runGit(["--exec-path"])).stdout.toString("utf8").trim()}/git`
    const binary = join(root, "git")
    await writeFile(
      binary,
      [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> '${log}'`,
        'case " $* " in',
        `  *' update-ref --stdin '*) echo "fatal: simulated ref transaction failure" >&2; exit 128 ;;`,
        "esac",
        `exec '${realGit}' "$@"`,
        "",
      ].join("\n"),
    )
    await chmod(binary, 0o755)
    const db = await GitDb.open({
      snapshotPolicy: NO_SNAPSHOTS,
      store: nativeStore(remote, cache, { gitBinary: binary }),
    })
    // And: plain ref updates through the same wrapper still succeed.
    await runGit(["--git-dir", cache, "update-ref", "refs/gitdb/probe", before], {
      gitBinary: binary,
    })
    await runGit(["--git-dir", cache, "update-ref", "-d", "refs/gitdb/probe"], {
      gitBinary: binary,
    })

    // When: a public API write is published.
    const failure = db.table(TeamTable).insert({ id: "t2", name: "Unguarded" })

    // Then: it fails closed with the lock cause, nothing is pushed and the remote is unchanged.
    await expect(failure).rejects.toThrow(/could not be locked.*nothing was published/)
    await expect(failure).rejects.toThrow("simulated ref transaction failure")
    const calls = (await readFile(log, "utf8")).split("\n")
    expect(calls.some((line) => line.includes("update-ref --stdin"))).toBe(true)
    expect(calls.filter((line) => / push /.test(` ${line} `))).toEqual([])
    await expect(remote.head()).resolves.toBe(before)
    const reopened = await GitDb.open({ store: nativeStore(remote, await cacheDir()) })
    await expect(reopened.table(TeamTable).select()).resolves.toEqual([
      { id: "t1", name: "Committed" },
    ])
  })

  it.each([
    {
      blocking: { gitdb: "a file where the database directory belongs\n" },
      name: "an existing ancestor blob",
    },
    {
      blocking: { "gitdb/v1/manifest.json/keep.txt": "a populated directory at the manifest\n" },
      name: "a populated subtree at a target file",
    },
  ])("rejects publication over $name and leaves the remote unchanged", async ({ blocking }) => {
    // Given: a bare remote whose tree collides with the database layout.
    const remote = await bareRemote()
    await remote.commitFiles(blocking, "conflicting content")
    const head = await remote.head()
    const paths = await remote.paths()

    // When/Then: schema initialization through the public API is rejected.
    await expect(
      GitDb.open({
        store: nativeStore(remote, await cacheDir()),
        syncSchema: true,
        tables: TABLES,
      }),
    ).rejects.toThrow("without replacing unrelated content")

    // Then: the remote head, tree paths and conflicting file are unchanged.
    await expect(remote.head()).resolves.toBe(head)
    await expect(remote.paths()).resolves.toEqual(paths)
    for (const [path, content] of Object.entries(blocking)) {
      await expect(remote.fileAt(path)).resolves.toBe(content)
    }
  })

  it("preserves database blob bytes when the cache has a clean filter", async () => {
    const remote = await bareRemote()
    const cache = await cacheDir()
    await runGit(["init", "--bare", "--quiet", cache])
    await runGit([
      "--git-dir",
      cache,
      "config",
      "filter.gitdb-test.clean",
      "sed s/Storage/Filtered/g",
    ])
    await writeFile(join(cache, "info", "attributes"), "blob-* filter=gitdb-test\n")

    const db = await GitDb.open({
      store: nativeStore(remote, cache),
      syncSchema: true,
      tables: TABLES,
    })
    await db.table(TeamTable).insert({ id: "t1", name: "Storage" })

    const expected = [{ id: "t1", name: "Storage" }]
    const viaRest = await GitDb.open({ store: restStore(remote) })
    const viaNative = await GitDb.open({ store: nativeStore(remote, cache) })
    await expect(viaRest.table(TeamTable).select()).resolves.toEqual(expected)
    await expect(viaNative.table(TeamTable).select()).resolves.toEqual(expected)
    expect(await remote.fileAt("gitdb/v1/teams/pages/000000.json")).toContain('"Storage"')
  })

  it("publishes to a nested branch with a configured identity", async () => {
    // Given: a database branch with slashes and an explicit commit identity.
    const remote = await BareGitHubRemote.createEmpty("db/prod")
    cleanup.push(() => remote.dispose())
    const store = nativeStore(remote, await cacheDir(), {
      branch: "db/prod",
      identity: { email: "writer@gitdb.invalid", name: "GitDB Writer" },
      prefix: "data/gitdb",
    })

    // When: the schema is initialized.
    await GitDb.open({ store, syncSchema: true, tables: [TeamTable] })

    // Then: commits land on that branch under the prefix with the configured identity.
    await expect(remote.paths()).resolves.toEqual(
      expect.arrayContaining(["data/gitdb/manifest.json"]),
    )
    const author = await runGit([
      "--git-dir",
      remote.gitDir,
      "log",
      "-1",
      "--format=%an <%ae>|%cn <%ce>",
      "refs/heads/db/prod",
    ])
    expect(author.stdout.toString("utf8").trim()).toBe(
      "GitDB Writer <writer@gitdb.invalid>|GitDB Writer <writer@gitdb.invalid>",
    )
  })

  it.each([
    { config: { branch: "-delete" }, name: "option-like branch" },
    { config: { branch: "a..b" }, name: "branch with .." },
    { config: { branch: "has space" }, name: "branch with space" },
    { config: { branch: "x.lock" }, name: "branch ending .lock" },
    { config: { branch: "a/.hidden" }, name: "branch component starting ." },
    { config: { branch: "main@{1}" }, name: "branch with @{" },
    { config: { branch: "" }, name: "empty branch" },
    { config: { remote: "--upload-pack=touch /tmp/gitdb-pwned" }, name: "option-like remote" },
    { config: { remote: "ext::sh -c touch% /tmp/gitdb-pwned" }, name: "remote-helper remote" },
    { config: { remote: "file:///tmp/a\nb" }, name: "remote with newline" },
    { config: { remote: " " }, name: "blank remote" },
    { config: { prefix: "../escape" }, name: "prefix with .." },
    { config: { prefix: "/absolute" }, name: "absolute prefix" },
    { config: { prefix: "a//b" }, name: "prefix with empty component" },
    { config: { prefix: ".git/hooks" }, name: "prefix inside .git" },
    { config: { prefix: ":(glob)*" }, name: "pathspec magic prefix" },
    { config: { gitBinary: "" }, name: "empty git binary" },
    { config: { cacheDir: "" }, name: "empty cacheDir" },
    { config: { identity: { email: "a@b>", name: "x" } }, name: "identity with >" },
    { config: { visibleSnapshotPageSizeBytes: 0 }, name: "zero page size" },
  ] satisfies readonly {
    readonly config: Partial<NativeGitPlaintextStoreConfig>
    readonly name: string
  }[])("rejects $name at construction", ({ config }) => {
    expect(
      () =>
        new NativeGitPlaintextStore({
          cacheDir: "/tmp/gitdb-unused-cache",
          remote: "file:///tmp/gitdb-unused-remote",
          ...config,
        }),
    ).toThrow(ConfigError)
  })
})

async function seedWorkload(db: GitDb): Promise<void> {
  await db.createTable(TeamTable)
  await db.createTable(PersonTable)
  await db.table(TeamTable).insertMany([
    { id: "t1", name: "Storage" },
    { id: "t2", name: "Runtime" },
  ])
  await db.table(PersonTable).insert({ id: "p1", name: "Lin", team_id: "t1" })
  await db.table(PersonTable).insert({ id: "p2", name: "Mara", team_id: "t2" })
  await db.table(PersonTable).insert({ id: "p3", name: "Oskar", team_id: "t1" })
}

async function committedState(db: GitDb) {
  return {
    join: await db.query(JOIN_SQL),
    people: [...(await db.table(PersonTable).select())].sort((a, b) => byId(a, b)),
    teams: [...(await db.table(TeamTable).select())].sort((a, b) => byId(a, b)),
  }
}

async function manifestAt(
  remote: BareGitHubRemote,
): Promise<{ readonly logSegments: readonly string[]; readonly sequence: number }> {
  return JSON.parse((await remote.fileAt("gitdb/v1/manifest.json")) ?? fail())
}

/** Changed paths per commit, oldest first; commit IDs differ across adapters. */
async function historyPaths(remote: BareGitHubRemote): Promise<readonly (readonly string[])[]> {
  return (await remote.history()).map((entry) => [...entry.paths].sort()).reverse()
}

function byId(a: { readonly id: string }, b: { readonly id: string }): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

function fail(): never {
  throw new Error("expected value to be present")
}
