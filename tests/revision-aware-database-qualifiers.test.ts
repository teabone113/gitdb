import alasql from "alasql"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { SqlExecutionError } from "../src/errors.js"
import {
  GitDb,
  GitDbRevisionWriteUnavailableError,
  type NativeGitPlaintextStore,
  type SnapshotPolicy,
} from "../src/index.js"
import { type BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { gitControl } from "./support/git-control.js"
import { PublicationModeLab } from "./support/publication-modes.js"

/**
 * PR #40 review: a revision-aware database reads and writes only its own
 * pinned state. AlaSQL keeps every database of the process in one registry,
 * so an explicit database qualifier (`otherdb.source`) would read mutable
 * state outside the pinned revision, or write past the staged copy into
 * another database that no rollback restores and no journal reproduces.
 * Every scenario runs two real AlaSQL databases in one process (the handle's
 * own and `OTHER`) against real temporary bare remotes.
 */

const OTHER = "gitdb_review_otherdb"
const NO_SNAPSHOTS: SnapshotPolicy = { mode: "interval", mutations: 1_000 }
const ITEMS = "SELECT * FROM items ORDER BY id"
const QUALIFIER = `names the database ${OTHER}`

type OtherDatabase = InstanceType<typeof alasql.Database>

/** The other in-process database: `source` holds rows to steal, `dest` must stay untouched. */
function otherDatabase(): OtherDatabase {
  const other = new alasql.Database(OTHER)
  other.exec("CREATE TABLE source (id STRING, n INT)")
  other.exec("INSERT INTO source VALUES ('external', 99)")
  other.exec("CREATE TABLE dest (id STRING, n INT)")
  other.exec("CREATE TABLE p (id STRING PRIMARY KEY)")
  return other
}

/** Everything observable of the other database. */
function otherState(other: OtherDatabase) {
  return {
    dest: other.exec("SELECT * FROM dest ORDER BY id"),
    source: other.exec("SELECT * FROM source ORDER BY id"),
    tables: Object.keys(other.tables).sort(),
  }
}

describe("revision-aware SQL never reaches another database (PR #40 review)", {
  timeout: 300_000,
}, () => {
  const lab = new PublicationModeLab(() => undefined)
  let other: OtherDatabase

  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    delete (alasql.databases as Record<string, unknown>)[OTHER]
    await lab.dispose()
  })

  /** An authoritative store whose Git invocations are logged. */
  async function controlled(remote: BareGitHubRemote) {
    const control = await gitControl(await lab.scratch("git"))
    const cache = await lab.cacheDir()
    const store = (): NativeGitPlaintextStore =>
      lab.native({
        cacheDir: cache,
        gitBinary: control.binary,
        publication: "remoteAuthoritative",
        remote: remote.url,
      })
    return { control, store }
  }

  async function coldOpen(remote: BareGitHubRemote): Promise<GitDb> {
    return await GitDb.open({
      store: lab.native({
        cacheDir: await lab.cacheDir(),
        publication: "remoteAuthoritative",
        remote: remote.url,
      }),
    })
  }

  /** A legacy (non-revision-aware) Phase 1 synchronous writer. */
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

  /** An authoritative handle on a published `items` table, with the other database alongside. */
  async function seeded() {
    other = otherDatabase()
    const remote = await lab.remote()
    const { control, store } = await controlled(remote)
    const db = await GitDb.open({ initialize: "ifMissing", store: store() })
    await db.execute("CREATE TABLE items (id STRING PRIMARY KEY, n INT)")
    await db.execute("INSERT INTO items VALUES ('a', 1)")
    await db.execute("CREATE TABLE dest (id STRING, n INT)")
    const pushes = (await control.pushes()).length
    return { control, db, pushes, remote }
  }

  describe("execute and query", () => {
    const refused = [
      // Reads of another database's mutable state.
      `SELECT * FROM ${OTHER}.source`,
      `SELECT * FROM [${OTHER}].[source]`,
      `SELECT * FROM \`${OTHER}\`.\`source\``,
      `SELECT * FROM "${OTHER}"."source"`,
      `SELECT i.id FROM items i JOIN ${OTHER}.source s ON s.id = i.id`,
      `SELECT * FROM items WHERE id IN (SELECT id FROM ${OTHER}.source)`,
      `SELECT * FROM items WHERE EXISTS (SELECT 1 FROM ${OTHER}.source)`,
      `SELECT (SELECT MAX(n) FROM ${OTHER}.source) AS m FROM items`,
      `WITH s AS (SELECT * FROM ${OTHER}.source) SELECT * FROM s`,
      `SELECT id FROM items UNION ALL SELECT id FROM ${OTHER}.source`,
      `SELECT * FROM items OUTER APPLY (SELECT * FROM ${OTHER}.source) AS q`,
      // Writes whose values come from another database.
      `INSERT INTO dest SELECT * FROM ${OTHER}.source`,
      `UPDATE items SET n = (SELECT MAX(n) FROM ${OTHER}.source)`,
      `DELETE FROM items WHERE id IN (SELECT id FROM ${OTHER}.source)`,
      // Writes past the staged copy into another database.
      `INSERT INTO ${OTHER}.dest VALUES ('x', 1)`,
      `UPDATE ${OTHER}.source SET n = 0`,
      `DELETE FROM ${OTHER}.source`,
      `TRUNCATE TABLE ${OTHER}.source`,
      `SELECT * INTO ${OTHER}.dest FROM items`,
      `CREATE TABLE ${OTHER}.created (id STRING)`,
      `DROP TABLE ${OTHER}.source`,
      `ALTER TABLE ${OTHER}.source ADD COLUMN extra STRING`,
      `CREATE INDEX leak ON ${OTHER}.source (n)`,
      // Schema that would keep reaching another database.
      `CREATE VIEW v AS SELECT * FROM ${OTHER}.source`,
      `CREATE VIEW ${OTHER}.v AS SELECT * FROM items`,
      `CREATE TABLE fk (id STRING REFERENCES ${OTHER}.p(id))`,
      `CREATE TABLE fk (id STRING, FOREIGN KEY (id) REFERENCES ${OTHER}.p(id))`,
      // Comments do not hide it.
      `/* c */ -- d\nINSERT INTO dest SELECT * FROM ${OTHER}.source`,
    ]

    it.each(refused)("refuses %s before executing, with no push or change", async (sql) => {
      // Given: a published authoritative handle and the other database.
      const { control, db, pushes, remote } = await seeded()
      const head = await remote.head()
      const revision = db.getRevision()
      const external = otherState(other)

      // When: the SQL names the other database, through execute and through query.
      const executed = await db.execute(sql).catch((e) => e)
      const queried = await db.query(sql).catch((e) => e)

      // Then: both are refused before anything executes ...
      for (const error of [executed, queried]) {
        expect(error, sql).toBeInstanceOf(SqlExecutionError)
        expect(String(error.message), sql).toContain(QUALIFIER)
      }
      // ... the other database is untouched, nothing was pushed or promoted,
      // and the handle's own state is unchanged.
      expect(otherState(other)).toEqual(external)
      expect(await control.pushes()).toHaveLength(pushes)
      expect(await remote.head()).toBe(head)
      expect(db.getRevision()).toEqual(revision)
      expect(await db.query(ITEMS)).toEqual([{ id: "a", n: 1 }])
      expect(await db.query("SELECT * FROM dest")).toEqual([])
    })
  })

  describe("transactions", () => {
    it("refuses qualified reads and writes in a transaction; a caught refusal records nothing", async () => {
      // Given: a published authoritative handle and the other database.
      const { control, db, pushes, remote } = await seeded()
      const external = otherState(other)

      // When: a transaction catches refused qualified SQL between valid writes.
      const caught: unknown[] = []
      await db.transaction(async (tx) => {
        await tx.execute("INSERT INTO items VALUES ('b', 2)")
        for (const sql of [
          `SELECT * FROM ${OTHER}.source`,
          `INSERT INTO dest SELECT * FROM ${OTHER}.source`,
          `INSERT INTO ${OTHER}.dest SELECT * FROM items`,
          `UPDATE ${OTHER}.source SET n = 0`,
        ]) {
          caught.push(await tx.execute(sql).catch((e) => e))
        }
        // Its own staged reads are unaffected.
        expect(await tx.execute("SELECT COUNT(*) AS c FROM items")).toMatchObject({
          rows: [{ c: 2 }],
        })
        await tx.execute("INSERT INTO items VALUES ('c', 3)")
      })

      // Then: each was refused, the other database is untouched, and only the
      // two valid writes were published, as one candidate.
      for (const error of caught) {
        expect(error).toBeInstanceOf(SqlExecutionError)
        expect(String((error as Error).message)).toContain(QUALIFIER)
      }
      expect(otherState(other)).toEqual(external)
      expect(await control.pushes()).toHaveLength(pushes + 1)
      expect(await db.query("SELECT * FROM dest")).toEqual([])
      const cold = await coldOpen(remote)
      expect(cold.getRevision()?.revision).toBe(db.getRevision()?.revision)
      expect(await cold.query(ITEMS)).toEqual(await db.query(ITEMS))
      expect(await db.query(ITEMS)).toEqual([
        { id: "a", n: 1 },
        { id: "b", n: 2 },
        { id: "c", n: 3 },
      ])
    })

    it("rolls back the whole transaction on an uncaught qualified write, with no push", async () => {
      // Given: a published authoritative handle and the other database.
      const { control, db, pushes, remote } = await seeded()
      const head = await remote.head()
      const revision = db.getRevision()
      const external = otherState(other)

      // When: a qualified write fails the transaction after a staged write.
      const failed = await db
        .transaction(async (tx) => {
          await tx.execute("INSERT INTO items VALUES ('b', 2)")
          await tx.execute(`INSERT INTO ${OTHER}.dest SELECT * FROM items`)
        })
        .catch((e) => e)

      // Then: it rolls back: nothing staged survives, nothing reached the other database.
      expect(failed).toBeInstanceOf(SqlExecutionError)
      expect(String(failed.message)).toContain(QUALIFIER)
      expect(otherState(other)).toEqual(external)
      expect(await control.pushes()).toHaveLength(pushes)
      expect(await remote.head()).toBe(head)
      expect(db.getRevision()).toEqual(revision)
      expect(await db.query(ITEMS)).toEqual([{ id: "a", n: 1 }])
    })
  })

  describe("ordinary SQL keeps working", () => {
    it("serves aliases, table-qualified columns, quoting, literals, CTEs and joins, and publishes", async () => {
      // Given: a published authoritative handle and the other database.
      const { control, db, pushes, remote } = await seeded()
      const external = otherState(other)

      // When/Then: reads that only look like qualifiers run on the pinned state.
      const reads: readonly [string, unknown][] = [
        ["SELECT i.id, i.n FROM items AS i WHERE i.n = 1", [{ id: "a", n: 1 }]],
        ["SELECT items.id FROM items", [{ id: "a" }]],
        ['SELECT "id" FROM "items"', [{ id: "a" }]],
        ["SELECT [id] FROM [items]", [{ id: "a" }]],
        ["SELECT `id` FROM `items`", [{ id: "a" }]],
        [`SELECT '${OTHER}.source' AS t FROM items`, [{ t: `${OTHER}.source` }]],
        [`-- ${OTHER}.source\nSELECT id FROM items /* ${OTHER}.dest */`, [{ id: "a" }]],
        ["WITH s AS (SELECT * FROM items) SELECT s.id FROM s", [{ id: "a" }]],
        [
          "SELECT a.id FROM items a JOIN items b ON b.id = a.id WHERE a.id IN (SELECT id FROM items)",
          [{ id: "a" }],
        ],
      ]
      for (const [sql, rows] of reads) {
        expect(await db.query(sql), sql).toEqual(rows)
      }

      // When: writes use the same shapes.
      await db.execute(
        `INSERT INTO dest SELECT i.id, i.n FROM items AS i WHERE i.id <> '${OTHER}.source'`,
      )
      await db.transaction(async (tx) => {
        await tx.execute("UPDATE items SET n = 5 WHERE id = 'a'")
        await tx.execute("INSERT INTO dest SELECT d.id, d.n + 1 AS n FROM dest AS d WHERE d.n = 1")
      })

      // Then: they published, matching a cold reopen, and the other database is untouched.
      expect(await control.pushes()).toHaveLength(pushes + 2)
      expect(await db.query("SELECT * FROM dest ORDER BY n")).toEqual([
        { id: "a", n: 1 },
        { id: "a", n: 2 },
      ])
      expect(await db.query(ITEMS)).toEqual([{ id: "a", n: 5 }])
      const cold = await coldOpen(remote)
      expect(cold.getRevision()?.revision).toBe(db.getRevision()?.revision)
      expect(await cold.query(ITEMS)).toEqual([{ id: "a", n: 5 }])
      expect(await cold.query("SELECT * FROM dest ORDER BY n")).toEqual(
        await db.query("SELECT * FROM dest ORDER BY n"),
      )
      expect(otherState(other)).toEqual(external)
    })
  })

  describe("persisted history is never replayed into another database", () => {
    /**
     * A legacy Phase 1 history whose second entry wrote into the other
     * database when it ran (legacy SQL is not classified). The other
     * database is then reset, so a replay of that entry would show.
     */
    async function qualifiedLegacyHistory(snapshotPolicy?: SnapshotPolicy) {
      other = otherDatabase()
      const remote = await lab.remote()
      const writer = await phase1(remote, snapshotPolicy)
      await writer.execute("CREATE TABLE items (id STRING PRIMARY KEY, n INT)")
      await writer.execute(`INSERT INTO ${OTHER}.dest VALUES ('replayed', 1)`)
      await writer.execute("INSERT INTO items VALUES ('a', 1)")
      expect(other.exec("SELECT * FROM dest")).toEqual([{ id: "replayed", n: 1 }])
      other.exec("DELETE FROM dest")
      return { remote, writer }
    }

    it("refuses a journal open before replaying any of it", async () => {
      // Given: the qualified history, without visible snapshots.
      const { remote } = await qualifiedLegacyHistory(NO_SNAPSHOTS)
      const external = otherState(other)

      // When: an authoritative open replays the journal.
      const { control, store } = await controlled(remote)
      const opened = await GitDb.open({ store: store() }).catch((e) => e)

      // Then: it fails closed and the other database was not written.
      expect(otherState(other)).toEqual(external)
      expect(opened).toBeInstanceOf(SqlExecutionError)
      expect(String(opened.message)).toContain(QUALIFIER)
      expect(String(opened.message)).toContain("journal sequence 2")
      expect(await control.pushes()).toEqual([])
    })

    it("refuses a refresh onto it and keeps the installed revision", async () => {
      // Given: an authoritative handle on a safe revision of a legacy history.
      other = otherDatabase()
      const remote = await lab.remote()
      const writer = await phase1(remote, NO_SNAPSHOTS)
      await writer.execute("CREATE TABLE items (id STRING PRIMARY KEY, n INT)")
      await writer.execute("INSERT INTO items VALUES ('a', 1)")
      const { control, store } = await controlled(remote)
      const db = await GitDb.open({ store: store() })
      expect(db.getRevision()?.materialization.source).toBe("journal")
      const revision = db.getRevision()

      // And: the legacy writer appends an entry that writes into the other database.
      await writer.execute(`INSERT INTO ${OTHER}.dest VALUES ('replayed', 1)`)
      other.exec("DELETE FROM dest")
      const external = otherState(other)

      // When: the handle refreshes (incrementally, falling back to full).
      const refreshed = await db.refresh().catch((e) => e)

      // Then: it fails closed, the other database was not written, and the
      // handle still serves the installed revision.
      expect(otherState(other)).toEqual(external)
      expect(refreshed).toBeInstanceOf(SqlExecutionError)
      expect(String(refreshed.message)).toContain(QUALIFIER)
      expect(db.getRevision()).toEqual(revision)
      expect(await db.query(ITEMS)).toEqual([{ id: "a", n: 1 }])
      expect(await control.pushes()).toEqual([])
    })

    it("refuses to rebuild a write basis from it, with no push", async () => {
      // Given: the qualified history with default (every-mutation) visible snapshots.
      const { remote } = await qualifiedLegacyHistory()
      const { control, store } = await controlled(remote)
      const db = await GitDb.open({ store: store() })
      expect(db.getRevision()?.materialization.source).toBe("visibleSnapshot")
      const head = await remote.head()
      const revision = db.getRevision()
      const external = otherState(other)

      // When: a valid write needs a faithful basis rebuilt from the journal.
      const refused = await db.execute("INSERT INTO items VALUES ('b', 2)").catch((e) => e)

      // Then: it fails closed, with nothing written anywhere.
      expect(otherState(other)).toEqual(external)
      expect(refused).toBeInstanceOf(GitDbRevisionWriteUnavailableError)
      expect(String(refused.message)).toContain(QUALIFIER)
      expect(await control.pushes()).toEqual([])
      expect(await remote.head()).toBe(head)
      expect(db.getRevision()).toEqual(revision)
      expect(await db.query(ITEMS)).toEqual([{ id: "a", n: 1 }])
    })

    it("refuses to restore a visible snapshot table whose name is a qualified name", async () => {
      // Given: a legacy table literally named `<other>.leak` (a quoted
      // identifier), whose visible snapshot records that name.
      other = otherDatabase()
      const remote = await lab.remote()
      const writer = await phase1(remote)
      await writer.execute(`CREATE TABLE [${OTHER}.leak] (id STRING)`)
      await writer.execute(`INSERT INTO [${OTHER}.leak] VALUES ('x')`)
      const external = otherState(other)

      // When: an authoritative open restores that snapshot.
      const opened = await coldOpen(remote).catch((e) => e)

      // Then: it fails closed instead of creating and filling `leak` in the other database.
      expect(otherState(other)).toEqual(external)
      expect(opened).toBeInstanceOf(SqlExecutionError)
      expect(String(opened.message)).toContain(QUALIFIER)
    })

    it("still opens, refreshes and writes on legacy history without qualifiers", async () => {
      // Given: legacy SQL a revision-aware write would refuse (it is not
      // reproducible), but that names no other database.
      other = otherDatabase()
      const remote = await lab.remote()
      const writer = await phase1(remote, NO_SNAPSHOTS)
      await writer.execute("CREATE TABLE items (id STRING PRIMARY KEY, n INT)")
      await writer.execute("INSERT INTO items VALUES ('a', 1)")
      await writer.execute("INSERT INTO items VALUES ('b', 2)")
      await writer.execute("UPDATE items SET n = n WHERE RANDOM() >= 0")
      const { control, store } = await controlled(remote)

      // When/Then: it opens by journal replay, refreshes and writes.
      const db = await GitDb.open({ store: store() })
      expect(db.getRevision()?.materialization).toMatchObject({ replayedMutations: 4 })
      await writer.execute("UPDATE items SET n = n + 10 WHERE id = 'a'")
      expect((await db.refresh()).materialization.kind).toBe("incremental")
      await db.execute("INSERT INTO items VALUES ('c', 3)")
      expect(await control.pushes()).toHaveLength(1)
      expect(await db.query(ITEMS)).toEqual([
        { id: "a", n: 11 },
        { id: "b", n: 2 },
        { id: "c", n: 3 },
      ])
      expect(await (await coldOpen(remote)).query(ITEMS)).toEqual(await db.query(ITEMS))
    })
  })
})
