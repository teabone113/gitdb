import { readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { z } from "zod"
import { canonicalJson } from "../scripts/structured-journal/logical-state.mjs"
import {
  defineTable,
  GitDb,
  GitDbJournalFormatError,
  NativeGitPlaintextStore,
  type SnapshotPolicy,
} from "../src/index.js"
import { runGit } from "../src/native-git/git-cli.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { replayStoredDatabase, SPEC_DIR, validateSchema } from "./structured-journal-reference.js"
import { type GitControl, gitControl } from "./support/git-control.js"
import {
  changedPaths,
  cleanup,
  commitsSince,
  filesAt,
  remoteFiles,
  scratch,
  storedDatabase,
} from "./support/structured-journal.js"

/**
 * Structured journal capture (#35) through the ordinary GitDb API on native
 * Git stores opted in with `journal: "structured"`: recorded operations are
 * the engine's resolved effects in execution order, one canonical envelope
 * per logical transaction is published atomically with the version 3
 * manifest, refused effects publish nothing, and every published database
 * is replayed by the independent test-only reference reader to the same
 * logical-state digest as the writing handle.
 */

const NEVER: SnapshotPolicy = { mode: "interval", mutations: 1_000_000_000 }

type Example = {
  readonly sql: readonly string[]
  readonly database: {
    readonly manifest: { readonly logSegments: readonly string[]; readonly sequence: number }
    readonly segments: Readonly<
      Record<
        string,
        {
          readonly firstSequence: number
          readonly lastSequence: number
          readonly operations: readonly unknown[]
          readonly group?: { readonly id: string }
        }
      >
    >
  }
  readonly expected: { readonly stateDigest: string; readonly sequence: number }
}

function example(name: string): Example {
  return JSON.parse(readFileSync(join(SPEC_DIR, "examples", name), "utf8")) as Example
}

/**
 * The example SQL as GitDB runs it. Example 01's informative SQL inserts a
 * NULL into an INT column positionally, which AlaSQL 4.17.3 stores as NaN
 * (`+undefined`; see "stores the engine's NaN for a positional NULL"), so
 * its documents are produced by the equivalent column-list INSERT, which
 * stores NULL.
 */
function exampleSql(sql: readonly string[]): readonly string[] {
  return sql.map((line) =>
    line === "INSERT INTO people VALUES ('p1', 'Ada', 36), ('p2', 'Grace', NULL)"
      ? "INSERT INTO people (id, name, age) VALUES ('p1', 'Ada', 36), ('p2', 'Grace', NULL)"
      : line,
  )
}

/** An example's SQL as logical transactions: one per call, then one for everything after `-- one transaction:`. */
function exampleTransactions(sql: readonly string[]): readonly (readonly string[])[] {
  const marker = sql.findIndex((line) => line.startsWith("-- one transaction"))
  const single = (marker < 0 ? sql : sql.slice(0, marker)).filter((line) => !line.startsWith("--"))
  const grouped = marker < 0 ? [] : sql.slice(marker + 1).filter((line) => !line.startsWith("--"))
  return [...single.map((line) => [line]), ...(grouped.length > 0 ? [grouped] : [])]
}

type Opened = {
  readonly db: GitDb
  readonly store: NativeGitPlaintextStore
  readonly cacheDir: string
  readonly control: GitControl
}

/** A structured (or SQL) local-first database on a fresh cache of `remote`, bootstrapped from it. */
async function localFirst(
  remote: BareGitHubRemote,
  options: {
    readonly journal?: "sql" | "structured"
    readonly snapshotPolicy?: SnapshotPolicy
    readonly cacheDir?: string
  } = {},
): Promise<Opened> {
  const cacheDir = options.cacheDir ?? join(await scratch("cache"), "cache.git")
  const control = await gitControl(await scratch("git"))
  const store = new NativeGitPlaintextStore({
    bootstrap: "remote",
    cacheDir,
    gitBinary: control.binary,
    journal: options.journal ?? "structured",
    publication: "localFirst",
    remote: remote.url,
  })
  const db = await GitDb.open({ snapshotPolicy: options.snapshotPolicy ?? NEVER, store })
  return { cacheDir, control, db, store }
}

async function newRemote(): Promise<BareGitHubRemote> {
  const remote = await BareGitHubRemote.create()
  cleanup.push(() => remote.dispose())
  return remote
}

async function localTip(opened: Opened): Promise<string> {
  return (
    await runGit(["--git-dir", opened.cacheDir, "rev-parse", opened.store.localCommittedRef])
  ).stdout
    .toString("utf8")
    .trim()
}

async function localDatabase(opened: Opened) {
  const files = await filesAt(opened.cacheDir, await localTip(opened))
  return { files, stored: storedDatabase(files) }
}

/** The reference reader's digest of the local committed bytes equals the handle's own state digest. */
async function expectReplayMatches(opened: Opened) {
  const { files, stored } = await localDatabase(opened)
  const replay = replayStoredDatabase(stored)
  expect(replay.digest).toBe(await opened.db.getEngine().logicalStateDigest())
  for (const [path, content] of files) {
    if (path === "manifest.json" || path.startsWith("log/")) {
      // Every structured document is canonical and schema-valid.
      expect(canonicalJson(JSON.parse(content)), path).toBe(content)
      expect(validateSchema(JSON.parse(content)), path).toEqual([])
    }
  }
  return { files, replay, stored }
}

function envelope(files: ReadonlyMap<string, string>, sequence: number) {
  const content = files.get(`log/${sequence.toString().padStart(20, "0")}.structured.json`)
  if (content === undefined) throw new Error(`no envelope at ${sequence}`)
  return JSON.parse(content) as {
    readonly id: string
    readonly firstSequence: number
    readonly lastSequence: number
    readonly operations: readonly Record<string, unknown>[]
    readonly group?: { readonly id: string }
  }
}

describe("structured journal capture (#35)", { timeout: 600_000 }, () => {
  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    for (const dispose of cleanup.splice(0).reverse()) await dispose()
  })

  describe("normative examples", () => {
    it.each([
      "01-insert.json",
      "02-update.json",
      "03-delete.json",
      "04-multi-statement-transaction.json",
      "06-generated-values.json",
      "07-keyless-table.json",
      "08-cascading-effects.json",
    ])("%s: records exactly the example's operations and sequences", async (name) => {
      const spec = example(name)
      const opened = await localFirst(await newRemote())
      for (const transaction of exampleTransactions(exampleSql(spec.sql))) {
        if (transaction.length === 1) {
          await opened.db.execute(transaction[0] as string)
        } else {
          await opened.db.transaction(async (tx) => {
            for (const sql of transaction) await tx.execute(sql)
          })
        }
      }
      const { files, replay } = await expectReplayMatches(opened)
      const manifest = JSON.parse(files.get("manifest.json") as string)
      expect(manifest.logSegments).toEqual(spec.database.manifest.logSegments)
      expect(manifest.sequence).toBe(spec.database.manifest.sequence)
      for (const [segment, expected] of Object.entries(spec.database.segments)) {
        const written = envelope(files, Number(segment))
        expect(written.firstSequence, segment).toBe(expected.firstSequence)
        expect(written.lastSequence, segment).toBe(expected.lastSequence)
        expect(canonicalJson(written.operations), segment).toBe(canonicalJson(expected.operations))
        expect(written.id).toMatch(/^[0-9a-f]{32}$/)
        expect(written.group).toBeUndefined()
      }
      expect(replay.digest).toBe(spec.expected.stateDigest)
      expect(replay.sequence).toBe(spec.expected.sequence)
    })

    it("05-schema-evolution: records the supported prefix and refuses the rest before publication", async () => {
      const spec = example("05-schema-evolution.json")
      const opened = await localFirst(await newRemote())
      const supported = spec.sql.slice(0, 4)
      for (const sql of supported) await opened.db.execute(sql)
      const before = await localTip(opened)
      for (const sql of [
        "ALTER TABLE orders RENAME COLUMN note TO memo",
        "DROP INDEX orders_status",
        "ALTER TABLE orders RENAME TO purchases",
        "ALTER TABLE orders DROP COLUMN note",
      ]) {
        await expect(opened.db.execute(sql), sql).rejects.toThrow(
          /not accepted by the structured writer yet|outside the structured writer's supported subset/,
        )
      }
      expect(await localTip(opened)).toBe(before)
      const { files } = await expectReplayMatches(opened)
      for (const [segment, expected] of Object.entries(spec.database.segments).slice(0, 4)) {
        expect(canonicalJson(envelope(files, Number(segment)).operations)).toBe(
          canonicalJson(expected.operations),
        )
      }
      // The supported writes still continue, numbered on.
      await opened.db.execute("UPDATE orders SET note = 'gift' WHERE id = 2")
      expect(envelope((await localDatabase(opened)).files, 5).operations).toEqual([
        {
          after: { note: "gift" },
          before: { note: null },
          key: [2],
          op: "update",
          table: "orders",
        },
      ])
      // CREATE TABLE IF NOT EXISTS on an existing table resolves to no effect,
      // and is still published (SPEC.md §9, example 05 sequence 12).
      await opened.db.execute("CREATE TABLE IF NOT EXISTS orders (id INT PRIMARY KEY)")
      expect(envelope((await localDatabase(opened)).files, 6).operations).toEqual([])
      await expectReplayMatches(opened)
    })
  })

  describe("resolved values and identities", () => {
    it("records composite keys, key changes, NULLs, defaults and repeated effects on one row", async () => {
      const opened = await localFirst(await newRemote())
      const { db } = opened
      await db.execute(
        "CREATE TABLE stock (site STRING, sku STRING, qty INT DEFAULT 1, note STRING, PRIMARY KEY (site, sku))",
      )
      await db.transaction(async (tx) => {
        await tx.execute("INSERT INTO stock (site, sku) VALUES ('syd', 'a')")
        await tx.execute("UPDATE stock SET qty = qty + 1 WHERE site = 'syd'")
        await tx.execute("UPDATE stock SET qty = qty + 1 WHERE site = 'syd'")
        await tx.execute("UPDATE stock SET sku = 'b', note = NULL WHERE sku = 'a'")
        await tx.execute("UPDATE stock SET qty = 3 WHERE sku = 'b'")
        await tx.execute("UPDATE stock SET qty = 3 WHERE sku = 'b'")
      })
      const { files } = await expectReplayMatches(opened)
      const written = envelope(files, 7)
      expect(written.firstSequence).toBe(2)
      expect(written.operations).toEqual([
        { op: "insert", row: { note: null, qty: 1, site: "syd", sku: "a" }, table: "stock" },
        { after: { qty: 2 }, before: { qty: 1 }, key: ["syd", "a"], op: "update", table: "stock" },
        { after: { qty: 3 }, before: { qty: 2 }, key: ["syd", "a"], op: "update", table: "stock" },
        // The NULL note did not change, so only the key column is recorded.
        {
          after: { sku: "b" },
          before: { sku: "a" },
          key: ["syd", "a"],
          op: "update",
          table: "stock",
        },
        // qty = 3 already: a matching update that changes nothing records nothing.
      ])
      expect(await db.query("SELECT * FROM stock")).toEqual([
        { note: null, qty: 3, site: "syd", sku: "b" },
      ])
    })

    it("allocates stable row ids for duplicate rows of a keyless table across transactions", async () => {
      const opened = await localFirst(await newRemote())
      const { db } = opened
      await db.execute("CREATE TABLE events (kind STRING, n INT)")
      await db.execute("INSERT INTO events VALUES ('a', 1), ('a', 1)")
      await db.execute("UPDATE events SET n = 2 WHERE kind = 'a'")
      await db.execute("DELETE FROM events WHERE n = 2")
      await db.execute("INSERT INTO events VALUES ('a', 1)")
      await db.execute("DROP TABLE events")
      // An independent creation of the same name starts its own row ids.
      await db.execute("CREATE TABLE events (kind STRING, n INT)")
      await db.execute("INSERT INTO events VALUES ('b', 1)")
      const { files } = await expectReplayMatches(opened)
      expect(envelope(files, 2).operations).toEqual([
        { op: "insert", rid: 1, row: { kind: "a", n: 1 }, table: "events" },
        { op: "insert", rid: 2, row: { kind: "a", n: 1 }, table: "events" },
      ])
      expect(envelope(files, 3).operations.map((op) => op["rid"])).toEqual([1, 2])
      expect(envelope(files, 4).operations.map((op) => [op["op"], op["rid"]])).toEqual([
        ["delete", 1],
        ["delete", 2],
      ])
      expect(envelope(files, 5).operations).toEqual([
        { op: "insert", rid: 3, row: { kind: "a", n: 1 }, table: "events" },
      ])
      expect(envelope(files, 6).operations).toEqual([
        { op: "dropTable", rowCount: 1, table: "events" },
      ])
      expect(envelope(files, 8).operations).toEqual([
        { op: "insert", rid: 1, row: { kind: "b", n: 1 }, table: "events" },
      ])
    })

    it("records TRUNCATE and unconditional DELETE as one delete per row, in physical order", async () => {
      const opened = await localFirst(await newRemote())
      const { db } = opened
      await db.execute("CREATE TABLE k (id INT PRIMARY KEY)")
      await db.execute("CREATE TABLE r (v STRING)")
      await db.execute("INSERT INTO k VALUES (2), (1)")
      await db.execute("INSERT INTO r VALUES ('x'), ('x')")
      await db.transaction(async (tx) => {
        await tx.execute("DELETE FROM k")
        await tx.execute("TRUNCATE TABLE r")
        await tx.execute("INSERT INTO r VALUES ('y')")
      })
      const { files } = await expectReplayMatches(opened)
      expect(envelope(files, 7).operations).toEqual([
        { before: { id: 2 }, key: [2], op: "delete", table: "k" },
        { before: { id: 1 }, key: [1], op: "delete", table: "k" },
        { before: { v: "x" }, op: "delete", rid: 1, table: "r" },
        { before: { v: "x" }, op: "delete", rid: 2, table: "r" },
        { op: "insert", rid: 3, row: { v: "y" }, table: "r" },
      ])
    })

    it("records INSERT OR REPLACE and INSERT … SELECT as the rows the engine stored", async () => {
      const opened = await localFirst(await newRemote())
      const { db } = opened
      await db.execute("CREATE TABLE src (id INT PRIMARY KEY, v STRING)")
      await db.execute("CREATE TABLE dst (id INT PRIMARY KEY, v STRING)")
      await db.execute("INSERT INTO src VALUES (1, 'a'), (2, 'b')")
      await db.execute("INSERT INTO dst SELECT * FROM src WHERE id = 1")
      await db.execute("INSERT OR REPLACE INTO dst VALUES (1, 'z')")
      const { files } = await expectReplayMatches(opened)
      expect(envelope(files, 4).operations).toEqual([
        { op: "insert", row: { id: 1, v: "a" }, table: "dst" },
      ])
      expect(envelope(files, 5).operations).toEqual([
        { after: { v: "z" }, before: { v: "a" }, key: [1], op: "update", table: "dst" },
      ])
    })

    it("encodes binary64 values exactly, including negative zero, infinities and NaN", async () => {
      const opened = await localFirst(await newRemote())
      const { db } = opened
      // Not `text`: GitDB's normalizer rewrites the word TEXT to STRING, column names included.
      await db.execute(
        "CREATE TABLE samples (id STRING PRIMARY KEY, num FLOAT, label STRING, flag BOOL)",
      )
      await db.execute(
        "INSERT INTO samples VALUES ('sum', 0.1 + 0.2, 'é', TRUE), ('big', 1000000000000000000000, '', FALSE), ('nz', 0 * -1, NULL, NULL), ('inf', 1 / 0, 'x', NULL), ('ninf', -1 / 0, 'x', NULL), ('nan', SQRT(-1), 'x', NULL), ('loose', '12', 1.5, 1)",
      )
      await db.execute("UPDATE samples SET num = '12' WHERE id = 'loose'")
      // Indexed lookups and scans return the stored values alike.
      expect(await db.query("SELECT * FROM samples WHERE id = 'nan'")).toEqual([
        { flag: null, id: "nan", label: "x", num: Number.NaN },
      ])
      expect(await db.query("SELECT id, num FROM samples WHERE num < 0 ORDER BY id")).toEqual([
        { id: "ninf", num: Number.NEGATIVE_INFINITY },
      ])
      const { files } = await expectReplayMatches(opened)
      const rows = Object.fromEntries(
        envelope(files, 2).operations.map((op) => {
          const row = op["row"] as Record<string, unknown>
          return [row["id"], row]
        }),
      )
      expect(rows["sum"]).toEqual({ flag: true, id: "sum", label: "é", num: 0.30000000000000004 })
      expect(rows["big"]).toEqual({ flag: false, id: "big", label: "", num: 1e21 })
      expect(rows["nz"]?.["num"]).toEqual({ $float: "-0" })
      expect(rows["inf"]?.["num"]).toEqual({ $float: "Infinity" })
      expect(rows["ninf"]?.["num"]).toEqual({ $float: "-Infinity" })
      expect(rows["nan"]?.["num"]).toEqual({ $float: "NaN" })
      // Declared types are advisory: values keep the JSON type the engine
      // stored. Its positional INSERT coerces numeric columns ('12' → 12);
      // its UPDATE does not.
      expect(rows["loose"]).toEqual({ flag: 1, id: "loose", label: 1.5, num: 12 })
      expect(envelope(files, 3).operations).toEqual([
        {
          after: { num: "12" },
          before: { num: 12 },
          key: ["loose"],
          op: "update",
          table: "samples",
        },
      ])
    })

    it("stores the engine's NaN for a positional NULL in a numeric column, and NULL otherwise", async () => {
      const opened = await localFirst(await newRemote())
      const { db } = opened
      await db.execute("CREATE TABLE t (id STRING PRIMARY KEY, n INT, s STRING)")
      // AlaSQL compiles a positional numeric value as `+value`, so NULL becomes NaN.
      await db.execute("INSERT INTO t VALUES ('positional', NULL, NULL)")
      await db.execute("INSERT INTO t (id, n, s) VALUES ('listed', NULL, NULL)")
      const { files } = await expectReplayMatches(opened)
      expect(envelope(files, 2).operations).toEqual([
        { op: "insert", row: { id: "positional", n: { $float: "NaN" }, s: null }, table: "t" },
      ])
      expect(envelope(files, 3).operations).toEqual([
        { op: "insert", row: { id: "listed", n: null, s: null }, table: "t" },
      ])
    })

    it("records identity counters after each statement, including the jump after an explicit value", async () => {
      const opened = await localFirst(await newRemote())
      const { db } = opened
      await db.execute("CREATE TABLE t (id INT IDENTITY(1,1) PRIMARY KEY, name STRING)")
      await db.execute("INSERT INTO t (name) VALUES ('a'), ('b')")
      await db.execute(
        "INSERT INTO t (id, name) VALUES (7, 'c'); INSERT INTO t (name) VALUES ('d')",
      )
      const { files } = await expectReplayMatches(opened)
      expect(envelope(files, 2).operations).toEqual([
        { op: "insert", row: { id: 1, name: "a" }, table: "t" },
        { op: "insert", row: { id: 2, name: "b" }, table: "t" },
        { column: "id", next: 3, op: "setIdentity", table: "t" },
      ])
      expect(envelope(files, 3).operations).toEqual([
        { op: "insert", row: { id: 7, name: "c" }, table: "t" },
        { column: "id", next: 8, op: "setIdentity", table: "t" },
        { op: "insert", row: { id: 8, name: "d" }, table: "t" },
        { column: "id", next: 9, op: "setIdentity", table: "t" },
      ])
    })
  })

  describe("schema changes", () => {
    it("records constraints, defaults, identities, indexes and added columns as declared", async () => {
      const opened = await localFirst(await newRemote())
      const { db } = opened
      await db.execute("CREATE TABLE p (id STRING PRIMARY KEY)")
      await db.execute(
        "CREATE TABLE c (id INT IDENTITY(10,5) PRIMARY KEY, pid STRING REFERENCES p(id), email TEXT UNIQUE, qty INT NOT NULL DEFAULT 0 CHECK (qty >= 0), price DECIMAL(10,2), raw, CHECK (qty < 1000), UNIQUE (pid, qty))",
      )
      await db.execute("CREATE UNIQUE INDEX c_price ON c (price)")
      await db.execute("CREATE INDEX c_pid ON c (pid, qty)")
      await db.execute("ALTER TABLE c ADD COLUMN memo VARCHAR(20)")
      const { files } = await expectReplayMatches(opened)
      expect(envelope(files, 2).operations).toEqual([
        {
          op: "createTable",
          schema: {
            checks: ["qty >= 0", "qty < 1000"],
            columns: [
              { name: "id", notNull: false, type: "INT" },
              { name: "pid", notNull: false, type: "STRING" },
              { name: "email", notNull: false, type: "STRING" },
              { default: 0, name: "qty", notNull: true, type: "INT" },
              { name: "price", notNull: false, type: "DECIMAL(10,2)" },
              { name: "raw", notNull: false, type: null },
            ],
            foreignKeys: [{ columns: ["pid"], references: { columns: ["id"], table: "p" } }],
            identity: { column: "id", seed: 10, step: 5 },
            primaryKey: ["id"],
            uniques: [["email"], ["pid", "qty"]],
          },
          table: "c",
        },
      ])
      expect(envelope(files, 3).operations).toEqual([
        {
          index: { columns: ["price"], name: "c_price", unique: true },
          op: "createIndex",
          table: "c",
        },
      ])
      expect(envelope(files, 4).operations).toEqual([
        {
          index: { columns: ["pid", "qty"], name: "c_pid", unique: false },
          op: "createIndex",
          table: "c",
        },
      ])
      expect(envelope(files, 5).operations).toEqual([
        { column: { name: "memo", notNull: false, type: "STRING" }, op: "addColumn", table: "c" },
      ])
      // Constraints keep the engine's behavior.
      await expect(db.execute("INSERT INTO c (pid, qty) VALUES ('missing', 1)")).rejects.toThrow(
        /Foreign key/,
      )
      await expect(db.execute("INSERT INTO c (qty) VALUES (-1)")).rejects.toThrow(/CHECK/)
    })

    it.each([
      ["CREATE VIEW v AS SELECT 1 AS x", /views/],
      [
        "CREATE TABLE c (id STRING, pid STRING REFERENCES p(id) ON DELETE CASCADE)",
        /referential action/,
      ],
      [
        "CREATE TABLE c (id STRING, pid STRING, FOREIGN KEY (pid) REFERENCES p(id) ON UPDATE CASCADE)",
        /referential action/,
      ],
      ["ALTER TABLE p ADD COLUMN n INT DEFAULT 1", /PG-5/],
      ["ALTER TABLE p ADD COLUMN n INT NOT NULL", /PG-5/],
      ["CREATE TABLE log (x INT)", /reserved/],
      ["CREATE TABLE LOG (x INT)", /reserved/],
      ["CREATE TABLE P (x INT)", /ignoring ASCII case/],
      ["CREATE TABLE d (x INT DEFAULT 1 + 1)", /expression default|revision-aware/],
      ["DROP TABLE p", /references by a foreign key/],
      ["SELECT * INTO q FROM p", /SELECT … INTO/],
      ["INSERT INTO p DEFAULT VALUES", /DEFAULT VALUES/],
      ["INSERT INTO p VALUES (NULL)", /NULL primary-key value/],
      ["CREATE TABLE d (x INT, y INT AS (x))", /./],
    ])("refuses %s before anything is published", async (sql, reason) => {
      const opened = await localFirst(await newRemote())
      const { db } = opened
      await db.execute("CREATE TABLE p (id STRING PRIMARY KEY)")
      await db.execute("CREATE TABLE c0 (id STRING, pid STRING REFERENCES p(id))")
      const before = await localTip(opened)
      const digest = await db.getEngine().logicalStateDigest()
      await expect(db.execute(sql)).rejects.toThrow(reason)
      expect(await localTip(opened)).toBe(before)
      expect(await db.getEngine().logicalStateDigest()).toBe(digest)
      // The handle keeps working and numbering on.
      await db.execute("INSERT INTO p VALUES ('ok')")
      const { files } = await expectReplayMatches(opened)
      expect(envelope(files, 3).operations).toEqual([
        { op: "insert", row: { id: "ok" }, table: "p" },
      ])
    })
  })

  describe("transactions and failures", () => {
    it("publishes one envelope per logical transaction, numbered in SQL mode's sequence space", async () => {
      const remote = await newRemote()
      const structured = await localFirst(remote)
      const sql = await localFirst(remote, { journal: "sql" })
      const run = async (db: GitDb) => {
        await db.execute("CREATE TABLE t (id INT PRIMARY KEY, v STRING)")
        await db.transaction(async (tx) => {
          await tx.execute("INSERT INTO t VALUES (1, 'a')")
          await tx.execute("SELECT * FROM t")
          await tx.execute("INSERT INTO t VALUES (2, 'b')")
          await tx.execute("UPDATE t SET v = 'c' WHERE id = 1")
          await tx.execute("UPDATE t SET v = 'x' WHERE id = 99")
        })
        // A read-only transaction publishes nothing.
        await db.transaction(async (tx) => await tx.execute("SELECT * FROM t"))
        await db.execute("DELETE FROM t WHERE id = 2")
      }
      const base = await localTip(structured)
      await run(structured.db)
      await run(sql.db)
      const commits = await commitsSince(
        structured.cacheDir,
        structured.store.localCommittedRef,
        base,
      )
      expect(commits).toHaveLength(3)
      const { files } = await expectReplayMatches(structured)
      const manifest = JSON.parse(files.get("manifest.json") as string)
      expect(manifest.logSegments).toEqual([
        "00000000000000000001",
        "00000000000000000005",
        "00000000000000000006",
      ])
      expect(envelope(files, 5).firstSequence).toBe(2)
      // Insert, insert, update; the update matching no row records nothing.
      expect(envelope(files, 5).operations).toHaveLength(3)
      expect(structured.db.getEngine().getRevision()).toBeUndefined()
      // SQL mode reaches the same sequence with one segment per write call.
      const sqlManifest = JSON.parse(
        (await filesAt(sql.cacheDir, await localTip(sql))).get("manifest.json") as string,
      )
      expect(sqlManifest.sequence).toBe(manifest.sequence)
      expect(sqlManifest.logSegments).toHaveLength(6)
      expect(await structured.db.query("SELECT * FROM t ORDER BY id")).toEqual(
        await sql.db.query("SELECT * FROM t ORDER BY id"),
      )
    })

    it.each([
      [
        "a constraint violation the callback caught",
        async (db: GitDb) =>
          await db.transaction(async (tx) => {
            await tx.execute("INSERT INTO t VALUES (3, 'c')")
            await tx.execute("INSERT INTO t VALUES (1, 'dup')").catch(() => undefined)
          }),
      ],
      [
        "a failed multi-row statement",
        async (db: GitDb) => await db.execute("INSERT INTO t VALUES (3, 'c'), (1, 'dup')"),
      ],
      [
        "an aborted callback",
        async (db: GitDb) =>
          await db.transaction(async (tx) => {
            await tx.execute("INSERT INTO t VALUES (3, 'c')")
            throw new Error("abort")
          }),
      ],
      [
        "a refused capture after earlier writes",
        async (db: GitDb) =>
          await db.transaction(async (tx) => {
            await tx.execute("INSERT INTO t VALUES (3, 'c')")
            await tx.execute("INSERT INTO t VALUES (4, '\uD800')")
          }),
      ],
      [
        "nondeterministic SQL",
        async (db: GitDb) => await db.execute("INSERT INTO t VALUES (3, NOW())"),
      ],
    ])("%s publishes nothing and changes no state", async (_name, failing) => {
      const opened = await localFirst(await newRemote())
      const { db } = opened
      await db.execute("CREATE TABLE t (id INT PRIMARY KEY, v STRING)")
      await db.execute("INSERT INTO t VALUES (1, 'a'), (2, 'b')")
      const tip = await localTip(opened)
      const rows = await db.query("SELECT * FROM t ORDER BY id")
      await expect(failing(db)).rejects.toThrow()
      expect(await localTip(opened)).toBe(tip)
      expect(await db.query("SELECT * FROM t ORDER BY id")).toEqual(rows)
      await db.execute("INSERT INTO t VALUES (3, 'c')")
      const { files } = await expectReplayMatches(opened)
      expect(envelope(files, 3).operations).toEqual([
        { op: "insert", row: { id: 3, v: "c" }, table: "t" },
      ])
    })

    it("publishes NULL-bearing rows with their checkpoint and visible snapshot (PG-12)", async () => {
      const opened = await localFirst(await newRemote(), {
        snapshotPolicy: { mode: "everyMutation" },
      })
      const { db } = opened
      await db.execute("CREATE TABLE t (id STRING, a STRING, n INT)")
      await db.execute("INSERT INTO t (id, a, n) VALUES ('1', NULL, NULL)")
      await db.execute("UPDATE t SET a = 'x' WHERE id = '1'")
      await db.execute("UPDATE t SET a = NULL WHERE id = '1'")
      expect(await db.query("SELECT * FROM t")).toEqual([{ a: null, id: "1", n: null }])
      const { files, replay } = await expectReplayMatches(opened)
      const manifest = JSON.parse(files.get("manifest.json") as string)
      expect(manifest.logSegments).toEqual([])
      expect(manifest.journal.checkpoint.sequence).toBe(4)
      expect(replay.state.tables[0]?.rows).toEqual([["1", null, null]])
      // The visible snapshot keeps its SQL-mode format for its consumers.
      expect(JSON.parse(files.get("snapshot.json") as string)).toEqual({ sequence: 4 })
      expect(JSON.parse(files.get("t/pages/000000.json") as string)).toEqual([
        { a: null, id: "1", n: null },
      ])
    })
  })

  describe("CRUD API", () => {
    const Item = defineTable({
      columns: { id: "STRING", owner: "STRING", qty: "INT" },
      indexes: [{ columns: ["owner"], name: "items_owner_idx" }],
      name: "items",
      primaryKey: "id",
      row: z.object({ id: z.string(), owner: z.string(), qty: z.number() }),
    })

    it("records syncSchema, insert, insertMany, upsert and deleteWhere as their resolved effects", async () => {
      const remote = await newRemote()
      const cacheDir = join(await scratch("cache"), "cache.git")
      const control = await gitControl(await scratch("git"))
      const store = new NativeGitPlaintextStore({
        bootstrap: "remote",
        cacheDir,
        gitBinary: control.binary,
        journal: "structured",
        publication: "localFirst",
        remote: remote.url,
      })
      const db = await GitDb.open({
        snapshotPolicy: NEVER,
        store,
        syncSchema: true,
        tables: [Item],
      })
      const opened = { cacheDir, control, db, store }
      const items = db.table(Item)
      await items.insert({ id: "a", owner: "o", qty: 1 })
      await items.insertMany([
        { id: "b", owner: "o", qty: 2 },
        { id: "c", owner: "p", qty: 3 },
      ])
      await items.upsert({ id: "a", owner: "o", qty: 9 })
      await items.deleteWhere({ owner: "p" })
      const { files } = await expectReplayMatches(opened)
      const manifest = JSON.parse(files.get("manifest.json") as string)
      const ops = manifest.logSegments.map(
        (segment: string) => envelope(files, Number(segment)).operations,
      )
      // `defineTable` keys are enforced by the table API, not declared to the
      // engine, so its rows are keyless there and recorded with row ids.
      expect(ops[0]).toEqual([expect.objectContaining({ op: "createTable", table: "items" })])
      expect(ops.at(-2)).toEqual([
        { before: { id: "a", owner: "o", qty: 1 }, op: "delete", rid: 1, table: "items" },
        { op: "insert", rid: 4, row: { id: "a", owner: "o", qty: 9 }, table: "items" },
      ])
      expect(ops.at(-1)).toEqual([
        { before: { id: "c", owner: "p", qty: 3 }, op: "delete", rid: 3, table: "items" },
      ])
      expect(await items.select({ owner: "o" })).toEqual(
        expect.arrayContaining([
          { id: "a", owner: "o", qty: 9 },
          { id: "b", owner: "o", qty: 2 },
        ]),
      )
    })
  })

  describe("opening and isolation", () => {
    it("publishes the canonical version 3 manifest alone as the first visible state", async () => {
      const remote = await newRemote()
      const base = await remote.head()
      const opened = await localFirst(remote)
      const commits = await commitsSince(opened.cacheDir, opened.store.localCommittedRef, base)
      expect(commits).toHaveLength(1)
      expect(await changedPaths(opened.cacheDir, commits[0] as string)).toEqual([
        { path: "gitdb/v1/manifest.json", status: "A" },
      ])
      const { files } = await localDatabase(opened)
      const manifest = files.get("manifest.json") as string
      expect(canonicalJson(JSON.parse(manifest))).toBe(manifest)
      expect(JSON.parse(manifest)).toMatchObject({
        journal: {
          checkpoint: null,
          format: "gitdb.structured-journal",
          formatVersion: 1,
          origin: { kind: "created" },
        },
        logSegments: [],
        sequence: 0,
        version: 3,
      })
      expect(replayStoredDatabase(storedDatabase(files)).sequence).toBe(0)
    })

    it("refuses SQL databases, non-empty structured databases and every SQL-journal method", async () => {
      const remote = await newRemote()
      const opened = await localFirst(remote)
      await opened.db.execute("CREATE TABLE t (id INT PRIMARY KEY)")
      await opened.store.flush()
      // A structured database past sequence 0 cannot be replayed yet (#36):
      // refused on open, nothing written.
      const reopened = new NativeGitPlaintextStore({
        cacheDir: join(await scratch("cache"), "cache.git"),
        journal: "structured",
        remote: remote.url,
      })
      const head = await remote.head()
      const error = await GitDb.open({ store: reopened }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(GitDbJournalFormatError)
      expect((error as GitDbJournalFormatError).reason).toBe("structuredReplayUnavailable")
      expect(await remote.head()).toBe(head)
      // A SQL-mode store keeps refusing the version 3 manifest (SPEC.md §17).
      const sqlStore = new NativeGitPlaintextStore({
        cacheDir: join(await scratch("cache"), "cache.git"),
        remote: remote.url,
      })
      await expect(GitDb.open({ store: sqlStore })).rejects.toThrow()
      expect(await remote.head()).toBe(head)
      // A structured store never reads or extends a SQL-journal database.
      const sqlRemote = await newRemote()
      const sql = await localFirst(sqlRemote, { journal: "sql" })
      await sql.db.execute("CREATE TABLE t (id INT)")
      await sql.store.flush()
      const sqlHead = await sqlRemote.head()
      const mixed = await GitDb.open({
        store: new NativeGitPlaintextStore({
          cacheDir: join(await scratch("cache"), "cache.git"),
          journal: "structured",
          remote: sqlRemote.url,
        }),
      }).catch((caught: unknown) => caught)
      expect((mixed as GitDbJournalFormatError).reason).toBe("sqlJournal")
      expect(await sqlRemote.head()).toBe(sqlHead)
      // SQL-journal methods of a structured store are refused.
      await expect(opened.store.readManifest()).rejects.toThrow(/journal "structured"/)
      await expect(opened.db.compact()).rejects.toThrow(/structured/)
      expect(
        () =>
          new NativeGitPlaintextStore({
            cacheDir: "x",
            journal: "json" as "sql",
            remote: remote.url,
          }),
      ).toThrow(/journal must be/)
    })

    it("opens an empty structured database again without writing", async () => {
      const remote = await newRemote()
      const opened = await localFirst(remote)
      await opened.store.flush()
      const head = await remote.head()
      const again = new NativeGitPlaintextStore({
        cacheDir: join(await scratch("cache"), "cache.git"),
        journal: "structured",
        remote: remote.url,
      })
      const db = await GitDb.open({ snapshotPolicy: NEVER, store: again })
      expect(await remote.head()).toBe(head)
      await db.execute("CREATE TABLE t (id INT PRIMARY KEY)")
      const files = await remoteFiles(remote)
      expect(replayStoredDatabase(storedDatabase(files)).digest).toBe(
        await db.getEngine().logicalStateDigest(),
      )
    })

    it("rejects a value the structured writer cannot encode without publishing", async () => {
      const opened = await localFirst(await newRemote())
      await opened.db.execute("CREATE TABLE t (id INT PRIMARY KEY, v STRING)")
      const tip = await localTip(opened)
      const error = await opened.db
        .execute("INSERT INTO t VALUES (1, '\uD800')")
        .catch((caught: unknown) => caught)
      expect((error as Error).name).toBe("SqlExecutionError")
      expect(String(error)).toMatch(/lone surrogate/)
      expect(await localTip(opened)).toBe(tip)
    })
  })
})
