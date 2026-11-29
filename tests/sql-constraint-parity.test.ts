import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import alasql from "alasql"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import {
  GitDb,
  type GitDbStore,
  LocalPlaintextStore,
  NativeGitPlaintextStore,
  type SnapshotPolicy,
} from "../src/index.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { CONSTRAINT_CASES as CASES, type Step } from "./sql-constraint-cases.js"

/**
 * SQL constraint and schema metadata behavior through the public API, on the
 * legacy local store, Phase 1 synchronous native Git, and local-first native
 * Git (which stages every write on an isolated copy of the committed state).
 * The expected outcomes are the Phase 1 results: every backend must match them.
 */

type Backend = {
  readonly name: string
  readonly open: () => Promise<() => GitDbStore>
}

const NO_SNAPSHOTS: SnapshotPolicy = { mode: "interval", mutations: 1_000 }

describe("SQL constraints and schema metadata across backends", { timeout: 120_000 }, () => {
  const cleanup: (() => Promise<void>)[] = []

  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((dispose) => dispose()))
  })

  async function scratch(label: string): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), `gitdb-constraints-${label}-`))
    cleanup.push(() => rm(root, { force: true, recursive: true }))
    return root
  }

  async function nativeBackend(publication: "sync" | "localFirst"): Promise<() => GitDbStore> {
    const remote = await BareGitHubRemote.create()
    cleanup.push(() => remote.dispose())
    const cacheDir = join(await scratch("cache"), "cache.git")
    return () =>
      new NativeGitPlaintextStore({
        ...(publication === "localFirst" ? { bootstrap: "remote" as const } : {}),
        cacheDir,
        publication,
        remote: remote.url,
      })
  }

  const BACKENDS: readonly Backend[] = [
    {
      name: "legacy LocalPlaintextStore",
      open: async () => {
        const root = await scratch("local")
        return () => new LocalPlaintextStore({ root })
      },
    },
    { name: "native Git sync", open: () => nativeBackend("sync") },
    { name: "native Git localFirst", open: () => nativeBackend("localFirst") },
  ]

  async function run(
    db: Pick<GitDb, "execute">,
    steps: readonly Step[],
    label: string,
  ): Promise<void> {
    for (const step of steps) {
      const attempt = db.execute(step.sql)
      if (step.rejects !== undefined) {
        await expect(attempt, `${label}: ${step.sql}`).rejects.toThrow(step.rejects)
        continue
      }
      const result = await attempt
      if (step.rows !== undefined) {
        expect(result.rows, `${label}: ${step.sql}`).toEqual(step.rows)
      }
    }
  }

  describe.each(BACKENDS)("$name", (backend) => {
    it.each(CASES)("enforces $name like Phase 1, before and after reopen", async (constraint) => {
      // Given: a fresh database on this backend that replays its journal on reopen.
      const openStore = await backend.open()
      const db = await GitDb.open({ snapshotPolicy: NO_SNAPSHOTS, store: openStore() })

      // When/Then: each statement is accepted or rejected exactly as in Phase 1.
      await run(db, constraint.steps, "open")

      // Then: a reopened database still enforces the same constraints.
      const reopened = await GitDb.open({ snapshotPolicy: NO_SNAPSHOTS, store: openStore() })
      await run(reopened, constraint.afterReopen, "reopened")
    })
  })

  /**
   * Remote-authoritative (#10): every write is staged and published on the
   * installed revision. `fresh` runs every step on an authoritative handle and
   * reopens it cold (journal replay). `seeded` writes the steps with Phase 1
   * sync under the default `everyMutation` snapshot policy, then opens the
   * remote authoritatively, which restores the visible snapshot: its first
   * write must still enforce the journal's keys, constraints, defaults and
   * identities, and a cold reopen of what it published must agree.
   */
  describe("native Git remoteAuthoritative", () => {
    async function remoteBackend() {
      const remote = await BareGitHubRemote.create()
      cleanup.push(() => remote.dispose())
      const cache = async () => join(await scratch("cache"), "cache.git")
      const authoritative = async () =>
        new NativeGitPlaintextStore({
          cacheDir: await cache(),
          publication: "remoteAuthoritative",
          remote: remote.url,
        })
      const sync = async () =>
        new NativeGitPlaintextStore({
          cacheDir: await cache(),
          publication: "sync",
          remote: remote.url,
        })
      return { authoritative, sync }
    }

    it.each(
      CASES,
    )("fresh: enforces $name like Phase 1, before and after reopen", async (constraint) => {
      const { authoritative } = await remoteBackend()
      const db = await GitDb.open({ store: await authoritative() })
      await run(db, constraint.steps, "open")
      const reopened = await GitDb.open({ store: await authoritative() })
      expect(reopened.getRevision()?.revision).toBe(db.getRevision()?.revision)
      await run(reopened, constraint.afterReopen, "reopened")
    })

    it.each(
      CASES,
    )("seeded from a Phase 1 snapshot: enforces $name like Phase 1", async (constraint) => {
      const { authoritative, sync } = await remoteBackend()
      const writer = await GitDb.open({ store: await sync() })
      await run(writer, constraint.steps, "phase 1")
      const db = await GitDb.open({ store: await authoritative() })
      expect(db.getRevision()?.materialization.source).toBe("visibleSnapshot")
      await run(db, constraint.afterReopen, "authoritative from snapshot")
      // Whatever it published replays cold to the same tables.
      const cold = await GitDb.open({ store: await authoritative() })
      expect(cold.getRevision()?.revision).toBe(db.getRevision()?.revision)
      const rows = async (handle: GitDb, name: string) =>
        await handle.query(`SELECT * FROM ${name}`).catch(() => "no such table")
      for (const name of ["items", "teams", "people"]) {
        expect(await rows(cold, name), name).toEqual(await rows(db, name))
      }
    })
  })

  describe("native Git localFirst transactions", () => {
    async function openLocalFirst(): Promise<{
      readonly db: GitDb
      readonly openStore: () => GitDbStore
    }> {
      const openStore = await nativeBackend("localFirst")
      return {
        db: await GitDb.open({ snapshotPolicy: NO_SNAPSHOTS, store: openStore() }),
        openStore,
      }
    }

    it("rejects a duplicate primary key inside a transaction and keeps the committed state", async () => {
      // Given: a committed row.
      const { db, openStore } = await openLocalFirst()
      await db.execute("CREATE TABLE items (id STRING PRIMARY KEY)")
      await db.execute("INSERT INTO items VALUES ('same')")

      // When: a transaction stages another row and then a duplicate key.
      const attempt = db.transaction(async (tx) => {
        await tx.execute("INSERT INTO items VALUES ('other')")
        await tx.execute("INSERT INTO items VALUES ('same')")
      })

      // Then: the transaction is rejected and nothing it staged is visible or committed.
      await expect(attempt).rejects.toThrow("already exists in primary key index")
      await expect(db.query("SELECT * FROM items")).resolves.toEqual([{ id: "same" }])
      const reopened = await GitDb.open({ snapshotPolicy: NO_SNAPSHOTS, store: openStore() })
      await expect(reopened.query("SELECT * FROM items")).resolves.toEqual([{ id: "same" }])
      await expect(reopened.execute("INSERT INTO items VALUES ('same')")).rejects.toThrow(
        "primary key",
      )
    })

    it("checks keys and foreign keys against rows staged earlier in the same transaction", async () => {
      // Given: parent and child tables with no rows.
      const { db, openStore } = await openLocalFirst()
      await db.execute("CREATE TABLE p (id STRING PRIMARY KEY)")
      await db.execute("CREATE TABLE c (id STRING PRIMARY KEY, pid STRING REFERENCES p(id))")

      // When: one transaction inserts a parent, then a child that references it.
      await db.transaction(async (tx) => {
        await tx.execute("INSERT INTO p VALUES ('p1')")
        await tx.execute("INSERT INTO c VALUES ('c1', 'p1')")
        // Then: a key staged earlier in the transaction is already taken.
        await expect(tx.execute("INSERT INTO c VALUES ('c1', 'p1')")).rejects.toThrow("primary key")
      })

      // Then: both rows commit; the staged state became the committed state with its constraints.
      await expect(db.query("SELECT * FROM c")).resolves.toEqual([{ id: "c1", pid: "p1" }])
      await expect(db.execute("INSERT INTO p VALUES ('p1')")).rejects.toThrow("primary key")
      const reopened = await GitDb.open({ snapshotPolicy: NO_SNAPSHOTS, store: openStore() })
      await expect(reopened.execute("INSERT INTO c VALUES ('c2', 'gone')")).rejects.toThrow(
        "Foreign key",
      )
    })

    it("releases every staged and superseded database it creates", async () => {
      // Given: an open local-first database.
      const { db } = await openLocalFirst()
      await db.execute("CREATE TABLE items (id STRING PRIMARY KEY)")
      const registered = Object.keys(alasql.databases).length

      // When: many writes commit, fail, abort and read inside transactions.
      for (let index = 0; index < 20; index += 1) {
        await db.execute(`INSERT INTO items VALUES ('k${index}')`)
        await expect(db.execute(`INSERT INTO items VALUES ('k${index}')`)).rejects.toThrow()
        await expect(
          db.transaction(async (tx) => {
            await tx.execute(`DELETE FROM items WHERE id = 'k${index}'`)
            throw new Error("abort")
          }),
        ).rejects.toThrow("abort")
        await db.transaction(async (tx) => await tx.execute("SELECT COUNT(*) AS n FROM items"))
      }

      // Then: the number of registered alasql databases does not grow.
      expect(Object.keys(alasql.databases).length).toBe(registered)
      await expect(db.query("SELECT COUNT(*) AS n FROM items")).resolves.toEqual([{ n: 20 }])
    })
  })
})
