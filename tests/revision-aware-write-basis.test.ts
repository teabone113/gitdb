import alasql from "alasql"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { SqlExecutionError } from "../src/errors.js"
import {
  GitDb,
  type GitDbPinnedRevision,
  type GitDbRevisionCandidate,
  GitDbRevisionWriteUnavailableError,
  type GitDbStagedRevision,
  NativeGitModeConflictError,
  type NativeGitPlaintextStore,
  type SnapshotPolicy,
} from "../src/index.js"
import type { SegmentId } from "../src/types.js"
import { type BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { gitControl } from "./support/git-control.js"
import { PublicationModeLab } from "./support/publication-modes.js"

/**
 * Round-two review fixes for exact-base writes (#10, parent #2), through the
 * public API on real temporary bare remotes:
 *
 * 1. A writable revision-aware state must be schema-faithful. A state restored
 *    from a visible snapshot (the default Phase 1 `everyMutation` policy
 *    writes one with every mutation) keeps only column names and rows, so the
 *    first write rebuilds the state from the revision's journal and reuses it.
 * 2. Writes are reproducible from their journal entry under a fail-closed
 *    function policy: application-registered or overridden functions, and
 *    schemas that run them, are refused before anything executes.
 * 3. Mode entry (#2): a remote-authoritative open refuses a cache with
 *    unpublished or unresolved local-first work on the same remote and ref.
 */

const NO_SNAPSHOTS: SnapshotPolicy = { mode: "interval", mutations: 1_000 }
const TEAMS = "SELECT * FROM teams ORDER BY id"

/** A representative schema with keys, constraints, defaults and identities, all in raw SQL. */
const SCHEMA = [
  "CREATE TABLE teams (id STRING PRIMARY KEY, name STRING)",
  "CREATE TABLE members (email STRING UNIQUE, team_id STRING REFERENCES teams(id), role STRING DEFAULT 'member', age INT CHECK (age > 0))",
  "CREATE TABLE tickets (id INT IDENTITY(1,1), title STRING)",
]
const SEED = [
  "INSERT INTO teams VALUES ('k', 'first')",
  "INSERT INTO members (email, team_id, age) VALUES ('a@x', 'k', 30)",
  "INSERT INTO tickets (title) VALUES ('one')",
  "INSERT INTO tickets (title) VALUES ('two')",
]

/** Every table of the database, in a stable order. */
async function everything(db: GitDb) {
  return {
    members: await db.query("SELECT * FROM members ORDER BY email"),
    teams: await db.query(TEAMS),
    tickets: await db.query("SELECT * FROM tickets ORDER BY id"),
  }
}

describe("revision-aware write basis and reproducibility (#10 review)", {
  timeout: 300_000,
}, () => {
  const lab = new PublicationModeLab(() => undefined)
  const registered: string[] = []

  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    for (const name of registered.splice(0)) {
      delete (alasql.fn as Record<string, unknown>)[name]
    }
    await lab.dispose()
  })

  function register(name: string, fn: (...args: unknown[]) => unknown): void {
    ;(alasql.fn as Record<string, unknown>)[name] = fn
    registered.push(name)
  }

  /** An authoritative store whose Git invocations are logged, counting journal replays of opened revisions. */
  async function controlled(remote: BareGitHubRemote, cacheDir?: string) {
    const control = await gitControl(await lab.scratch("git"))
    const cache = cacheDir ?? (await lab.cacheDir())
    const journalReads: number[] = []
    /** Awaited before each candidate is offered to the remote, when set. */
    const hooks: { beforePublish?: () => Promise<void> } = {}
    const store = (): NativeGitPlaintextStore => {
      const created = lab.native({
        cacheDir: cache,
        gitBinary: control.binary,
        publication: "remoteAuthoritative",
        remote: remote.url,
      })
      const pin = created.pinRevision.bind(created)
      created.pinRevision = async (input) => {
        const pinned = await pin(input)
        return {
          ...pinned,
          readMutations: async (segments: readonly SegmentId[]) => {
            journalReads.push(segments.length)
            return await pinned.readMutations(segments)
          },
          ...(pinned.stage === undefined
            ? {}
            : {
                stage: async (candidate: GitDbRevisionCandidate) => {
                  const staged = await (pinned.stage as NonNullable<typeof pinned.stage>)(candidate)
                  return {
                    ...staged,
                    publish: async () => {
                      await hooks.beforePublish?.()
                      return await staged.publish()
                    },
                  } satisfies GitDbStagedRevision
                },
              }),
        } satisfies GitDbPinnedRevision
      }
      return created
    }
    return { cache, control, hooks, journalReads, store }
  }

  /** A cold reopen on a new cache. */
  async function coldOpen(
    remote: BareGitHubRemote,
    snapshotPolicy?: SnapshotPolicy,
  ): Promise<GitDb> {
    return await GitDb.open({
      ...(snapshotPolicy === undefined ? {} : { snapshotPolicy }),
      store: lab.native({
        cacheDir: await lab.cacheDir(),
        publication: "remoteAuthoritative",
        remote: remote.url,
      }),
    })
  }

  /** A Phase 1 synchronous writer with the given snapshot policy (default: every mutation). */
  async function phase1(remote: BareGitHubRemote, snapshotPolicy?: SnapshotPolicy) {
    return await GitDb.open({
      store: lab.native({
        cacheDir: await lab.cacheDir(),
        publication: "sync",
        remote: remote.url,
      }),
      ...(snapshotPolicy === undefined ? {} : { snapshotPolicy }),
    })
  }

  async function seededPhase1(snapshotPolicy?: SnapshotPolicy) {
    const remote = await lab.remote()
    const writer = await phase1(remote, snapshotPolicy)
    for (const sql of [...SCHEMA, ...SEED]) {
      await writer.execute(sql)
    }
    return { remote, writer }
  }

  describe("a schema-faithful write basis", () => {
    it("rejects a duplicate key on a state opened from a default Phase 1 visible snapshot", async () => {
      // Given: the reviewer's reproduction, written by Phase 1 sync with the default snapshot policy.
      const remote = await lab.remote()
      const writer = await phase1(remote)
      await writer.execute("CREATE TABLE teams (id STRING PRIMARY KEY, name STRING)")
      await writer.execute("INSERT INTO teams VALUES ('k', 'first')")
      const { control, store } = await controlled(remote)
      const db = await GitDb.open({ store: store() })
      expect(db.getRevision()?.materialization).toMatchObject({
        kind: "full",
        source: "visibleSnapshot",
      })
      const head = await remote.head()
      const before = { revision: db.getRevision(), rows: await db.query(TEAMS) }

      // When: a duplicate primary key is inserted through the authoritative handle.
      const duplicate = await db
        .execute("INSERT INTO teams VALUES ('k', 'duplicate')")
        .catch((e) => e)

      // Then: it is rejected like Phase 1, with no push and no visible change.
      expect(duplicate).toBeInstanceOf(SqlExecutionError)
      expect(String(duplicate.message)).toContain("already exists in primary key index")
      expect(await control.pushes()).toEqual([])
      expect(await remote.head()).toBe(head)
      expect(db.getRevision()).toEqual(before.revision)
      expect(await db.query(TEAMS)).toEqual(before.rows)

      // And: a cold authoritative reopen still replays the journal and rejects it too.
      const cold = await coldOpen(remote)
      expect(await cold.query(TEAMS)).toEqual([{ id: "k", name: "first" }])
      await expect(cold.execute("INSERT INTO teams VALUES ('k', 'again')")).rejects.toThrow(
        "already exists in primary key index",
      )
    })

    it("keeps keys, constraints, defaults and identities and matches a cold reopen after a valid write", async () => {
      // Given: a representative raw-SQL schema written by Phase 1 with default snapshots.
      const { remote, writer } = await seededPhase1()
      const { control, journalReads, store } = await controlled(remote)
      const db = await GitDb.open({ store: store() })
      expect(db.getRevision()?.materialization.source).toBe("visibleSnapshot")
      expect(journalReads).toEqual([])
      const head = await remote.head()

      // When/Then: every constraint is enforced on the snapshot-opened handle, with no push.
      const refusals = [
        ["INSERT INTO teams VALUES ('k', 'dup')", "already exists in primary key index"],
        ["INSERT INTO members (email, team_id, age) VALUES ('a@x', 'k', 5)", "unique index"],
        ["INSERT INTO members (email, team_id, age) VALUES ('b@x', 'k', 0)", "CHECK"],
        ["INSERT INTO members (email, team_id, age) VALUES ('c@x', 'gone', 5)", "Foreign key"],
      ] as const
      for (const [sql, message] of refusals) {
        await expect(db.execute(sql), sql).rejects.toThrow(message)
      }
      expect(await control.pushes()).toEqual([])
      expect(await remote.head()).toBe(head)
      expect(await everything(db)).toEqual(await everything(writer))
      // The first write rebuilt the basis from the whole journal once; later ones reuse it.
      expect(journalReads).toEqual([SCHEMA.length + SEED.length])

      // When: valid writes run, using defaults and identities.
      await db.execute("INSERT INTO members (email, team_id, age) VALUES ('b@x', 'k', 41)")
      await db.transaction(async (tx) => {
        await tx.execute("INSERT INTO tickets (title) VALUES ('three')")
        await tx.execute("INSERT INTO teams VALUES ('m', 'second')")
      })
      expect(journalReads).toEqual([SCHEMA.length + SEED.length])
      expect(await control.pushes()).toHaveLength(2)

      // Then: defaults and identity counters continue exactly as on Phase 1 ...
      expect(await db.query("SELECT * FROM members WHERE email = 'b@x'")).toEqual([
        { age: 41, email: "b@x", role: "member", team_id: "k" },
      ])
      expect(await db.query("SELECT id FROM tickets ORDER BY id")).toEqual([
        { id: 1 },
        { id: 2 },
        { id: 3 },
      ])
      // ... and a cold reopen of the published revision has the same state and constraints.
      const cold = await coldOpen(remote)
      expect(cold.getRevision()?.revision).toBe(db.getRevision()?.revision)
      expect(await everything(cold)).toEqual(await everything(db))
      await expect(cold.execute("INSERT INTO teams VALUES ('m', 'dup')")).rejects.toThrow(
        "already exists in primary key index",
      )
      // And: the Phase 1 writer, after refreshing its view by reopening, agrees too.
      expect(await everything(await phase1(remote))).toEqual(await everything(db))
    })

    it("needs no rebuild when the open replayed the journal (no visible snapshot)", async () => {
      // Given: Phase 1 data written without visible snapshots.
      const { remote } = await seededPhase1(NO_SNAPSHOTS)
      const { control, journalReads, store } = await controlled(remote)
      const db = await GitDb.open({ store: store() })
      expect(db.getRevision()?.materialization.source).toBe("journal")
      const replayed = [...journalReads]

      // When/Then: constraints hold and writes publish with no further journal read.
      await expect(db.execute("INSERT INTO teams VALUES ('k', 'dup')")).rejects.toThrow(
        "already exists in primary key index",
      )
      await db.execute("INSERT INTO tickets (title) VALUES ('three')")
      expect(journalReads).toEqual(replayed)
      expect(await control.pushes()).toHaveLength(1)
      expect(await everything(await coldOpen(remote))).toEqual(await everything(db))
    })

    it("stays faithful across full and incremental refreshes", async () => {
      // Given: an authoritative handle opened from a snapshot, and a Phase 1 writer moving on.
      const { remote, writer } = await seededPhase1()
      const { control, journalReads, store } = await controlled(remote)
      const db = await GitDb.open({ store: store() })
      await writer.execute("INSERT INTO teams VALUES ('n', 'third')")

      // When: the handle refreshes from its (unfaithful) snapshot state.
      const refreshed = await db.refresh()
      // Then: no journal tail is replayed on the schema-lossy state; the new
      // revision is materialized in full exactly as a cold open would (here
      // from the Phase 1 writer's matching visible snapshot).
      expect(refreshed.materialization).toMatchObject({
        kind: "full",
        replayedMutations: 0,
        source: "visibleSnapshot",
      })
      expect(refreshed.materialization.fallbackReason).toMatch(/visible snapshot/)

      // Then: the next write rebuilds from the new revision's whole journal, then reuses it.
      await expect(db.execute("INSERT INTO teams VALUES ('n', 'dup')")).rejects.toThrow(
        "already exists in primary key index",
      )
      await db.execute("INSERT INTO teams VALUES ('o', 'fourth')")
      expect(journalReads.at(-1)).toBe(SCHEMA.length + SEED.length + 1)
      const reads = journalReads.length

      // When: the handle refreshes incrementally from its now faithful state.
      const moved = await phase1(remote)
      await moved.execute("INSERT INTO tickets (title) VALUES ('three')")
      expect((await db.refresh()).materialization.kind).toBe("incremental")

      // Then: it writes with no rebuild, and identities continue.
      await db.execute("INSERT INTO tickets (title) VALUES ('four')")
      expect(journalReads.length).toBe(reads + 1) // the incremental replay of one segment only
      expect(journalReads.at(-1)).toBe(1)
      expect(await db.query("SELECT id FROM tickets ORDER BY id")).toEqual([
        { id: 1 },
        { id: 2 },
        { id: 3 },
        { id: 4 },
      ])
      expect(await control.pushes()).toHaveLength(2)
      expect(await everything(await coldOpen(remote))).toEqual(await everything(db))
    })
  })

  describe("refresh and write coherence on a snapshot-built state (#10 review, round three)", () => {
    const TASKS = "SELECT * FROM tasks ORDER BY id"

    /** The reviewer's schema: a default the visible snapshot does not keep. */
    async function seededTasks() {
      const remote = await lab.remote()
      const writer = await phase1(remote)
      await writer.execute(
        "CREATE TABLE tasks (id STRING PRIMARY KEY, status STRING DEFAULT 'queued')",
      )
      await writer.execute("INSERT INTO tasks (id) VALUES ('first')")
      return { remote, writer }
    }

    /**
     * An authoritative handle on its own cache, as a second process would
     * open it. Its writes publish no visible snapshot, so a refresh onto them
     * has only the journal to build on (with #11 the default policy would
     * publish a matching snapshot with each write instead).
     */
    async function authoritative(remote: BareGitHubRemote): Promise<GitDb> {
      return await coldOpen(remote, NO_SNAPSHOTS)
    }

    /**
     * Records the AlaSQL database each ordinary read runs on (transparent
     * instrumentation of the public read path): whether its `tasks` table
     * carries the journal's primary key, which a state restored from a
     * visible snapshot does not.
     */
    function readRepresentation() {
      const prototype = alasql.Database.prototype as unknown as {
        exec: (this: unknown, sql: string, ...rest: unknown[]) => unknown
      }
      const original = prototype.exec
      const seen: { databaseid: string; faithful: boolean }[] = []
      prototype.exec = function (this: unknown, sql: string, ...rest: unknown[]) {
        if (/^\s*select\b/i.test(sql)) {
          const db = this as {
            databaseid: string
            tables: Record<string, { pk?: { columns: string[] } }>
          }
          seen.push({
            databaseid: db.databaseid,
            faithful: db.tables["tasks"]?.pk?.columns?.[0] === "id",
          })
        }
        return original.call(this, sql, ...rest)
      }
      return {
        restore: () => {
          prototype.exec = original
        },
        /** The representation the next ordinary read of `db` runs on (bypasses the equality index). */
        async of(db: GitDb) {
          const before = seen.length
          await db.query(TASKS)
          return seen.slice(before).at(-1)
        },
      }
    }

    it("does not replay a journal tail on the schema-lossy state of a snapshot-built observer", async () => {
      // Given: the reviewer's reproduction. A Phase 1 writer with default snapshots ...
      const { remote } = await seededTasks()
      const { journalReads, store } = await controlled(remote)
      const observer = await GitDb.open({ store: store() })
      expect(observer.getRevision()?.materialization).toMatchObject({
        kind: "full",
        source: "visibleSnapshot",
      })
      // ... and an authoritative writer that names only `id`, relying on the default.
      const writer = await authoritative(remote)
      await writer.execute("INSERT INTO tasks (id) VALUES ('second')")
      expect(await writer.query(TASKS)).toEqual([
        { id: "first", status: "queued" },
        { id: "second", status: "queued" },
      ])
      const head = await remote.head()

      // When: the snapshot-built observer refreshes.
      const refreshed = await observer.refresh()

      // Then: it rebuilds the revision in full (as a cold open does), says so,
      // and serves the default exactly like a cold reopen.
      expect(refreshed.revision).toBe(head)
      expect(refreshed.materialization).toMatchObject({ kind: "full", source: "journal" })
      expect(refreshed.materialization.replayedMutations).toBe(3)
      expect(refreshed.materialization.fallbackReason).toMatch(/visible snapshot/)
      expect(journalReads.at(-1)).toBe(3) // the whole journal, not only the new segment
      const cold = await authoritative(remote)
      expect(cold.getRevision()?.revision).toBe(head)
      expect(await observer.query(TASKS)).toEqual(await cold.query(TASKS))
      expect(await observer.query(TASKS)).toEqual([
        { id: "first", status: "queued" },
        { id: "second", status: "queued" },
      ])

      // And: now that the installed state is faithful, the next refresh is a
      // genuine incremental replay of only the new segment.
      await writer.execute("INSERT INTO tasks (id) VALUES ('third')")
      const next = await observer.refresh()
      expect(next.materialization).toEqual({
        kind: "incremental",
        replayed: { from: 4, through: 4 },
        replayedMutations: 1,
      })
      expect(journalReads.at(-1)).toBe(1)
      expect(await observer.query(TASKS)).toEqual(await (await authoritative(remote)).query(TASKS))
      // An unchanged ref is still zero work.
      const reads = journalReads.length
      expect((await observer.refresh()).materialization).toEqual({
        kind: "unchanged",
        replayedMutations: 0,
      })
      expect(journalReads.length).toBe(reads)
    })

    it("replays only the new segments on the faithful basis an earlier write built", async () => {
      // Given: a snapshot-built observer whose rejected write built a faithful basis.
      const { remote } = await seededTasks()
      const { control, journalReads, store } = await controlled(remote)
      const observer = await GitDb.open({ store: store() })
      await expect(observer.execute("INSERT INTO tasks (id) VALUES ('first')")).rejects.toThrow(
        "already exists in primary key index",
      )
      expect(journalReads).toEqual([2])
      const writer = await authoritative(remote)
      await writer.execute("INSERT INTO tasks (id) VALUES ('second')")

      // When: it refreshes.
      const refreshed = await observer.refresh()

      // Then: only the new segment is replayed, on that faithful basis, and it matches a cold reopen.
      expect(refreshed.materialization).toEqual({
        basis: "writeBasis",
        kind: "incremental",
        replayed: { from: 3, through: 3 },
        replayedMutations: 1,
      })
      expect(journalReads).toEqual([2, 1])
      expect(await observer.query(TASKS)).toEqual(await (await authoritative(remote)).query(TASKS))
      // ... and later writes reuse it with no rebuild.
      await observer.execute("INSERT INTO tasks (id) VALUES ('third')")
      expect(journalReads).toEqual([2, 1])
      expect(await control.pushes()).toHaveLength(1)
      expect(await observer.query(TASKS)).toEqual(await (await authoritative(remote)).query(TASKS))
    })

    it("keeps ordinary reads on the pre-write state through a rejected write and a held push", async () => {
      // Given: a snapshot-built authoritative handle.
      const { remote } = await seededTasks()
      const { control, hooks, journalReads, store } = await controlled(remote)
      const db = await GitDb.open({ store: store() })
      const representation = readRepresentation()
      try {
        const opened = { revision: db.getRevision(), rows: await db.query(TASKS) }
        const visible = await representation.of(db)
        expect(visible?.faithful).toBe(false)

        // When: its first write is rejected (it rebuilt a faithful basis to check it).
        await expect(db.execute("INSERT INTO tasks (id) VALUES ('first')")).rejects.toThrow(
          "already exists in primary key index",
        )
        expect(journalReads).toEqual([2])

        // Then: ordinary reads still run on the same pre-write representation and revision.
        expect(await representation.of(db)).toEqual(visible)
        expect(db.getRevision()).toEqual(opened.revision)
        expect(await db.query(TASKS)).toEqual(opened.rows)
        expect(await db.query("SELECT * FROM tasks WHERE id = 'first'")).toEqual(opened.rows)

        // When: a transaction's push is held at the remote.
        let release!: () => void
        let held!: () => void
        const pushing = new Promise<void>((resolve) => {
          held = resolve
        })
        hooks.beforePublish = async () => {
          held()
          await new Promise<void>((resolve) => {
            release = resolve
          })
        }
        const write = db.transaction(async (tx) => {
          await tx.execute("INSERT INTO tasks (id) VALUES ('second')")
          // Transaction-local reads see the staged row on the faithful basis.
          return (await tx.execute(TASKS)).rows
        })
        await pushing

        // Then: ordinary reads keep the pre-write schema, rows, indexes and revision.
        expect(await representation.of(db)).toEqual(visible)
        expect(db.getRevision()).toEqual(opened.revision)
        expect(await db.query(TASKS)).toEqual(opened.rows)
        expect(await db.query("SELECT * FROM tasks WHERE id = 'second'")).toEqual([])

        // When: the remote acknowledges it.
        release()
        expect(await write).toEqual([
          { id: "first", status: "queued" },
          { id: "second", status: "queued" },
        ])

        // Then: staged rows, schema, indexes and the revision appear together.
        expect(db.getRevision()?.revision).toBe(await remote.head())
        expect(db.getRevision()?.materialization.kind).toBe("published")
        expect((await representation.of(db))?.faithful).toBe(true)
        expect(await db.query("SELECT * FROM tasks WHERE id = 'second'")).toEqual([
          { id: "second", status: "queued" },
        ])
        expect(journalReads).toEqual([2]) // one basis build for both attempts on that revision
        expect(await control.pushes()).toHaveLength(1)
        expect(await db.query(TASKS)).toEqual(await (await authoritative(remote)).query(TASKS))
      } finally {
        representation.restore()
      }
    })
  })

  describe("a fail-closed reproducibility policy for writes", () => {
    it("refuses a stateful application function before executing, with no push or state change", async () => {
      // Given: the reviewer's stateful function and an authoritative handle.
      let count = 0
      register("GITDB_REVIEW_COUNTER", () => String(++count))
      const remote = await lab.remote()
      const writer = await phase1(remote)
      await writer.execute("CREATE TABLE teams (id STRING PRIMARY KEY, name STRING)")
      const { control, store } = await controlled(remote)
      const db = await GitDb.open({ store: store() })
      const head = await remote.head()
      const before = db.getRevision()

      // When: writes call it in values, predicates, subqueries and transactions.
      const writes = [
        "INSERT INTO teams VALUES (GITDB_REVIEW_COUNTER(), 'x')",
        "INSERT INTO teams VALUES ('t1', UPPER(GITDB_REVIEW_COUNTER()))",
        "INSERT INTO teams SELECT id, name FROM teams WHERE GITDB_REVIEW_COUNTER() = '1'",
        "UPDATE teams SET name = 'x' WHERE id = GITDB_REVIEW_COUNTER()",
        "DELETE FROM teams WHERE id IN (SELECT GITDB_REVIEW_COUNTER() FROM teams)",
        "CREATE TABLE counted (id STRING DEFAULT GITDB_REVIEW_COUNTER())",
        "SELECT * INTO teams FROM teams WHERE name = GITDB_REVIEW_COUNTER()",
      ]
      for (const sql of writes) {
        const refused = await db.execute(sql).catch((e) => e)
        // Then: each is refused before anything executes.
        expect(refused, sql).toBeInstanceOf(SqlExecutionError)
        expect(String(refused.message), sql).toContain("GITDB_REVIEW_COUNTER()")
      }
      await expect(
        db.transaction(async (tx) => {
          await tx.execute("INSERT INTO teams VALUES ('t2', 'ok')")
          await tx.execute("INSERT INTO teams VALUES (GITDB_REVIEW_COUNTER(), 'x')")
        }),
      ).rejects.toThrow("GITDB_REVIEW_COUNTER()")
      expect(count).toBe(0)
      expect(await control.pushes()).toEqual([])
      expect(await remote.head()).toBe(head)
      expect(db.getRevision()).toEqual(before)
      expect(await db.query(TEAMS)).toEqual([])

      // And: ordinary reads may still call it, and a cold read equals the handle's state.
      expect(await db.query("SELECT GITDB_REVIEW_COUNTER() AS n FROM teams")).toEqual([])
      expect(await (await coldOpen(remote)).query(TEAMS)).toEqual(await db.query(TEAMS))
    })

    it("refuses overridden built-ins, and publishes deterministic built-ins reproducibly", async () => {
      const remote = await lab.remote()
      const { control, store } = await controlled(remote)
      const db = await GitDb.open({ store: store() })
      await db.execute("CREATE TABLE teams (id STRING PRIMARY KEY, name STRING)")

      // Given: an application override of a built-in, by the name AlaSQL resolves first.
      let calls = 0
      register("upper", (value: unknown) => `${String(value)}-${++calls}`)
      await expect(db.execute("INSERT INTO teams VALUES ('t1', upper('a'))")).rejects.toThrow(
        "upper()",
      )
      delete (alasql.fn as Record<string, unknown>)["upper"]
      // ... and a replaced built-in implementation.
      const stdlib = (alasql as unknown as { stdlib: Record<string, unknown> }).stdlib
      const original = stdlib["LOWER"]
      stdlib["LOWER"] = (value: string) => `(${value}).toLowerCase() + Math.random()`
      try {
        await expect(db.execute("INSERT INTO teams VALUES ('t1', LOWER('A'))")).rejects.toThrow(
          "has been replaced",
        )
      } finally {
        stdlib["LOWER"] = original
      }
      expect(calls).toBe(0)
      expect(await control.pushes()).toHaveLength(1)

      // When: deterministic built-ins are used in a write.
      await db.execute(
        "INSERT INTO teams VALUES (LOWER('T1'), CONCAT(UPPER('a'), COALESCE(NULL, 'b'), CAST(LENGTH('abc') AS STRING)))",
      )
      // Then: the write publishes and a cold reopen of the exact revision reads the same row.
      expect(await db.query(TEAMS)).toEqual([{ id: "t1", name: "Ab3" }])
      const cold = await coldOpen(remote)
      expect(cold.getRevision()?.revision).toBe(db.getRevision()?.revision)
      expect(await cold.query(TEAMS)).toEqual(await db.query(TEAMS))
    })

    it("refuses writes to a schema created earlier with an unreproducible default", async () => {
      // Given: a legacy Phase 1 schema whose default calls an application function.
      let count = 0
      register("GITDB_REVIEW_COUNTER", () => String(++count))
      const remote = await lab.remote()
      const writer = await phase1(remote, NO_SNAPSHOTS)
      await writer.execute("CREATE TABLE counted (id STRING DEFAULT GITDB_REVIEW_COUNTER(), n INT)")
      await writer.execute("INSERT INTO counted (n) VALUES (1)")
      const { control, store } = await controlled(remote)
      const db = await GitDb.open({ store: store() })
      const opened = count
      const before = await db.query("SELECT * FROM counted")

      // When: a write that names no function at all would still run that default.
      const refused = await db.execute("INSERT INTO counted (n) VALUES (2)").catch((e) => e)

      // Then: it is refused before executing, with no push and no visible change.
      expect(refused).toBeInstanceOf(SqlExecutionError)
      expect(String(refused.message)).toContain("its schema was built by")
      expect(count).toBe(opened)
      expect(await control.pushes()).toEqual([])
      expect(await db.query("SELECT * FROM counted")).toEqual(before)
    })
  })

  describe("mode entry with local-first work on the same cache (#2)", () => {
    it("refuses a remoteAuthoritative open while local-first commits are unpublished, with no side effects", async () => {
      // Given: a local-first handle with an unpublished commit on the shared cache.
      const { remote } = await seededPhase1(NO_SNAPSHOTS)
      const { cache, control, store } = await controlled(remote)
      const localFirst = lab.native({
        bootstrap: "remote",
        cacheDir: cache,
        publication: "localFirst",
        remote: remote.url,
      })
      const local = await GitDb.open({ store: localFirst })
      await local.execute("INSERT INTO teams VALUES ('lf', 'local')")
      const status = await localFirst.readSyncStatus()
      expect(status.pending).toBe(true)
      const head = await remote.head()
      const calls = (await control.calls()).length

      // When: the same cache, remote and ref is opened remote-authoritatively.
      const refused = await GitDb.open({ store: store() }).catch((e) => e)

      // Then: the open is refused before any network operation or cache change.
      expect(refused).toBeInstanceOf(NativeGitModeConflictError)
      expect(String(refused.message)).toContain("not published upstream")
      expect((await control.calls()).slice(calls).join("\n")).not.toMatch(
        / (fetch|push|update-ref) /,
      )
      expect(await control.networkCalls()).toEqual([])
      expect(await remote.head()).toBe(head)
      expect(await localFirst.readSyncStatus()).toEqual(status)
      // ... and local-first operation continues as before.
      await local.execute("INSERT INTO teams VALUES ('lf2', 'local')")
      expect(await local.query("SELECT id FROM teams WHERE id LIKE 'lf%' ORDER BY id")).toEqual([
        { id: "lf" },
        { id: "lf2" },
      ])

      // When: the local-first work is flushed, the open succeeds and one write is one push.
      expect((await localFirst.flush()).status).toBe("confirmed")
      const db = await GitDb.open({ store: store() })
      expect(await db.query("SELECT id FROM teams WHERE id LIKE 'lf%' ORDER BY id")).toEqual([
        { id: "lf" },
        { id: "lf2" },
      ])
      const pushes = (await control.pushes()).length
      await db.execute("INSERT INTO teams VALUES ('ra', 'remote')")
      expect((await control.pushes()).length).toBe(pushes + 1)
      expect(await (await coldOpen(remote)).query(TEAMS)).toEqual(await db.query(TEAMS))
    })

    it("refuses a remoteAuthoritative open while a local-first publication attempt is unresolved", async () => {
      // Given: a local-first attempt recorded but never settled on the shared cache.
      const { remote } = await seededPhase1(NO_SNAPSHOTS)
      const { cache, control, store } = await controlled(remote)
      const localFirst = lab.native({
        bootstrap: "remote",
        cacheDir: cache,
        publication: "localFirst",
        remote: remote.url,
      })
      const local = await GitDb.open({ store: localFirst })
      await local.execute("INSERT INTO teams VALUES ('lf', 'local')")
      expect(await localFirst.syncState.capture()).not.toBeNull()
      const status = await localFirst.readSyncStatus()
      expect(status.inFlight).not.toBeNull()

      // When/Then: the authoritative open is refused with no network operation or change.
      const refused = await GitDb.open({ store: store() }).catch((e) => e)
      expect(refused).toBeInstanceOf(NativeGitModeConflictError)
      expect(String(refused.message)).toContain("unresolved local-first publication attempt")
      expect(await control.networkCalls()).toEqual([])
      expect(await localFirst.readSyncStatus()).toEqual(status)
    })

    it("still opens a cache whose local-first work is all published, and other remotes' work does not count", async () => {
      // Given: local-first work on the same cache but for another remote.
      const { remote } = await seededPhase1(NO_SNAPSHOTS)
      const other = await seededPhase1(NO_SNAPSHOTS)
      const { cache, store } = await controlled(remote)
      const elsewhere = lab.native({
        bootstrap: "remote",
        cacheDir: cache,
        publication: "localFirst",
        remote: other.remote.url,
      })
      await (await GitDb.open({ store: elsewhere })).execute("INSERT INTO teams VALUES ('x', 'y')")
      expect((await elsewhere.readSyncStatus()).pending).toBe(true)

      // When/Then: this remote's authoritative open is unaffected.
      const db = await GitDb.open({ store: store() })
      expect(db.getRevision()?.revision).toBe(await remote.head())
    })
  })
})

