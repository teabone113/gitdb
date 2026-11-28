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

type Step = {
  readonly sql: string
  /** A substring of the expected rejection, or the rows a query returns; omitted = succeeds. */
  readonly rejects?: string
  readonly rows?: readonly Record<string, unknown>[]
}

type ConstraintCase = {
  readonly name: string
  readonly steps: readonly Step[]
  /** Run after reopening (journal replay): the constraint state must survive. */
  readonly afterReopen: readonly Step[]
}

const NO_SNAPSHOTS: SnapshotPolicy = { mode: "interval", mutations: 1_000 }

const JOIN_SQL =
  "SELECT p.id AS person, t.name AS team FROM people p JOIN teams t ON p.team_id = t.id ORDER BY p.id"

const CASES: readonly ConstraintCase[] = [
  {
    afterReopen: [{ rows: [{ person: "p1", team: "Renamed" }], sql: JOIN_SQL }],
    name: "a join after its joined rows change",
    steps: [
      { sql: "CREATE TABLE teams (id STRING PRIMARY KEY, name STRING)" },
      { sql: "CREATE TABLE people (id STRING PRIMARY KEY, team_id STRING)" },
      { sql: "INSERT INTO teams VALUES ('t1', 'Storage')" },
      { sql: "INSERT INTO people VALUES ('p1', 't1')" },
      { rows: [{ person: "p1", team: "Storage" }], sql: JOIN_SQL },
      { sql: "UPDATE teams SET name = 'Renamed' WHERE id = 't1'" },
      { rows: [{ person: "p1", team: "Renamed" }], sql: JOIN_SQL },
    ],
  },
  {
    afterReopen: [
      { rejects: "primary key", sql: "INSERT INTO items VALUES ('same')" },
      { rows: [{ id: "same" }], sql: "SELECT * FROM items" },
    ],
    name: "a duplicate raw SQL primary key",
    steps: [
      { sql: "CREATE TABLE items (id STRING PRIMARY KEY)" },
      { sql: "INSERT INTO items VALUES ('same')" },
      { rejects: "already exists in primary key index", sql: "INSERT INTO items VALUES ('same')" },
      { rows: [{ id: "same" }], sql: "SELECT * FROM items" },
    ],
  },
  {
    afterReopen: [{ rejects: "already exists", sql: "UPDATE items SET id = 'a' WHERE id = 'b'" }],
    name: "an update onto an existing primary key",
    steps: [
      { sql: "CREATE TABLE items (id STRING PRIMARY KEY)" },
      { sql: "INSERT INTO items VALUES ('a')" },
      { sql: "INSERT INTO items VALUES ('b')" },
      { rejects: "Record already exists", sql: "UPDATE items SET id = 'a' WHERE id = 'b'" },
      { rows: [{ id: "a" }, { id: "b" }], sql: "SELECT * FROM items ORDER BY id" },
    ],
  },
  {
    afterReopen: [{ rejects: "primary key", sql: "INSERT INTO items VALUES ('x', 'y')" }],
    name: "a duplicate composite primary key",
    steps: [
      { sql: "CREATE TABLE items (a STRING, b STRING, PRIMARY KEY (a, b))" },
      { sql: "INSERT INTO items VALUES ('x', 'y')" },
      { sql: "INSERT INTO items VALUES ('x', 'z')" },
      {
        rejects: "already exists in primary key index",
        sql: "INSERT INTO items VALUES ('x', 'y')",
      },
    ],
  },
  {
    afterReopen: [{ rejects: "unique index", sql: "INSERT INTO items VALUES ('3', 'e')" }],
    name: "a duplicate unique column",
    steps: [
      { sql: "CREATE TABLE items (id STRING, email STRING UNIQUE)" },
      { sql: "INSERT INTO items VALUES ('1', 'e')" },
      { rejects: "already exists in unique index", sql: "INSERT INTO items VALUES ('2', 'e')" },
    ],
  },
  {
    afterReopen: [{ rejects: "unique index", sql: "INSERT INTO items VALUES ('3', 1)" }],
    name: "a duplicate key in a unique index",
    steps: [
      { sql: "CREATE TABLE items (id STRING, n INT)" },
      { sql: "CREATE UNIQUE INDEX ux ON items (n)" },
      { sql: "INSERT INTO items VALUES ('1', 1)" },
      { rejects: "already exists in unique index", sql: "INSERT INTO items VALUES ('2', 1)" },
      { rows: [{ id: "1" }], sql: "SELECT id FROM items WHERE n = 1" },
    ],
  },
  {
    afterReopen: [{ rejects: "CHECK", sql: "INSERT INTO items VALUES ('2', -1)" }],
    name: "a CHECK violation",
    steps: [
      { sql: "CREATE TABLE items (id STRING, qty INT CHECK (qty > 0))" },
      { rejects: "Violation of CHECK constraint", sql: "INSERT INTO items VALUES ('1', 0)" },
      { sql: "INSERT INTO items VALUES ('1', 1)" },
    ],
  },
  {
    afterReopen: [{ rejects: "NOT NULL", sql: "INSERT INTO items VALUES (NULL)" }],
    name: "a NOT NULL violation",
    steps: [
      { sql: "CREATE TABLE items (id STRING NOT NULL)" },
      { rejects: "Wrong NULL value in NOT NULL column id", sql: "INSERT INTO items VALUES (NULL)" },
    ],
  },
  {
    afterReopen: [{ rejects: "Foreign key", sql: "INSERT INTO c VALUES ('c3', 'missing')" }],
    name: "a foreign key violation",
    steps: [
      { sql: "CREATE TABLE p (id STRING PRIMARY KEY)" },
      { sql: "CREATE TABLE c (id STRING, pid STRING REFERENCES p(id))" },
      { rejects: 'Foreign key "missing" not found', sql: "INSERT INTO c VALUES ('c1', 'missing')" },
      { sql: "INSERT INTO p VALUES ('p1')" },
      { sql: "INSERT INTO c VALUES ('c2', 'p1')" },
      { rows: [{ id: "c2", pid: "p1" }], sql: "SELECT * FROM c" },
    ],
  },
  {
    afterReopen: [
      { sql: "INSERT INTO items (id) VALUES ('2')" },
      {
        rows: [
          { id: "1", status: "new" },
          { id: "2", status: "new" },
        ],
        sql: "SELECT * FROM items ORDER BY id",
      },
    ],
    name: "column defaults",
    steps: [
      { sql: "CREATE TABLE items (id STRING, status STRING DEFAULT 'new')" },
      { sql: "INSERT INTO items (id) VALUES ('1')" },
      { rows: [{ id: "1", status: "new" }], sql: "SELECT * FROM items" },
    ],
  },
  {
    afterReopen: [
      { sql: "INSERT INTO items (name) VALUES ('c')" },
      { rows: [{ id: 1 }, { id: 2 }, { id: 3 }], sql: "SELECT id FROM items ORDER BY id" },
    ],
    name: "identity counters",
    steps: [
      { sql: "CREATE TABLE items (id INT IDENTITY(1,1), name STRING)" },
      { sql: "INSERT INTO items (name) VALUES ('a')" },
      { sql: "INSERT INTO items (name) VALUES ('b')" },
      {
        rows: [
          { id: 1, name: "a" },
          { id: 2, name: "b" },
        ],
        sql: "SELECT * FROM items ORDER BY id",
      },
    ],
  },
  {
    afterReopen: [
      { sql: "INSERT INTO items VALUES ('same')" },
      { rejects: "primary key", sql: "INSERT INTO items VALUES ('same')" },
    ],
    name: "a primary key freed by delete and reused",
    steps: [
      { sql: "CREATE TABLE items (id STRING PRIMARY KEY)" },
      { sql: "INSERT INTO items VALUES ('same')" },
      { sql: "DELETE FROM items WHERE id = 'same'" },
      { sql: "INSERT INTO items VALUES ('same')" },
      { rejects: "primary key", sql: "INSERT INTO items VALUES ('same')" },
      { sql: "DELETE FROM items" },
    ],
  },
  {
    afterReopen: [
      { rejects: "primary key", sql: "INSERT INTO items VALUES ('c', 2)" },
      { sql: "INSERT INTO items VALUES ('a', 3)" },
    ],
    name: "a table dropped and recreated with another key",
    steps: [
      { sql: "CREATE TABLE items (id STRING PRIMARY KEY, n INT)" },
      { sql: "INSERT INTO items VALUES ('a', 1)" },
      { sql: "CREATE INDEX ix ON items (n)" },
      { sql: "DROP TABLE items" },
      { sql: "CREATE TABLE items (id STRING, n INT PRIMARY KEY)" },
      { sql: "INSERT INTO items VALUES ('a', 1)" },
      { sql: "INSERT INTO items VALUES ('b', 1)", rejects: "primary key" },
      { sql: "INSERT INTO items VALUES ('b', 2)" },
      { rows: [{ id: "a" }], sql: "SELECT id FROM items WHERE n = 1" },
    ],
  },
]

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
