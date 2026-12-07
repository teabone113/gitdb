import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { logicalState } from "../examples/backend-switching/round-trip.mjs"
import { ConfigError, SqlExecutionError } from "../src/errors.js"
import {
  cleanNativeGitCache,
  defineTable,
  GitDb,
  type GitDbPinnedRevision,
  GitDbRevisionCacheMissError,
  GitDbRevisionHistoryError,
  GitDbRevisionTargetError,
  GitDbRevisionWriteUnavailableError,
  type GitDbStore,
  LocalPlaintextStore,
  NativeGitPlaintextStore,
  type SnapshotPolicy,
} from "../src/index.js"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"
import {
  type BareGitHubRemote,
  hermeticGitEnvironment,
  syncTrackingRef,
} from "./native-git-fixtures.js"
import { disconnect, gitControl } from "./support/git-control.js"
import { PUBLICATION_MODES, PublicationModeLab } from "./support/publication-modes.js"

/**
 * Revision-aware reads (#8): `publication: "remoteAuthoritative"` pins one
 * verified immutable remote revision through the ordinary `GitDb.open` and
 * query paths, and `refresh()` installs a later verified revision on the same
 * handle. Every scenario runs on real temporary bare remotes written by the
 * existing backends, with the existing backend-switching schema and queries.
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

const Team = defineTable({
  columns: { id: "STRING", name: "STRING" },
  name: "teams",
  primaryKey: "id",
  row: z.object({ id: z.string(), name: z.string() }),
})

const Person = defineTable({
  columns: { id: "STRING", name: "STRING", team_id: "STRING" },
  name: "people",
  primaryKey: "id",
  row: z.object({ id: z.string(), name: z.string(), team_id: z.string() }),
})

const TABLES = [Team, Person]
const EVERY_MUTATION: SnapshotPolicy = { mode: "everyMutation" }
const NO_SNAPSHOTS: SnapshotPolicy = { mode: "interval", mutations: 1_000 }
const PERSON_P1 = "SELECT * FROM people WHERE id = 'p1'"

const state = async (db: GitDb) => await logicalState(db, Team, Person)

describe("revision-aware reads (remoteAuthoritative)", { timeout: 300_000 }, () => {
  const lab = new PublicationModeLab((remote) => {
    github.remote = remote
  })

  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    await lab.dispose()
    github.remote = undefined
  })

  function reader(
    remote: BareGitHubRemote,
    cacheDir: string,
    options: { readonly gitBinary?: string; readonly prefix?: string } = {},
  ): NativeGitPlaintextStore {
    return lab.native({
      cacheDir,
      publication: "remoteAuthoritative",
      remote: remote.url,
      ...options,
    })
  }

  /** A Phase 1 synchronous writer on its own cache, with the shared schema. */
  async function writer(remote: BareGitHubRemote, snapshotPolicy = EVERY_MUTATION) {
    const store = lab.native({ cacheDir: await lab.cacheDir(), remote: remote.url })
    return await GitDb.open({ snapshotPolicy, store, syncSchema: true, tables: TABLES })
  }

  async function seeded(snapshotPolicy = EVERY_MUTATION) {
    const remote = await lab.remote()
    const db = await writer(remote, snapshotPolicy)
    await db.table(Team).insertMany([
      { id: "t1", name: "Storage" },
      { id: "t2", name: "Runtime" },
    ])
    await db.table(Person).insert({ id: "p1", name: "Lin", team_id: "t1" })
    return { remote, writer: db }
  }

  /** A cold open of the current remote on a fresh cache, through the revision-aware path. */
  async function coldOpen(remote: BareGitHubRemote): Promise<GitDb> {
    return await GitDb.open({ store: reader(remote, await lab.cacheDir()) })
  }

  async function remoteGit(remote: BareGitHubRemote, args: readonly string[]): Promise<string> {
    return (await runGit(["--git-dir", remote.gitDir, ...args])).stdout.toString("utf8").trim()
  }

  async function confirmedRevision(store: NativeGitPlaintextStore, cacheDir: string) {
    const result = await runGitAllowFailure([
      "--git-dir",
      cacheDir,
      "rev-parse",
      "--verify",
      "--quiet",
      store.confirmedRevisionRef,
    ])
    return result.exitCode === 0 ? result.stdout.toString("utf8").trim() : null
  }

  /** Delegates to `store`, with hooks around the reads of every pinned revision. */
  function intercepted(
    store: NativeGitPlaintextStore,
    hooks: { beforeRead?: (pinned: GitDbPinnedRevision) => Promise<void> },
  ): GitDbStore {
    return {
      appendMutation: async (mutation) => await store.appendMutation(mutation),
      capabilities: store.capabilities,
      pinRevision: async (input) => {
        const pinned = await store.pinRevision(input)
        const hook = async () => await hooks.beforeRead?.(pinned)
        return {
          ...pinned,
          readMutations: async (segments) => {
            await hook()
            return await pinned.readMutations(segments)
          },
          readVisibleSnapshot: async () => {
            await hook()
            return await pinned.readVisibleSnapshot()
          },
        }
      },
      readManifest: async () => await store.readManifest(),
      readMutations: async (segments) => await store.readMutations(segments),
      writeManifest: async (manifest) => await store.writeManifest(manifest),
    }
  }

  /**
   * Delegates to `store` without conditional publication: a revision-aware
   * database on it can only read, so every write must be refused before it runs.
   */
  function withoutPublication(store: NativeGitPlaintextStore): GitDbStore {
    return {
      appendMutation: async (mutation) => await store.appendMutation(mutation),
      capabilities: { ...store.capabilities, conditionalPublication: false },
      pinRevision: async (input) => {
        const { stage: _stage, ...pinned } = await store.pinRevision(input)
        return pinned
      },
      readManifest: async () => await store.readManifest(),
      readMutations: async (segments) => await store.readMutations(segments),
      writeManifest: async (manifest) => await store.writeManifest(manifest),
    }
  }

  /**
   * Refresh policy (#10 review): new journal segments are replayed only on a
   * schema-faithful installed state. A state restored from a visible
   * snapshot keeps only column names and rows, so a refresh that has new
   * segments to apply to it materializes the revision in full instead,
   * exactly as a cold open would, and reports why. Writers with the
   * `everyMutation` policy publish a matching snapshot with every revision,
   * so their readers stay snapshot-built and refresh in full (from the
   * snapshot, with no journal replay); the `no snapshots` runs keep covering
   * genuine incremental replay.
   */
  describe("incremental refresh matches a cold reopen for every writer mode", () => {
    it.each(
      PUBLICATION_MODES.flatMap((mode) =>
        [
          { name: "every mutation", policy: EVERY_MUTATION },
          { name: "no snapshots", policy: NO_SNAPSHOTS },
        ].map((policy) => ({ mode, policy })),
      ),
    )("$mode.label, snapshot policy $policy.name", async ({ mode, policy }) => {
      const run = await lab.run(mode)
      const write = await GitDb.open({
        snapshotPolicy: policy.policy,
        store: run.openStore(),
        syncSchema: true,
        tables: TABLES,
      })
      await write.table(Team).insertMany([
        { id: "t1", name: "Storage" },
        { id: "t2", name: "Runtime" },
      ])
      await write.table(Person).insertMany([
        { id: "p1", name: "Lin", team_id: "t1" },
        { id: "p2", name: "Mara", team_id: "t2" },
      ])
      await run.publish()
      const cache = await lab.cacheDir()
      const db = await GitDb.open({ store: reader(run.remote, cache) })
      const opened = db.getRevision()
      expect(opened?.revision).toBe(await run.remote.head())
      expect(opened?.materialization.kind).toBe("full")
      expect(await state(db)).toEqual(await state(write))
      let faithful = opened?.materialization.source === "journal"
      expect(faithful).toBe(policy.policy === NO_SNAPSHOTS)

      const replayed: number[] = []
      const batches: ((w: GitDb) => Promise<unknown>)[] = [
        async (w) => {
          await w.table(Person).insert({ id: "p3", name: "Oskar", team_id: "t1" })
          await w.execute("UPDATE people SET name = 'Lin Q' WHERE id = 'p1'")
          await w.table(Person).upsert({ id: "p2", name: "Mara", team_id: "t1" })
          await w.transaction(async (tx) => {
            await tx.execute("INSERT INTO teams VALUES ('t3', 'Platform')")
            await tx.execute("INSERT INTO people VALUES ('p4', 'Quill', 't3')")
          })
        },
        async (w) => await w.table(Person).deleteWhere({ id: "p3" }),
        async (w) => {
          await w.table(Person).insertMany([
            { id: "p5", name: "Rhea", team_id: "t2" },
            { id: "p6", name: "Sol", team_id: "t3" },
          ])
          await w.execute("UPDATE teams SET name = 'Runtime 2' WHERE id = 't2'")
        },
      ]
      for (const batch of batches) {
        const before = db.getRevision()?.sequence ?? 0
        await batch(write)
        await run.publish()
        const refreshed = await db.refresh()
        const head = await run.remote.head()
        expect(refreshed.revision).toBe(head)
        expect(refreshed.previousRevision).not.toBe(head)
        if (faithful) {
          expect(refreshed.materialization).toEqual({
            kind: "incremental",
            replayed: { from: before + 1, through: refreshed.sequence },
            replayedMutations: refreshed.sequence - before,
          })
        } else {
          expect(refreshed.materialization).toMatchObject({ kind: "full" })
          expect(refreshed.materialization.fallbackReason).toMatch(/visible snapshot/)
          expect(refreshed.materialization.replayedMutations).toBe(
            refreshed.materialization.source === "journal" ? refreshed.sequence : 0,
          )
          faithful = refreshed.materialization.source === "journal"
        }
        replayed.push(refreshed.materialization.replayedMutations)
        const cold = await coldOpen(run.remote)
        expect(cold.getRevision()?.revision).toBe(head)
        expect(cold.getRevision()?.sequence).toBe(refreshed.sequence)
        expect(await state(db)).toEqual(await state(cold))
        expect(await state(db)).toEqual(await state(write))
        expect(await db.query(PERSON_P1)).toEqual(await cold.query(PERSON_P1))

        const unchanged = await db.refresh()
        expect(unchanged).toMatchObject({
          materialization: { kind: "unchanged", replayedMutations: 0 },
          previousRevision: head,
          revision: head,
        })
      }
      expect(replayed).toHaveLength(batches.length)
      if (policy.policy === NO_SNAPSHOTS) {
        // Each refresh replays only the mutations appended since the last one.
        expect(replayed.every((count) => count > 0)).toBe(true)
      }
    })
  })

  it("opens from the cache alone with zero network operations and misses clearly", async () => {
    const { remote, writer: write } = await seeded()
    const control = await gitControl(await lab.scratch("git"))
    const cache = await lab.cacheDir()
    const store = () => reader(remote, cache, { gitBinary: control.binary })

    const miss = await GitDb.open({ freshness: "cached", store: store() }).catch((e) => e)
    expect(miss).toBeInstanceOf(GitDbRevisionCacheMissError)
    expect(miss.reason).toBe("none")
    expect(await control.networkCalls()).toEqual([])

    const validated = await GitDb.open({ store: store() })
    const r1 = await remote.head()
    expect(validated.getRevision()?.revision).toBe(r1)
    expect(await control.networkCalls()).toHaveLength(1)

    await write.table(Person).insert({ id: "p2", name: "Mara", team_id: "t2" })
    const networkBefore = (await control.networkCalls()).length
    const cached = await GitDb.open({ freshness: "cached", store: store() })
    expect(cached.getRevision()).toMatchObject({ materialization: { kind: "full" }, revision: r1 })
    expect(await state(cached)).toEqual(await state(validated))
    await expect(cached.refresh({ freshness: "cached" })).resolves.toMatchObject({
      materialization: { kind: "unchanged" },
      revision: r1,
    })
    await expect(cached.execute(PERSON_P1)).resolves.toMatchObject({ rowCount: 1 })
    expect(await control.networkCalls()).toHaveLength(networkBefore)

    // Offline: the cached open still works; a validating open fails and changes nothing.
    const reconnect = await disconnect(remote)
    try {
      await expect(GitDb.open({ store: store() })).rejects.toThrow(/fetch/)
      const offline = await GitDb.open({ freshness: "cached", store: store() })
      expect(offline.getRevision()?.revision).toBe(r1)
      await expect(cached.refresh()).rejects.toThrow(/fetch/)
      expect(cached.getRevision()?.revision).toBe(r1)
    } finally {
      await reconnect()
    }
    const refreshed = await cached.refresh()
    // Snapshot-built (default snapshots): new segments are not replayed on it.
    expect(refreshed).toMatchObject({
      materialization: { kind: "full", source: "visibleSnapshot" },
      revision: await remote.head(),
    })
    expect(refreshed.materialization.fallbackReason).toMatch(/visible snapshot/)
    expect(await state(cached)).toEqual(await state(await coldOpen(remote)))
  })

  it("never labels data with a revision the remote moved to during hydration", async () => {
    const { remote, writer: write } = await seeded(NO_SNAPSHOTS)
    const r1 = await remote.head()
    let move: (() => Promise<void>) | undefined = async () => {
      await write.table(Person).insert({ id: "p2", name: "Mara", team_id: "t2" })
    }
    const store = intercepted(reader(remote, await lab.cacheDir()), {
      beforeRead: async () => {
        const once = move
        move = undefined
        await once?.()
      },
    })
    const db = await GitDb.open({ store })
    const r2 = await remote.head()
    expect(r2).not.toBe(r1)
    expect(db.getRevision()?.revision).toBe(r1)
    expect((await state(db)).people).toEqual([{ id: "p1", name: "Lin", team_id: "t1" }])

    move = async () => {
      await write.table(Person).insert({ id: "p3", name: "Oskar", team_id: "t1" })
    }
    const refreshed = await db.refresh()
    const r3 = await remote.head()
    expect(refreshed.revision).toBe(r2)
    expect((await state(db)).people.map((row) => row["id"])).toEqual(["p1", "p2"])
    await expect(db.refresh()).resolves.toMatchObject({ revision: r3 })
    expect((await state(db)).people.map((row) => row["id"])).toEqual(["p1", "p2", "p3"])
  })

  it("builds a refresh off to the side and keeps the previous state on failure", async () => {
    const { remote, writer: write } = await seeded()
    const r1 = await remote.head()
    const control = await gitControl(await lab.scratch("git"), {
      catFile: { pattern: '*" cat-file "*', script: "exit 1" },
    })
    const cache = await lab.cacheDir()
    let fail: Error | undefined
    let gate: Promise<void> | undefined
    const base = reader(remote, cache, { gitBinary: control.binary })
    const db = await GitDb.open({
      store: intercepted(base, {
        beforeRead: async () => {
          await gate
          if (fail !== undefined) throw fail
        },
      }),
    })
    const before = await state(db)
    await write.table(Person).insert({ id: "p2", name: "Mara", team_id: "t2" })
    await write.execute("UPDATE people SET name = 'Lin Q' WHERE id = 'p1'")
    const r2 = await remote.head()

    const expectPrevious = async () => {
      expect(db.getRevision()?.revision).toBe(r1)
      expect(await state(db)).toEqual(before)
      expect(await db.query(PERSON_P1)).toEqual([{ id: "p1", name: "Lin", team_id: "t1" }])
      expect(await confirmedRevision(base, cache)).toBe(r1)
      const cached = await GitDb.open({ freshness: "cached", store: reader(remote, cache) })
      expect(cached.getRevision()?.revision).toBe(r1)
    }

    fail = new Error("injected hydration failure")
    await expect(db.refresh()).rejects.toThrow("injected hydration failure")
    await expectPrevious()
    fail = undefined

    await control.arm("catFile")
    await expect(db.refresh()).rejects.toThrow()
    await control.disarm("catFile")
    await expectPrevious()

    // While a refresh is building, queries keep serving the installed revision.
    let open: () => void = () => undefined
    gate = new Promise<void>((resolve) => {
      open = resolve
    })
    const pending = db.refresh()
    await new Promise((resolve) => setTimeout(resolve, 200))
    await expectPrevious()
    open()
    gate = undefined
    await expect(pending).resolves.toMatchObject({ revision: r2 })
    expect(await db.query(PERSON_P1)).toEqual([{ id: "p1", name: "Lin Q", team_id: "t1" }])
    expect(await confirmedRevision(base, cache)).toBe(r2)

    // A failed open confirms nothing either.
    const fresh = await lab.cacheDir()
    const failing = intercepted(reader(remote, fresh), {
      beforeRead: async () => {
        throw new Error("injected open failure")
      },
    })
    await expect(GitDb.open({ store: failing })).rejects.toThrow("injected open failure")
    await expect(
      GitDb.open({ freshness: "cached", store: reader(remote, fresh) }),
    ).rejects.toBeInstanceOf(GitDbRevisionCacheMissError)
  })

  it("surfaces a deleted ref and keeps the last usable cached revision", async () => {
    const { remote } = await seeded()
    const r1 = await remote.head()
    const cache = await lab.cacheDir()
    const db = await GitDb.open({ store: reader(remote, cache) })
    const before = await state(db)
    await remoteGit(remote, ["update-ref", "-d", `refs/heads/${remote.branch}`])

    const deleted = await db.refresh().catch((e) => e)
    expect(deleted).toBeInstanceOf(GitDbRevisionHistoryError)
    expect(deleted).toMatchObject({ base: r1, kind: "deleted", observed: null })
    expect(db.getRevision()?.revision).toBe(r1)
    expect(await state(db)).toEqual(before)

    await expect(GitDb.open({ store: reader(remote, cache) })).rejects.toMatchObject({
      kind: "deleted",
    })
    const cached = await GitDb.open({ freshness: "cached", store: reader(remote, cache) })
    expect(cached.getRevision()?.revision).toBe(r1)
    expect(await state(cached)).toEqual(before)
  })

  it("surfaces rewritten commit and database history without moving the visible state", async () => {
    const { remote, writer: write } = await seeded()
    const r1 = await remote.head()
    await write.table(Person).insert({ id: "p2", name: "Mara", team_id: "t2" })
    const r2 = await remote.head()
    const cache = await lab.cacheDir()
    const db = await GitDb.open({ store: reader(remote, cache) })
    const before = await state(db)
    const expectUnchanged = async () => {
      expect(db.getRevision()?.revision).toBe(r2)
      expect(await state(db)).toEqual(before)
    }

    // The ref moved back to an ancestor.
    await remoteGit(remote, ["update-ref", `refs/heads/${remote.branch}`, r1])
    await expect(db.refresh()).rejects.toMatchObject({ base: r2, kind: "rewritten", observed: r1 })
    await expectUnchanged()
    // The ref moved to a commit that does not descend from the installed one.
    const divergent = await remote.commitFiles({ "docs/other.md": "x\n" }, "divergent")
    await expect(db.refresh()).rejects.toMatchObject({ kind: "rewritten", observed: divergent })
    await expectUnchanged()
    await expect(GitDb.open({ store: reader(remote, cache) })).rejects.toBeInstanceOf(
      GitDbRevisionHistoryError,
    )

    // Descendant commits whose database history is not append-only.
    await remoteGit(remote, ["update-ref", `refs/heads/${remote.branch}`, r2])
    const segment = "gitdb/v1/log/00000000000000000001.json"
    const original = (await remote.fileAt(segment)) as string
    const rewrittenSql = JSON.stringify({
      ...JSON.parse(original),
      sql: "CREATE TABLE other (id STRING)",
    })
    await remote.commitFiles({ [segment]: rewrittenSql }, "rewrite a committed segment")
    await expect(db.refresh()).rejects.toThrow(/segment 00000000000000000001 was rewritten/)
    await expectUnchanged()

    await remoteGit(remote, ["update-ref", `refs/heads/${remote.branch}`, r2])
    const manifest = JSON.parse((await remote.fileAt("gitdb/v1/manifest.json")) as string)
    await remote.commitFiles(
      {
        "gitdb/v1/manifest.json": JSON.stringify({
          ...manifest,
          logSegments: manifest.logSegments.slice(0, -1),
          sequence: manifest.sequence - 1,
        }),
      },
      "roll the manifest back",
    )
    await expect(db.refresh()).rejects.toThrow(/manifest sequence .* is behind/)
    await expectUnchanged()
    expect(await confirmedRevision(reader(remote, cache), cache)).toBe(r2)
  })

  it("installs a conflict-observed revision or reports the newer one installed", async () => {
    // Without visible snapshots the handle is journal-built, so the
    // conflict-directed refresh replays incrementally (see the refresh policy above).
    const { remote, writer: write } = await seeded(NO_SNAPSHOTS)
    const db = await GitDb.open({ store: reader(remote, await lab.cacheDir()) })
    const r1 = await remote.head()
    await write.table(Person).insert({ id: "p2", name: "Mara", team_id: "t2" })
    const r2 = await remote.head()
    await write.table(Person).insert({ id: "p3", name: "Oskar", team_id: "t1" })
    const r3 = await remote.head()

    const newer = await db.refresh({ target: r2 })
    expect(newer).toMatchObject({
      materialization: { kind: "incremental", replayedMutations: 2 },
      newerThanRequested: true,
      previousRevision: r1,
      requestedRevision: r2,
      revision: r3,
    })
    expect(db.getRevision()?.revision).toBe(r3)

    await write.table(Person).insert({ id: "p4", name: "Quill", team_id: "t2" })
    const r4 = await remote.head()
    await expect(db.refresh({ target: r4 })).resolves.toMatchObject({
      materialization: { kind: "incremental", replayedMutations: 1 },
      newerThanRequested: false,
      requestedRevision: r4,
      revision: r4,
    })
    // Already installed: nothing is replayed.
    await expect(db.refresh({ target: r4 })).resolves.toMatchObject({
      materialization: { kind: "unchanged", replayedMutations: 0 },
      newerThanRequested: false,
      revision: r4,
    })

    const before = await state(db)
    const unknown = "0123456789abcdef0123456789abcdef01234567"
    const missing = await db.refresh({ target: unknown }).catch((e) => e)
    expect(missing).toBeInstanceOf(GitDbRevisionTargetError)
    expect(missing).toMatchObject({ observed: r4, target: unknown })
    // A commit the cache holds (fetched while the ref was rewritten) that is
    // not in the observed history.
    await remoteGit(remote, ["update-ref", `refs/heads/${remote.branch}`, r3])
    const sideline = await remote.commitFiles({ "docs/side.md": "x\n" }, "side")
    await expect(db.refresh()).rejects.toBeInstanceOf(GitDbRevisionHistoryError)
    await remoteGit(remote, ["update-ref", `refs/heads/${remote.branch}`, r4])
    await expect(db.refresh({ target: sideline })).rejects.toBeInstanceOf(GitDbRevisionTargetError)
    expect(db.getRevision()?.revision).toBe(r4)
    expect(await state(db)).toEqual(before)
  })

  it("falls back to full materialization when incremental replay is unsafe", async () => {
    const { remote, writer: write } = await seeded()
    const db = await GitDb.open({ store: reader(remote, await lab.cacheDir()) })
    await write.table(Person).insert({ id: "p2", name: "Mara", team_id: "t2" })
    // A compaction-style manifest: same sequence, journal folded into the snapshot.
    const manifest = JSON.parse((await remote.fileAt("gitdb/v1/manifest.json")) as string)
    await remote.commitFiles(
      { "gitdb/v1/manifest.json": JSON.stringify({ ...manifest, logSegments: [] }) },
      "compact",
    )
    const refreshed = await db.refresh()
    expect(refreshed.materialization).toMatchObject({
      kind: "full",
      replayedMutations: 0,
      source: "visibleSnapshot",
    })
    expect(refreshed.materialization.fallbackReason).toMatch(/compacted/)
    expect(await state(db)).toEqual(await state(await coldOpen(remote)))
    expect((await state(db)).people.map((row) => row["id"])).toEqual(["p1", "p2"])

    // Unrelated commits move the revision without new journal: zero replay.
    await remote.commitFiles({ "docs/notes.md": "changed\n" }, "unrelated")
    const moved = await db.refresh()
    expect(moved.materialization).toMatchObject({ kind: "incremental", replayedMutations: 0 })
    expect(moved.revision).toBe(await remote.head())
  })

  it("replays nothing for an unrelated commit on an uncompacted journal", async () => {
    const { remote } = await seeded()
    const db = await GitDb.open({ store: reader(remote, await lab.cacheDir()) })
    await remote.commitFiles({ "docs/notes.md": "changed\n" }, "unrelated")
    await expect(db.refresh()).resolves.toMatchObject({
      materialization: { kind: "incremental", replayedMutations: 0 },
      revision: await remote.head(),
    })
  })

  it("keeps writes fail-closed without conditional publication and off legacy store methods", async () => {
    const { remote } = await seeded()
    const control = await gitControl(await lab.scratch("git"))
    const store = reader(remote, await lab.cacheDir(), { gitBinary: control.binary })
    const db = await GitDb.open({ store: withoutPublication(store) })
    const head = await remote.head()
    const before = await state(db)

    // A store that cannot publish conditionally refuses every write before it runs.
    await expect(
      db.execute("INSERT INTO people VALUES ('p9', 'Zed', 't1')"),
    ).rejects.toBeInstanceOf(GitDbRevisionWriteUnavailableError)
    await expect(
      db.table(Person).insert({ id: "p9", name: "Zed", team_id: "t1" }),
    ).rejects.toBeInstanceOf(GitDbRevisionWriteUnavailableError)
    const staged = await db
      .transaction(async (tx) => {
        await tx.execute("INSERT INTO people VALUES ('p9', 'Zed', 't1')")
        return await tx.execute("SELECT id FROM people WHERE id = 'p9'")
      })
      .catch((e) => e)
    expect(staged).toBeInstanceOf(GitDbRevisionWriteUnavailableError)
    await expect(
      db.transaction(async (tx) => (await tx.execute("SELECT COUNT(*) AS n FROM people")).rows),
    ).resolves.toEqual([{ n: 1 }])
    await expect(
      GitDb.open({
        store: withoutPublication(reader(remote, await lab.cacheDir())),
        syncSchema: true,
        tables: TABLES,
      }),
    ).rejects.toBeInstanceOf(GitDbRevisionWriteUnavailableError)
    // Compaction requires conditional publication; a read-only revision-aware handle refuses it.
    const publishing = await GitDb.open({ store })
    await expect(db.compact()).rejects.toBeInstanceOf(GitDbRevisionWriteUnavailableError)
    // The legacy store methods are not a way around the pinned revision.
    await expect(store.readManifest()).rejects.toBeInstanceOf(ConfigError)
    await expect(
      store.commitBatch({
        manifest: { createdAt: "", logSegments: [], sequence: 9, updatedAt: "", version: 2 },
        mutations: [],
      }),
    ).rejects.toBeInstanceOf(GitDbRevisionWriteUnavailableError)

    expect(await state(db)).toEqual(before)
    expect(await state(publishing)).toEqual(before)
    expect(await remote.head()).toBe(head)
    expect(await control.pushes()).toEqual([])
  })

  it("opens an absent ref as an empty revision and refreshes once it exists", async () => {
    const remote = await lab.remote()
    const cache = await lab.cacheDir()
    await remoteGit(remote, ["update-ref", "-d", `refs/heads/${remote.branch}`])
    const db = await GitDb.open({ store: reader(remote, cache) })
    expect(db.getRevision()).toMatchObject({ revision: null, sequence: 0 })
    await expect(db.query("SELECT * FROM people")).rejects.toThrow()
    await expect(db.refresh()).resolves.toMatchObject({
      materialization: { kind: "unchanged" },
      revision: null,
    })

    const write = await writer(remote)
    await write.table(Person).insert({ id: "p1", name: "Lin", team_id: "t1" })
    const refreshed = await db.refresh()
    expect(refreshed).toMatchObject({
      materialization: { kind: "full" },
      previousRevision: null,
      revision: await remote.head(),
    })
    expect(await db.query("SELECT id FROM people")).toEqual([{ id: "p1" }])
  })

  it("keeps a shared bare cache independent per remote, prefix and publication mode", async () => {
    // `a` is journal-built so its cache-only refresh replays incrementally (see the refresh policy above).
    const { remote: a, writer: writeA } = await seeded(NO_SNAPSHOTS)
    const { remote: b } = await seeded()
    const cache = await lab.cacheDir()
    const first = await GitDb.open({ store: reader(a, cache) })
    const ra1 = await a.head()

    await expect(
      GitDb.open({ freshness: "cached", store: reader(b, cache) }),
    ).rejects.toBeInstanceOf(GitDbRevisionCacheMissError)
    await expect(
      GitDb.open({ freshness: "cached", store: reader(a, cache, { prefix: "gitdb/v2" }) }),
    ).rejects.toBeInstanceOf(GitDbRevisionCacheMissError)
    const onB = await GitDb.open({ store: reader(b, cache) })
    expect(onB.getRevision()?.revision).toBe(await b.head())

    // A Phase 1 sync store on the same cache neither reads nor moves the confirmed revision.
    const phase1 = lab.native({ cacheDir: cache, remote: a.url })
    const tracking = syncTrackingRef(phase1)
    expect(
      (await (await GitDb.open({ store: phase1 })).query("SELECT id FROM people")).length,
    ).toBe(1)
    expect(
      (await runGit(["--git-dir", cache, "rev-parse", tracking])).stdout.toString("utf8").trim(),
    ).toBe(ra1)

    // Another handle advances the shared confirmed revision; the first keeps its pinned state.
    await writeA.table(Person).insert({ id: "p2", name: "Mara", team_id: "t2" })
    const second = await GitDb.open({ store: reader(a, cache) })
    const ra2 = await a.head()
    expect(second.getRevision()?.revision).toBe(ra2)
    expect(await confirmedRevision(reader(a, cache), cache)).toBe(ra2)
    await cleanNativeGitCache({ cacheDir: cache })
    expect(first.getRevision()?.revision).toBe(ra1)
    expect((await first.query("SELECT id FROM people")).length).toBe(1)
    // Cache-only refresh picks up what the other handle confirmed, with incremental replay.
    await expect(first.refresh({ freshness: "cached" })).resolves.toMatchObject({
      materialization: { kind: "incremental", replayedMutations: 1 },
      revision: ra2,
    })
    expect(await state(first)).toEqual(await state(second))
  })

  it("never runs writes hidden in read calls as reads", async () => {
    const { remote, writer: write } = await seeded()
    await write.table(Person).insert({ id: "p2", name: "Mara", team_id: "t2" })
    const control = await gitControl(await lab.scratch("git"))
    const cache = await lab.cacheDir()
    // Without conditional publication a classified write is refused, so any
    // write that slipped through as a read would show up as changed state.
    const store = withoutPublication(reader(remote, cache, { gitBinary: control.binary }))
    const db = await GitDb.open({ store })
    const head = await remote.head()
    const before = await state(db)
    const callsBefore = (await control.calls()).length

    const writes = [
      "SELECT id FROM teams; INSERT INTO teams VALUES ('uncommitted', 'x')",
      "SELECT id FROM teams;\nUPDATE people SET name = 'uncommitted' WHERE id = 'p1'",
      "-- note\nINSERT INTO teams VALUES ('uncommitted', 'x')",
      "/* note */ DELETE FROM people WHERE id = 'p1'",
      "  /* a */ -- b\n  UPDATE people SET team_id = 'uncommitted'",
      "SELECT * INTO teams FROM people",
    ]
    for (const sql of writes) {
      await expect(db.query(sql), sql).rejects.toBeInstanceOf(GitDbRevisionWriteUnavailableError)
      await expect(db.execute(sql), sql).rejects.toBeInstanceOf(GitDbRevisionWriteUnavailableError)
    }
    // Several reads, or anything that is neither a single query nor a
    // reproducible write (such as a schema change mixed with a read), fail closed.
    for (const sql of [
      "SELECT id FROM people; DROP TABLE teams",
      "WITH t AS (SELECT * FROM teams) SELECT * FROM t; ALTER TABLE teams ADD COLUMN x TEXT",
      "SELECT id FROM teams; SELECT id FROM people",
      "BEGIN; INSERT INTO teams VALUES ('uncommitted', 'x')",
      "COMMIT; SELECT id FROM teams",
      "SHOW TABLES",
      "SET @x = 1",
      "SELECT * FROM CSV('/etc/hosts')",
    ]) {
      await expect(db.query(sql), sql).rejects.toBeInstanceOf(SqlExecutionError)
    }

    // Transaction callbacks cannot write either, even when they swallow the refusal.
    for (const sql of [...writes, "SELECT 1 AS x; INSERT INTO teams VALUES ('uncommitted', 'x')"]) {
      const result = await db
        .transaction(async (tx) => {
          await tx.execute(sql).catch(() => undefined)
          return (await tx.execute("SELECT id FROM teams WHERE id = 'uncommitted'")).rows
        })
        .catch((e) => e)
      expect(result, sql).toBeInstanceOf(GitDbRevisionWriteUnavailableError)
    }

    // Nothing changed: rows, the equality index, the revision, the network.
    expect(await state(db)).toEqual(before)
    expect(db.getRevision()?.revision).toBe(head)
    expect(await db.query("SELECT * FROM teams WHERE id = 'uncommitted'")).toEqual([])
    expect(await db.query(PERSON_P1)).toEqual([{ id: "p1", name: "Lin", team_id: "t1" }])
    expect(await db.query("SELECT COUNT(*) AS n FROM teams")).toEqual([{ n: 2 }])
    expect((await control.calls()).slice(callsBefore)).toEqual([])
    expect(await control.networkCalls()).toHaveLength(1)
    expect(await remote.head()).toBe(head)
    expect(await state(await coldOpen(remote))).toEqual(before)

    // Realistic reads still work, with comments, CTEs, joins and transactions.
    await expect(
      db.query("-- people per team\nSELECT id FROM teams /* all */ ORDER BY id"),
    ).resolves.toEqual([{ id: "t1" }, { id: "t2" }])
    await expect(
      db.query(
        "WITH members AS (SELECT team_id, COUNT(*) AS n FROM people GROUP BY team_id) " +
          "SELECT t.id, m.n FROM teams t JOIN members m ON m.team_id = t.id ORDER BY t.id",
      ),
    ).resolves.toEqual([
      { id: "t1", n: 1 },
      { id: "t2", n: 1 },
    ])
    await expect(
      db.query("SELECT name FROM people WHERE name = 'x; DELETE FROM people' -- INSERT"),
    ).resolves.toEqual([])
    await expect(
      db.transaction(async (tx) => {
        await tx.execute("BEGIN")
        const rows = (await tx.execute("/* c */ SELECT id FROM people ORDER BY id")).rows
        await tx.execute("COMMIT")
        return rows
      }),
    ).resolves.toEqual([{ id: "p1" }, { id: "p2" }])
    expect(await state(db)).toEqual(before)
  })

  /** Commits on the remote with ordinary Git: a clone, a working-tree edit and a push. */
  async function ordinaryCommit(
    remote: BareGitHubRemote,
    edit: (worktree: string) => Promise<void>,
    message: string,
  ): Promise<string> {
    const worktree = await lab.scratch("clone")
    const git = async (args: readonly string[]) =>
      await runGit([
        "-C",
        worktree,
        "-c",
        "user.name=GitDB Test",
        "-c",
        "user.email=test@example.invalid",
        ...args,
      ])
    await runGit(["clone", "--quiet", "--branch", remote.branch, remote.url, worktree])
    await edit(worktree)
    await git(["add", "--all"])
    await git(["commit", "--quiet", "-m", message])
    await git(["push", "--quiet", "origin", `HEAD:refs/heads/${remote.branch}`])
    return await remote.head()
  }

  const HISTORY_REWRITES: readonly {
    readonly name: string
    readonly reason: RegExp
    readonly edit: (worktree: string) => Promise<void>
  }[] = [
    {
      edit: async (worktree) => await rm(join(worktree, "gitdb/v1"), { recursive: true }),
      name: "deletes every database file",
      reason: /manifest was removed/,
    },
    {
      edit: async (worktree) => {
        const path = join(worktree, "gitdb/v1/manifest.json")
        const manifest = JSON.parse(await readFile(path, "utf8"))
        await writeFile(
          path,
          JSON.stringify({
            ...manifest,
            logSegments: manifest.logSegments.slice(0, -1),
            sequence: manifest.sequence - 1,
          }),
        )
      },
      name: "rolls the manifest sequence back",
      reason: /manifest sequence .* is behind the confirmed sequence/,
    },
    {
      edit: async (worktree) => {
        const path = join(worktree, "gitdb/v1/log/00000000000000000001.json")
        const segment = JSON.parse(await readFile(path, "utf8"))
        await writeFile(path, JSON.stringify({ ...segment, sql: "CREATE TABLE other (id STRING)" }))
      },
      name: "rewrites a retained journal segment",
      reason: /segment 00000000000000000001 was rewritten/,
    },
  ]

  it.each(
    HISTORY_REWRITES,
  )("refuses a validating open whose descendant $name and keeps the confirmed cache", async ({
    edit,
    reason,
  }) => {
    const { remote } = await seeded()
    const r1 = await remote.head()
    const cache = await lab.cacheDir()
    const db = await GitDb.open({ store: reader(remote, cache) })
    const before = await state(db)
    const r2 = await ordinaryCommit(remote, edit, "an ordinary Git commit")

    await expect(db.refresh()).rejects.toBeInstanceOf(GitDbRevisionHistoryError)
    const refused = await GitDb.open({ store: reader(remote, cache) }).catch((e) => e)
    expect(refused).toBeInstanceOf(GitDbRevisionHistoryError)
    expect(refused).toMatchObject({ base: r1, kind: "rewritten", observed: r2 })
    expect(refused.message).toMatch(reason)
    expect(await confirmedRevision(reader(remote, cache), cache)).toBe(r1)

    const cached = await GitDb.open({ freshness: "cached", store: reader(remote, cache) })
    expect(cached.getRevision()).toMatchObject({
      revision: r1,
      sequence: db.getRevision()?.sequence,
    })
    expect(await state(cached)).toEqual(before)
    expect(db.getRevision()?.revision).toBe(r1)
    expect(await state(db)).toEqual(before)
    // A cache that never confirmed the earlier database has nothing to guard.
    const elsewhere = await GitDb.open({ store: reader(remote, await lab.cacheDir()) })
    expect(elsewhere.getRevision()?.revision).toBe(r2)
  })

  it("refuses to confirm over a newer confirmed database it does not extend", async () => {
    const { remote } = await seeded()
    const r1 = await remote.head()
    const r2 = await ordinaryCommit(
      remote,
      async (worktree) => await rm(join(worktree, "gitdb/v1"), { recursive: true }),
      "delete the database",
    )
    const cache = await lab.cacheDir()
    let interleave: (() => Promise<void>) | undefined = async () => {
      // Another handle on the cache confirms r1 while this open is hydrating r2.
      await remoteGit(remote, ["update-ref", `refs/heads/${remote.branch}`, r1])
      await GitDb.open({ store: reader(remote, cache) })
      await remoteGit(remote, ["update-ref", `refs/heads/${remote.branch}`, r2])
    }
    const store = intercepted(reader(remote, cache), {
      beforeRead: async () => {
        const once = interleave
        interleave = undefined
        await once?.()
      },
    })
    const refused = await GitDb.open({ store }).catch((e) => e)
    expect(refused).toBeInstanceOf(GitDbRevisionHistoryError)
    expect(refused).toMatchObject({ base: r1, kind: "rewritten", observed: r2 })
    expect(await confirmedRevision(reader(remote, cache), cache)).toBe(r1)
    const cached = await GitDb.open({ freshness: "cached", store: reader(remote, cache) })
    expect(cached.getRevision()?.revision).toBe(r1)
    expect((await state(cached)).people).toEqual([{ id: "p1", name: "Lin", team_id: "t1" }])
  })

  it("reopens a confirmed cache across valid, unrelated and compacting descendants", async () => {
    const { remote, writer: write } = await seeded()
    const cache = await lab.cacheDir()
    await GitDb.open({ store: reader(remote, cache) })
    const reopen = async () => {
      const db = await GitDb.open({ store: reader(remote, cache) })
      const head = await remote.head()
      expect(db.getRevision()?.revision).toBe(head)
      expect(await confirmedRevision(reader(remote, cache), cache)).toBe(head)
      expect(await state(db)).toEqual(await state(await coldOpen(remote)))
      return db
    }
    await write.table(Person).insert({ id: "p2", name: "Mara", team_id: "t2" })
    await reopen()
    await ordinaryCommit(
      remote,
      async (worktree) => await writeFile(join(worktree, "NOTES.md"), "unrelated\n"),
      "unrelated",
    )
    await reopen()
    const manifest = JSON.parse((await remote.fileAt("gitdb/v1/manifest.json")) as string)
    await remote.commitFiles(
      { "gitdb/v1/manifest.json": JSON.stringify({ ...manifest, logSegments: [] }) },
      "compact",
    )
    expect((await state(await reopen())).people.map((row) => row["id"])).toEqual(["p1", "p2"])
  })

  it("fails clearly and offline when the confirmed revision's objects are missing", async () => {
    const { remote } = await seeded()
    const control = await gitControl(await lab.scratch("git"))
    const cache = await lab.cacheDir()
    const store = () => reader(remote, cache, { gitBinary: control.binary })
    const db = await GitDb.open({ store: store() })
    const r1 = await remote.head()
    const before = await state(db)
    const confirmedRef = store().confirmedRevisionRef
    // Lose every object of the cache; its refs are left in place.
    const objects = join(cache, "objects")
    for (const entry of await readdir(objects)) {
      if (entry !== "info") {
        await rm(join(objects, entry), { force: true, recursive: true })
      }
    }
    await mkdir(join(objects, "pack"), { recursive: true })
    const networkBefore = (await control.networkCalls()).length

    for (const freshness of ["cached", "validate"] as const) {
      const miss = await GitDb.open({ freshness, store: store() }).catch((e) => e)
      expect(miss, freshness).toBeInstanceOf(GitDbRevisionCacheMissError)
      expect(miss.reason).toBe("unreadable")
      expect(miss.message).toContain(confirmedRef)
      const refreshed = await db.refresh({ freshness }).catch((e) => e)
      expect(refreshed, freshness).toBeInstanceOf(GitDbRevisionCacheMissError)
      expect(refreshed.reason).toBe("unreadable")
    }
    expect(await control.networkCalls()).toHaveLength(networkBefore)
    const ref = await runGit(["--git-dir", cache, "rev-parse", "--verify", confirmedRef])
    expect(ref.stdout.toString("utf8").trim()).toBe(r1)
    expect(db.getRevision()?.revision).toBe(r1)
    expect(await state(db)).toEqual(before)
  })

  it("preserves the legacy store path", async () => {
    const root = await lab.scratch("local")
    const db = await GitDb.open({ store: new LocalPlaintextStore({ root }) })
    expect(db.getRevision()).toBeUndefined()
    await expect(db.refresh()).rejects.toBeInstanceOf(ConfigError)
    await expect(
      GitDb.open({ freshness: "cached", store: new LocalPlaintextStore({ root }) }),
    ).rejects.toBeInstanceOf(ConfigError)
    const remote = await lab.remote()
    const sync = lab.native({ cacheDir: await lab.cacheDir(), remote: remote.url })
    expect(sync.capabilities.pinnedRevisions).toBeUndefined()
    await expect(sync.pinRevision({ freshness: "validate" })).rejects.toBeInstanceOf(ConfigError)
    await expect(GitDb.open({ freshness: "validate", store: sync })).rejects.toBeInstanceOf(
      ConfigError,
    )
    expect(
      () =>
        new NativeGitPlaintextStore({
          bootstrap: "remote",
          cacheDir: "/tmp/unused-cache",
          publication: "remoteAuthoritative",
          remote: remote.url,
        }),
    ).toThrow(ConfigError)
  })
})
