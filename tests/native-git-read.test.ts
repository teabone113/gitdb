import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { defineTable, GitDb } from "../src/gitdb/index.js"
import { GitHubPlaintextStore } from "../src/github/github-plaintext-store.js"
import type { GitHubConfig } from "../src/github/types.js"
import { runGit } from "../src/native-git/git-cli.js"
import { NativeGitPlaintextStore } from "../src/native-git/native-git-plaintext-store.js"
import type { SnapshotPolicy } from "../src/sql/engine.js"
import type { GitDbStore } from "../src/storage/store.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"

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

const JOIN_SQL =
  "SELECT p.id AS person, t.name AS team FROM people p JOIN teams t ON p.team_id = t.id ORDER BY p.id"

const NO_SNAPSHOTS: SnapshotPolicy = { mode: "interval", mutations: 1_000 }
const EVERY_MUTATION: SnapshotPolicy = { mode: "everyMutation" }

describe("NativeGitPlaintextStore read path", { timeout: 60_000 }, () => {
  const cleanup: (() => Promise<void>)[] = []

  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    github.remote = undefined
    await Promise.all(cleanup.splice(0).map((dispose) => dispose()))
  })

  async function bareRemote(): Promise<BareGitHubRemote> {
    const remote = await BareGitHubRemote.create()
    github.remote = remote
    cleanup.push(() => remote.dispose())
    return remote
  }

  async function cacheDir(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "gitdb-native-cache-"))
    cleanup.push(() => rm(root, { force: true, recursive: true }))
    return join(root, "cache.git")
  }

  function restStore(remote: BareGitHubRemote): GitHubPlaintextStore {
    return new GitHubPlaintextStore({
      branch: remote.branch,
      owner: remote.owner,
      prefix: "gitdb/v1",
      repo: remote.repo,
      token: "redacted-token",
    } satisfies GitHubConfig)
  }

  function nativeStore(remote: BareGitHubRemote, cache: string): NativeGitPlaintextStore {
    return new NativeGitPlaintextStore({ cacheDir: cache, remote: remote.url })
  }

  it.each([
    { expectReplay: true, name: "journal replay", policy: NO_SNAPSHOTS },
    { expectReplay: false, name: "matching visible snapshot", policy: EVERY_MUTATION },
    // Seven mutations with a snapshot every second one leave a stale snapshot at sequence 4.
    {
      expectReplay: true,
      name: "stale visible snapshot",
      policy: { mode: "interval", mutations: 2 },
    },
  ] satisfies readonly {
    readonly expectReplay: boolean
    readonly name: string
    readonly policy: SnapshotPolicy
  }[])("opens a REST-written database through $name", async ({ expectReplay, policy }) => {
    // Given: GitHubPlaintextStore writes a database to a bare Git remote.
    const remote = await bareRemote()
    await seedDatabase(restStore(remote), policy)
    const native = nativeStore(remote, await cacheDir())
    const readMutations = vi.spyOn(native, "readMutations")

    // When: both adapters open the database through the ordinary API.
    const viaRest = await committedState(restStore(remote))
    const viaNative = await committedState(native)

    // Then: the native adapter returns the same schema, rows and join.
    expect(viaNative).toEqual(viaRest)
    expect(viaNative.join).toEqual([
      { person: "p1", team: "Storage" },
      { person: "p2", team: "Runtime" },
      { person: "p3", team: "Storage" },
    ])
    expect(viaNative.columns).toEqual({
      people: ["id", "name", "team_id"],
      teams: ["id", "name"],
    })
    // Then: replay follows the same snapshot freshness rule as the REST adapter.
    expect(readMutations).toHaveBeenCalledTimes(expectReplay ? 1 : 0)
    if (expectReplay) {
      const manifest = await native.readManifest()
      expect(readMutations).toHaveBeenCalledWith(manifest?.logSegments)
    }
    await expect(native.readVisibleSnapshot()).resolves.toEqual(
      await restStore(remote).readVisibleSnapshot(),
    )
  })

  it("cold opens and warm reopens from a persistent bare cache without a checkout", async () => {
    // Given: a REST-written database and an empty native cache directory.
    const remote = await bareRemote()
    await seedDatabase(restStore(remote), EVERY_MUTATION)
    const cache = await cacheDir()
    const head = await remote.head()

    // When: one store instance cold-opens and a fresh instance warm-reopens.
    const cold = nativeStore(remote, cache)
    const coldState = await committedState(cold)
    const warm = nativeStore(remote, cache)
    const warmState = await committedState(warm)

    // Then: the cold fetch transferred every object reachable from the database ref.
    const [coldFetch] = cold.fetchEvidence()
    expect(coldFetch).toEqual({
      cachedObjectsAfter: await remote.objectsBetween(null, head),
      cachedObjectsBefore: 0,
      commit: head,
      previousCommit: null,
      receivedObjects: await remote.objectsBetween(null, head),
      receivedPackBytes: expect.any(Number),
    })
    expect(coldFetch?.receivedPackBytes).toBeGreaterThan(0)
    // Then: the warm reopen transferred nothing and reused the cached objects.
    expect(warm.fetchEvidence()).toEqual([
      {
        cachedObjectsAfter: coldFetch?.cachedObjectsAfter,
        cachedObjectsBefore: coldFetch?.cachedObjectsAfter,
        commit: head,
        previousCommit: head,
        receivedObjects: 0,
        receivedPackBytes: 0,
      },
    ])
    expect(warmState).toEqual(coldState)
    // Then: the cache is a bare repository with no working-tree checkout.
    const isBare = await runGit(["--git-dir", cache, "rev-parse", "--is-bare-repository"])
    expect(isBare.stdout.toString("utf8").trim()).toBe("true")
    const entries = await readdir(cache)
    expect(entries).toEqual(expect.arrayContaining(["HEAD", "objects", "refs"]))
    expect(entries).not.toContain("gitdb")
    expect(entries).not.toContain("README.md")
  })

  it("fetches only the missing Git objects after the remote ref advances", async () => {
    // Given: a warm native cache for a REST-written database.
    const remote = await bareRemote()
    await seedDatabase(restStore(remote), EVERY_MUTATION)
    const cache = await cacheDir()
    await committedState(nativeStore(remote, cache))
    const before = await remote.head()

    // When: the REST adapter advances the ref and the native store reopens.
    const writer = await GitDb.open({ snapshotPolicy: EVERY_MUTATION, store: restStore(remote) })
    await writer.table(PersonTable).insert({ id: "p4", name: "Quill", team_id: "t2" })
    const after = await remote.head()
    const reopened = nativeStore(remote, cache)
    const state = await committedState(reopened)

    // Then: native Git received exactly the objects the cache lacked.
    const missing = await remote.objectsBetween(before, after)
    const [fetch] = reopened.fetchEvidence()
    expect(missing).toBeGreaterThan(0)
    expect(fetch).toMatchObject({
      commit: after,
      previousCommit: before,
      receivedObjects: missing,
    })
    expect(fetch?.receivedPackBytes).toBeGreaterThan(0)
    expect(fetch?.receivedObjects).toBeLessThan(await remote.objectsBetween(null, after))
    expect(fetch?.cachedObjectsAfter).toBeGreaterThanOrEqual(
      (fetch?.cachedObjectsBefore ?? 0) + missing,
    )
    // Then: objects fetched before the advance are still served from the cache.
    await expect(
      runGit(["--git-dir", cache, "cat-file", "-e", `${before}^{tree}`]),
    ).resolves.toBeDefined()
    // Then: the advanced database state is visible through the ordinary API.
    expect(state.join).toContainEqual({ person: "p4", team: "Runtime" })
    expect(state).toEqual(await committedState(restStore(remote)))
  })

  it("rejects writes while native publication is unsupported", async () => {
    // Given: a native store opened on a REST-written database.
    const remote = await bareRemote()
    await seedDatabase(restStore(remote), EVERY_MUTATION)
    const head = await remote.head()
    const db = await GitDb.open({ store: nativeStore(remote, await cacheDir()) })

    // When/Then: a mutation is rejected and the remote ref does not move.
    await expect(
      db.table(PersonTable).insert({ id: "p9", name: "Nope", team_id: "t1" }),
    ).rejects.toThrow("NativeGitPlaintextStore is read-only")
    await expect(remote.head()).resolves.toBe(head)
    await expect(db.query("SELECT id FROM people WHERE id = 'p9'")).resolves.toEqual([])
  })

  it("rejects opening a remote without a database instead of initializing it", async () => {
    // Given: a bare remote with no GitDB manifest.
    const remote = await bareRemote()

    // When/Then: GitDb.open needs to write an initial manifest, which is unsupported.
    await expect(GitDb.open({ store: nativeStore(remote, await cacheDir()) })).rejects.toThrow(
      "writeManifest is not supported",
    )
  })
})

async function seedDatabase(store: GitDbStore, snapshotPolicy: SnapshotPolicy): Promise<void> {
  const db = await GitDb.open({ snapshotPolicy, store })
  await db.createTable(TeamTable)
  await db.createTable(PersonTable)
  await db.table(TeamTable).insertMany([
    { id: "t1", name: "Storage" },
    { id: "t2", name: "Runtime" },
  ])
  await db.table(PersonTable).insert({ id: "p1", name: "Lin", team_id: "t1" })
  await db.table(PersonTable).insertMany([
    { id: "p2", name: "Mara", team_id: "t2" },
    { id: "p3", name: "Oskar", team_id: "t1" },
  ])
}

async function committedState(store: GitDbStore) {
  const db = await GitDb.open({ store })
  return {
    columns: {
      people: Object.keys((await db.query("SELECT * FROM people"))[0] ?? {}),
      teams: Object.keys((await db.query("SELECT * FROM teams"))[0] ?? {}),
    },
    join: await db.query(JOIN_SQL),
    people: await db.table(PersonTable).select(),
    teams: await db.table(TeamTable).select(),
  }
}