describe("a write basis that cannot be rebuilt fails closed", () => {
  type Fake = { readonly staged: number[] }

  /** A minimal revision-aware store serving one fixed revision; counts staging attempts. */
  function fakeStore(input: {
    readonly sequence: number
    readonly journal: readonly string[]
    readonly snapshotRows: readonly Record<string, string>[]
  }) {
    const fake: Fake = { staged: [] }
    const segments = input.journal.map(
      (_, index) => `${String(index + 1).padStart(20, "0")}` as SegmentId,
    )
    const manifest = {
      createdAt: "t",
      logSegments: segments,
      sequence: input.sequence,
      updatedAt: "t",
      version: 2 as const,
    }
    const pinned: GitDbPinnedRevision = {
      confirm: async () => undefined,
      manifest,
      readMutations: async (wanted) =>
        wanted.map((segment) => {
          const index = segments.indexOf(segment)
          return { at: "t", sequence: index + 1, sql: input.journal[index] as string }
        }),
      readVisibleSnapshot: async () => ({
        sequence: input.sequence,
        tables: [{ columns: ["id", "name"], name: "teams", rows: [...input.snapshotRows] }],
      }),
      release: async () => undefined,
      revision: "r1",
      segmentIdentity: (segment) => (segments.includes(segment) ? `id-${segment}` : undefined),
      stage: async () => {
        fake.staged.push(1)
        throw new Error("must not stage")
      },
    }
    const store = {
      capabilities: {
        atomicLocal: false,
        compaction: false,
        conditionalPublication: true,
        encrypted: false,
        locks: false,
        pinnedRevisions: true,
        remote: true,
        treeCommits: true,
        visibleSnapshots: true,
      },
      pinRevision: async () => pinned,
    }
    return { fake, store: store as unknown as Parameters<typeof GitDb.open>[0]["store"] }
  }

  it("refuses writes when the journal was compacted", async () => {
    const { fake, store } = fakeStore({
      journal: [],
      sequence: 2,
      snapshotRows: [{ id: "k", name: "first" }],
    })
    const db = await GitDb.open({ store })
    expect(db.getRevision()?.materialization.source).toBe("visibleSnapshot")
    await expect(db.execute("INSERT INTO teams VALUES ('j', 'x')")).rejects.toBeInstanceOf(
      GitDbRevisionWriteUnavailableError,
    )
    await expect(db.execute("INSERT INTO teams VALUES ('j', 'x')")).rejects.toThrow("compacted")
    expect(fake.staged).toEqual([])
    expect(await db.query(TEAMS)).toEqual([{ id: "k", name: "first" }])
  })

  it("refuses writes when the journal rebuilds different rows than the snapshot serves", async () => {
    const { fake, store } = fakeStore({
      journal: [
        "CREATE TABLE teams (id STRING PRIMARY KEY, name STRING)",
        "INSERT INTO teams VALUES ('k', 'first')",
      ],
      sequence: 2,
      snapshotRows: [{ id: "k", name: "tampered" }],
    })
    const db = await GitDb.open({ store })
    await expect(db.execute("INSERT INTO teams VALUES ('j', 'x')")).rejects.toThrow(
      "rebuilds different rows",
    )
    expect(fake.staged).toEqual([])
    expect(await db.query(TEAMS)).toEqual([{ id: "k", name: "tampered" }])
  })
})
