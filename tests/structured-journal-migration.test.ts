import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import {
  GitDb,
  GitDbDatabaseExistsError,
  GitDbDatabaseLayoutError,
  GitDbMigrationError,
  type GitDbMigrationResult,
  GitDbPublicationPendingError,
  GitDbPublicationRejectedError,
  GitDbPublicationUncertainError,
  GitDbRevisionConflictError,
  type GitDbStagedRevision,
  type GitDbStore,
  migrateSqlToStructured,
  migrateStructuredToSql,
  NativeGitPlaintextStore,
  type SnapshotPolicy,
} from "../src/index.js"
import { runGit } from "../src/native-git/git-cli.js"
import { segmentId } from "../src/types.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { CONSTRAINT_CASES, type Step } from "./sql-constraint-cases.js"
import { replayStoredDatabase } from "./structured-journal-reference.js"
import { gitControl } from "./support/git-control.js"
import { cleanup, filesAt, PREFIX, scratch, storedDatabase } from "./support/structured-journal.js"

/**
 * Explicit SQL ⇄ structured migration (#37, SPEC.md §18,
 * docs/structured-journal/MIGRATION.md) through the public API on real
 * temporary bare remotes: the shared constraint cases in both directions,
 * empty and checkpoint-plus-tail sources, refusals of unsupported states and
 * stores, existing and concurrently created destinations, interrupted
 * publications and their recovery, provenance, source immutability and
 * ordinary readers of the published targets.
 */

type Journal = "sql" | "structured"

const NEVER: SnapshotPolicy = { mode: "interval", mutations: 1_000_000_000 }
const SQL_TARGET = "refs/gitdb-data/migrated-sql"
const STRUCTURED_TARGET = "refs/gitdb-data/migrated-structured"

class Lab {
  #caches = 0

  private constructor(
    readonly remote: BareGitHubRemote,
    readonly dir: string,
  ) {}

  static async create(): Promise<Lab> {
    const remote = await BareGitHubRemote.create()
    cleanup.push(() => remote.dispose())
    return new Lab(remote, await scratch("migration"))
  }

  /** A remote-authoritative store on a fresh cache unless `cache` is given. */
  store(
    ref: string,
    journal: Journal,
    options: {
      readonly cache?: string
      readonly gitBinary?: string
      readonly prefix?: string
      readonly publication?: "remoteAuthoritative" | "sync"
      /** Another spelling of the same remote (default: its `file://` URL). */
      readonly remote?: string
    } = {},
  ): NativeGitPlaintextStore {
    this.#caches += 1
    return new NativeGitPlaintextStore({
      cacheDir: options.cache ?? join(this.dir, `cache-${this.#caches}.git`),
      journal,
      publication: options.publication ?? "remoteAuthoritative",
      ref,
      remote: options.remote ?? this.remote.url,
      ...(options.gitBinary === undefined ? {} : { gitBinary: options.gitBinary }),
      ...(options.prefix === undefined ? {} : { prefix: options.prefix }),
    })
  }

  async open(
    ref: string,
    journal: Journal,
    snapshotPolicy: SnapshotPolicy = { mode: "everyMutation" },
  ): Promise<GitDb> {
    return await GitDb.open({
      initialize: "ifMissing",
      snapshotPolicy,
      store: this.store(ref, journal),
    })
  }

  async digest(ref: string, journal: Journal): Promise<string> {
    const db = await GitDb.open({ store: this.store(ref, journal) })
    return await db.getEngine().logicalStateDigest()
  }

  /** The commit message of a ref's tip. */
  async message(ref: string): Promise<string> {
    return (
      await runGit(["--git-dir", this.remote.gitDir, "log", "-1", "--format=%B", ref])
    ).stdout.toString("utf8")
  }

  async files(ref: string): Promise<ReadonlyMap<string, string>> {
    const commit = await this.remote.refAt(ref)
    if (commit === null) throw new Error(`${ref} is absent`)
    return await filesAt(this.remote.gitDir, commit)
  }

  async parents(ref: string): Promise<readonly string[]> {
    const line = (
      await runGit(["--git-dir", this.remote.gitDir, "rev-list", "--parents", "-n", "1", ref])
    ).stdout
      .toString("utf8")
      .trim()
      .split(" ")
    return line.slice(1)
  }
}

type Outcome = { readonly rejected: string } | { readonly rows: unknown }

async function outcome(db: GitDb, sql: string): Promise<Outcome> {
  try {
    return { rows: (await db.execute(sql)).rows }
  } catch (error: unknown) {
    return { rejected: error instanceof Error ? error.message : String(error) }
  }
}

async function runSteps(db: GitDb, steps: readonly Step[]): Promise<void> {
  for (const step of steps) {
    const result = await outcome(db, step.sql)
    if (step.rejects !== undefined) {
      expect("rejected" in result && result.rejected, step.sql).toContain(step.rejects)
    } else {
      expect(result, step.sql).not.toHaveProperty("rejected")
      if (step.rows !== undefined) expect(result, step.sql).toEqual({ rows: step.rows })
    }
  }
}

/** The `GitDB-Migration-*` trailers of a commit message. */
function trailers(message: string): Record<string, string> {
  return Object.fromEntries(
    message
      .split("\n")
      .filter((line) => line.startsWith("GitDB-Migration-"))
      .map((line) => {
        const at = line.indexOf(": ")
        return [line.slice("GitDB-Migration-".length, at), line.slice(at + 2)]
      }),
  )
}

function expectProvenanceTrailers(message: string, result: GitDbMigrationResult): void {
  expect(trailers(message)).toEqual({
    History: result.history,
    "Source-Format": result.source.format,
    "Source-Revision": result.source.revision,
    "Source-Sequence": String(result.source.sequence),
    "State-Digest": result.stateDigest,
  })
}

/** Every ref except `created` is unchanged, and `created` did not exist before. */
async function expectOnlyCreated(
  lab: Lab,
  before: Readonly<Record<string, string>>,
  created: readonly string[],
): Promise<void> {
  const after = { ...(await lab.remote.allRefs()) }
  for (const ref of created) {
    expect(before[ref], ref).toBeUndefined()
    expect(after[ref], ref).toBeDefined()
    delete after[ref]
  }
  expect(after).toEqual(before)
}

beforeAll(() => {
  hermeticGitEnvironment()
})

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

describe("migration on the shared constraint cases (#37)", { timeout: 600_000 }, () => {
  it.each(
    CONSTRAINT_CASES.map((testCase) => [testCase.name, testCase] as const),
  )("%s: SQL → structured → SQL", async (_name, testCase) => {
    const lab = await Lab.create()
    const source = await lab.open(lab.remote.ref, "sql")
    await runSteps(source, testCase.steps)
    const digest = await source.getEngine().logicalStateDigest()
    const sourceRevision = source.getEngine().getRevision()?.revision as string
    const before = await lab.remote.allRefs()

    // SQL → structured: one checkpoint at the source sequence.
    const forward = await migrateSqlToStructured({
      source: lab.store(lab.remote.ref, "sql"),
      target: lab.store(STRUCTURED_TARGET, "structured"),
    })
    expect(forward).toMatchObject({
      direction: "sqlToStructured",
      history: "checkpoint",
      source: { format: "sql", revision: sourceRevision },
      stateDigest: digest,
      target: { base: null },
    })
    expect(forward.target.sequence).toBe(forward.source.sequence)
    await expectOnlyCreated(lab, before, [STRUCTURED_TARGET])
    expect(await lab.remote.refAt(STRUCTURED_TARGET)).toBe(forward.target.revision)
    expect(await lab.parents(STRUCTURED_TARGET)).toEqual([])
    expectProvenanceTrailers(await lab.message(STRUCTURED_TARGET), forward)
    // Provenance in the manifest; the independent test reader agrees on the state.
    const files = await lab.files(STRUCTURED_TARGET)
    const manifest = JSON.parse(files.get("manifest.json") as string)
    expect(manifest.journal.origin).toEqual({
      history: "checkpoint",
      kind: "migrated",
      source: {
        format: "sql",
        revision: sourceRevision,
        sequence: forward.source.sequence,
        stateDigest: digest,
      },
    })
    expect(manifest.logSegments).toEqual([])
    expect([...files.keys()].some((path) => /^log\/\d{20}\.structured\.json$/.test(path))).toBe(
      false,
    )
    expect(replayStoredDatabase(storedDatabase(files)).digest).toBe(digest)
    expect(await lab.digest(STRUCTURED_TARGET, "structured")).toBe(digest)

    // Structured → SQL: a reconstruction journal on another new ref.
    const back = await migrateStructuredToSql({
      source: lab.store(STRUCTURED_TARGET, "structured"),
      target: lab.store(SQL_TARGET, "sql"),
    })
    expect(back).toMatchObject({
      direction: "structuredToSql",
      history: "reconstruction",
      source: { format: "gitdb.structured-journal", revision: forward.target.revision },
      stateDigest: digest,
    })
    expectProvenanceTrailers(await lab.message(SQL_TARGET), back)
    const sqlManifest = JSON.parse((await lab.files(SQL_TARGET)).get("manifest.json") as string)
    expect(Object.keys(sqlManifest).sort()).toEqual([
      "createdAt",
      "logSegments",
      "metadata",
      "sequence",
      "updatedAt",
      "version",
    ])
    expect(sqlManifest).toMatchObject({ metadata: { storageEngine: "gitdb" }, version: 2 })
    expect(await lab.digest(SQL_TARGET, "sql")).toBe(digest)
    await expectOnlyCreated(lab, before, [STRUCTURED_TARGET, SQL_TARGET])

    // The constraint state survives both migrations: the after-reopen steps
    // have the same outcomes on the source and both targets.
    const handles = [
      source,
      await GitDb.open({ store: lab.store(STRUCTURED_TARGET, "structured") }),
      await GitDb.open({ store: lab.store(SQL_TARGET, "sql") }),
    ]
    for (const step of testCase.afterReopen) {
      const results = await Promise.all(handles.map(async (db) => await outcome(db, step.sql)))
      const [first, ...others] = results
      for (const other of others) {
        if ("rejected" in (first as Outcome)) expect(other, step.sql).toHaveProperty("rejected")
        else expect(other, step.sql).toEqual(first)
      }
    }
    const after = await Promise.all(
      handles.map(async (db) => await db.getEngine().logicalStateDigest()),
    )
    expect(new Set(after).size).toBe(1)
  })
})

describe("migration shapes (#37)", { timeout: 600_000 }, () => {
  it("migrates empty databases in both directions", async () => {
    const lab = await Lab.create()
    await lab.open(lab.remote.ref, "sql")
    const empty = await lab.digest(lab.remote.ref, "sql")
    const forward = await migrateSqlToStructured({
      source: lab.store(lab.remote.ref, "sql"),
      target: lab.store(STRUCTURED_TARGET, "structured"),
    })
    expect(forward).toMatchObject({
      rows: 0,
      stateDigest: empty,
      tables: 0,
      target: { sequence: 0 },
    })
    const manifest = JSON.parse((await lab.files(STRUCTURED_TARGET)).get("manifest.json") as string)
    expect(manifest).toMatchObject({
      journal: { checkpoint: null, origin: { kind: "migrated" } },
      sequence: 0,
    })
    expect([...(await lab.files(STRUCTURED_TARGET)).keys()]).toEqual(["manifest.json"])
    const back = await migrateStructuredToSql({
      source: lab.store(STRUCTURED_TARGET, "structured"),
      target: lab.store(SQL_TARGET, "sql"),
    })
    expect(back).toMatchObject({ documents: 1, stateDigest: empty, target: { sequence: 0 } })
    expect(await lab.digest(SQL_TARGET, "sql")).toBe(empty)
    // The empty migrated structured database takes writes and keeps its origin.
    const db = await GitDb.open({ store: lab.store(STRUCTURED_TARGET, "structured") })
    await db.execute("CREATE TABLE t (id STRING PRIMARY KEY)")
    const written = JSON.parse((await lab.files(STRUCTURED_TARGET)).get("manifest.json") as string)
    expect(written).toMatchObject({ journal: { origin: manifest.journal.origin }, sequence: 1 })
  })

  it("migrates a SQL database whose tables were all dropped (a checkpoint without tables)", async () => {
    const lab = await Lab.create()
    const source = await lab.open(lab.remote.ref, "sql")
    await source.execute("CREATE TABLE t (id STRING PRIMARY KEY)")
    await source.execute("INSERT INTO t VALUES ('a')")
    await source.execute("DROP TABLE t")
    const digest = await source.getEngine().logicalStateDigest()
    const forward = await migrateSqlToStructured({
      source: lab.store(lab.remote.ref, "sql"),
      target: lab.store(STRUCTURED_TARGET, "structured"),
    })
    expect(forward).toMatchObject({ stateDigest: digest, tables: 0, target: { sequence: 3 } })
    expect(await lab.digest(STRUCTURED_TARGET, "structured")).toBe(digest)
  })

  it.each([
    ["checkpoint plus tail", { mode: "interval", mutations: 4 } as SnapshotPolicy],
    ["checkpoint only", { mode: "everyMutation" } as SnapshotPolicy],
    ["journal only", NEVER],
  ])("migrates a structured source (%s) to SQL and back", async (_label, policy) => {
    const lab = await Lab.create()
    const source = await lab.open(lab.remote.ref, "structured", policy)
    await source.execute(
      "CREATE TABLE items (id INT IDENTITY(10,5) PRIMARY KEY, name STRING NOT NULL, qty INT DEFAULT 1 CHECK (qty > 0))",
    )
    await source.execute("CREATE TABLE tags (item INT REFERENCES items(id), tag STRING)")
    await source.execute("INSERT INTO items (name) VALUES ('a'), ('b'), ('c')")
    await source.execute("INSERT INTO tags VALUES (10, 'x'), (10, 'x'), (15, 'y')")
    await source.execute("UPDATE items SET qty = 7 WHERE id = 15")
    await source.execute("DELETE FROM tags WHERE tag = 'y'")
    await source.execute("CREATE UNIQUE INDEX items_name ON items (name)")
    const digest = await source.getEngine().logicalStateDigest()
    const files = await lab.files(lab.remote.ref)
    const segments = [...files.keys()].filter((path) =>
      /^log\/\d{20}\.structured\.json$/.test(path),
    )
    const manifest = JSON.parse(files.get("manifest.json") as string)
    if (policy.mode === "interval" && policy.mutations === 4) {
      expect(manifest.journal.checkpoint?.sequence).toBe(4)
      expect(manifest.logSegments).toHaveLength(3)
    }
    expect(segments.length).toBeGreaterThan(0)

    const back = await migrateStructuredToSql({
      rowsPerStatement: 2,
      source: lab.store(lab.remote.ref, "structured"),
      target: lab.store(SQL_TARGET, "sql"),
    })
    expect(back).toMatchObject({ rows: 5, source: { sequence: 7 }, stateDigest: digest, tables: 2 })
    const sql = await GitDb.open({ store: lab.store(SQL_TARGET, "sql") })
    expect(await sql.getEngine().logicalStateDigest()).toBe(digest)
    expect(await sql.query("SELECT * FROM items ORDER BY id")).toEqual([
      { id: 10, name: "a", qty: 1 },
      { id: 15, name: "b", qty: 7 },
      { id: 20, name: "c", qty: 1 },
    ])
    // Generated statements are reconstruction: multi-row inserts by rowsPerStatement.
    const journal = await GitDb.open({ store: lab.store(SQL_TARGET, "sql") })
    expect(journal.getEngine().getRevision()?.sequence).toBe(back.target.sequence)

    const again = await migrateSqlToStructured({
      source: lab.store(SQL_TARGET, "sql"),
      target: lab.store(STRUCTURED_TARGET, "structured"),
    })
    expect(again.stateDigest).toBe(digest)
    // Writes continue on both targets exactly as on the source.
    const structured = await GitDb.open({ store: lab.store(STRUCTURED_TARGET, "structured") })
    for (const db of [source, sql, structured]) {
      await db.execute("INSERT INTO items (name) VALUES ('d')")
      expect(await outcome(db, "INSERT INTO items (name, qty) VALUES ('e', 0)")).toHaveProperty(
        "rejected",
      )
      expect(await outcome(db, "INSERT INTO items (name) VALUES ('a')")).toHaveProperty("rejected")
      expect(await outcome(db, "INSERT INTO tags VALUES (99, 'z')")).toHaveProperty("rejected")
    }
    const digests = await Promise.all(
      [source, sql, structured].map(async (db) => await db.getEngine().logicalStateDigest()),
    )
    expect(new Set(digests).size).toBe(1)
    expect(await sql.query("SELECT id FROM items WHERE name = 'd'")).toEqual([{ id: 25 }])
  })

  it("reproduces a raised identity counter with a placeholder row and keyless row ids", async () => {
    const lab = await Lab.create()
    const source = await lab.open(lab.remote.ref, "structured")
    await source.execute("CREATE TABLE seq (id INT IDENTITY(1,1), note STRING)")
    await source.execute("INSERT INTO seq (note) VALUES ('a'), ('b'), ('c')")
    await source.execute("DELETE FROM seq WHERE id = 3")
    await source.execute("CREATE TABLE bag (v STRING)")
    await source.execute("INSERT INTO bag VALUES ('x'), ('x'), ('y')")
    const digest = await source.getEngine().logicalStateDigest()
    await migrateStructuredToSql({
      source: lab.store(lab.remote.ref, "structured"),
      target: lab.store(SQL_TARGET, "sql"),
    })
    const sql = await GitDb.open({ store: lab.store(SQL_TARGET, "sql") })
    expect(await sql.getEngine().logicalStateDigest()).toBe(digest)
    await sql.execute("INSERT INTO seq (note) VALUES ('d')")
    expect(await sql.query("SELECT id FROM seq WHERE note = 'd'")).toEqual([{ id: 4 }])

    // SQL → structured assigns row ids 1..n in physical order and continues from n + 1.
    await migrateSqlToStructured({
      source: lab.store(SQL_TARGET, "sql"),
      target: lab.store(STRUCTURED_TARGET, "structured"),
    })
    const files = await lab.files(STRUCTURED_TARGET)
    const head = JSON.parse(files.get("log/checkpoint.structured.json") as string)
    const bag = head.tables.find((table: { name: string }) => table.name === "bag")
    expect(bag).toMatchObject({ nextRid: 4, rowCount: 3 })
    const structured = await GitDb.open({
      snapshotPolicy: NEVER,
      store: lab.store(STRUCTURED_TARGET, "structured"),
    })
    await structured.execute("INSERT INTO bag VALUES ('z')")
    const after = await lab.files(STRUCTURED_TARGET)
    const manifest = JSON.parse(after.get("manifest.json") as string)
    const envelope = JSON.parse(
      after.get(`log/${manifest.logSegments.at(-1)}.structured.json`) as string,
    )
    expect(envelope.operations).toEqual([{ op: "insert", rid: 4, row: { v: "z" }, table: "bag" }])
    expect(manifest.journal.origin.kind).toBe("migrated")
  })
})

describe("migration refusals (#37)", { timeout: 600_000 }, () => {
  async function refused(
    lab: Lab,
    run: () => Promise<unknown>,
    reason: string,
    target: string,
  ): Promise<void> {
    const before = await lab.remote.allRefs()
    const error = await run().then(
      () => null,
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(GitDbMigrationError)
    expect((error as GitDbMigrationError).reason).toBe(reason)
    expect(await lab.remote.refAt(target)).toBeNull()
    expect(await lab.remote.allRefs()).toEqual(before)
  }

  it.each([
    ["a view", ["CREATE TABLE t (id STRING PRIMARY KEY)", "CREATE VIEW v AS SELECT * FROM t"]],
    [
      "a referential action",
      [
        "CREATE TABLE p (id STRING PRIMARY KEY)",
        "CREATE TABLE c (id STRING, pid STRING REFERENCES p(id) ON DELETE CASCADE)",
      ],
    ],
    [
      "a lower-case added coercing column type",
      ["CREATE TABLE t (id STRING PRIMARY KEY)", "ALTER TABLE t ADD COLUMN n int"],
    ],
  ])("refuses SQL → structured for %s", async (_label, statements) => {
    const lab = await Lab.create()
    const source = await lab.open(lab.remote.ref, "sql")
    for (const sql of statements) await source.execute(sql)
    await refused(
      lab,
      async () =>
        await migrateSqlToStructured({
          source: lab.store(lab.remote.ref, "sql"),
          target: lab.store(STRUCTURED_TARGET, "structured"),
        }),
      "unsupportedState",
      STRUCTURED_TARGET,
    )
  })

  it.each([
    [
      "a NULL (PG-12)",
      ["CREATE TABLE t (id STRING PRIMARY KEY, n INT)", "INSERT INTO t (id) VALUES ('a')"],
    ],
    [
      "negative zero",
      ["CREATE TABLE t (id STRING PRIMARY KEY, f FLOAT)", "INSERT INTO t (id, f) VALUES ('a', -0)"],
    ],
    [
      "a string in a coercing column",
      [
        "CREATE TABLE t (id STRING PRIMARY KEY, n INT)",
        "INSERT INTO t VALUES ('a', 1)",
        "UPDATE t SET n = '12' WHERE id = 'a'",
      ],
    ],
    [
      "an identity counter that needs a refused placeholder",
      [
        "CREATE TABLE t (id INT IDENTITY(1,1) PRIMARY KEY, name STRING NOT NULL)",
        "INSERT INTO t (name) VALUES ('a'), ('b')",
        "DELETE FROM t WHERE id = 2",
      ],
    ],
  ])("refuses structured → SQL for %s", async (_label, statements) => {
    const lab = await Lab.create()
    const source = await lab.open(lab.remote.ref, "structured")
    for (const sql of statements) await source.execute(sql)
    await refused(
      lab,
      async () =>
        await migrateStructuredToSql({
          source: lab.store(lab.remote.ref, "structured"),
          target: lab.store(SQL_TARGET, "sql"),
        }),
      "unsupportedState",
      SQL_TARGET,
    )
  })

  it("refuses unsupported stores, the same database and a missing source", async () => {
    const lab = await Lab.create()
    const source = await lab.open(lab.remote.ref, "sql")
    await source.execute("CREATE TABLE t (id STRING PRIMARY KEY)")
    const sqlSource = () => lab.store(lab.remote.ref, "sql")
    const target = () => lab.store(STRUCTURED_TARGET, "structured")
    await refused(
      lab,
      async () =>
        await migrateSqlToStructured({
          source: lab.store(lab.remote.ref, "sql", { publication: "sync" }),
          target: target(),
        }),
      "unsupportedStore",
      STRUCTURED_TARGET,
    )
    await refused(
      lab,
      async () =>
        await migrateSqlToStructured({
          source: sqlSource(),
          target: lab.store(STRUCTURED_TARGET, "structured", { publication: "sync" }),
        }),
      "unsupportedStore",
      STRUCTURED_TARGET,
    )
    await refused(
      lab,
      async () =>
        await migrateSqlToStructured({
          source: sqlSource(),
          target: lab.store(STRUCTURED_TARGET, "sql"),
        }),
      "unsupportedStore",
      STRUCTURED_TARGET,
    )
    await refused(
      lab,
      async () =>
        await migrateStructuredToSql({ source: sqlSource(), target: lab.store(SQL_TARGET, "sql") }),
      "unsupportedStore",
      SQL_TARGET,
    )
    // In place: the same ref and prefix through a store of the other journal.
    await refused(
      lab,
      async () =>
        await migrateSqlToStructured({
          source: sqlSource(),
          target: lab.store(lab.remote.ref, "structured"),
        }),
      "sameDatabase",
      STRUCTURED_TARGET,
    )
    await refused(
      lab,
      async () =>
        await migrateSqlToStructured({
          source: lab.store("refs/gitdb-data/absent", "sql"),
          target: target(),
        }),
      "sourceMissing",
      STRUCTURED_TARGET,
    )
  })
})

describe("migration destinations and publication (#37)", { timeout: 600_000 }, () => {
  async function sqlSource(lab: Lab): Promise<string> {
    const source = await lab.open(lab.remote.ref, "sql")
    await source.execute("CREATE TABLE t (id STRING PRIMARY KEY, n INT)")
    await source.execute("INSERT INTO t VALUES ('a', 1), ('b', 2)")
    return await source.getEngine().logicalStateDigest()
  }

  it("never overwrites an existing destination of either format", async () => {
    const lab = await Lab.create()
    await sqlSource(lab)
    // A structured database at the structured target.
    const existing = await lab.open(STRUCTURED_TARGET, "structured")
    await existing.execute("CREATE TABLE other (id STRING PRIMARY KEY)")
    // A SQL database at a second structured target, and a structured one at a SQL target.
    const sqlThere = "refs/gitdb-data/holds-sql"
    await (await lab.open(sqlThere, "sql")).execute("CREATE TABLE x (id STRING PRIMARY KEY)")
    const structuredThere = "refs/gitdb-data/holds-structured"
    await lab.open(structuredThere, "structured")
    const unknownFormat = await Lab.create()
    await unknownFormat.remote.commitFiles(
      { [`${PREFIX}/manifest.json`]: '{"version":4}' },
      "unsupported manifest version",
    )
    const unknownRefs = await unknownFormat.remote.allRefs()
    const before = await lab.remote.allRefs()
    for (const [run, ref] of [
      [
        () =>
          migrateSqlToStructured({
            source: lab.store(lab.remote.ref, "sql"),
            target: lab.store(STRUCTURED_TARGET, "structured"),
          }),
        STRUCTURED_TARGET,
      ],
      [
        () =>
          migrateSqlToStructured({
            source: lab.store(lab.remote.ref, "sql"),
            target: lab.store(sqlThere, "structured"),
          }),
        sqlThere,
      ],
      [
        () =>
          migrateStructuredToSql({
            source: lab.store(STRUCTURED_TARGET, "structured"),
            target: lab.store(structuredThere, "sql"),
          }),
        structuredThere,
      ],
      [
        () =>
          migrateSqlToStructured({
            source: lab.store(lab.remote.ref, "sql"),
            target: unknownFormat.store(unknownFormat.remote.ref, "structured"),
          }),
        unknownFormat.remote.ref,
      ],
    ] as const) {
      const error = await run().catch((caught: unknown) => caught)
      expect(error, ref).toBeInstanceOf(GitDbDatabaseExistsError)
      expect((error as GitDbDatabaseExistsError).ref).toBe(ref)
    }
    expect(await lab.remote.allRefs()).toEqual(before)
    expect(await unknownFormat.remote.allRefs()).toEqual(unknownRefs)
  })

  /** Every ref, and the files of every ref, of the remote. */
  async function snapshotRemote(lab: Lab): Promise<Record<string, unknown>> {
    const refs = await lab.remote.allRefs()
    const files: Record<string, unknown> = {}
    for (const [ref, commit] of Object.entries(refs)) {
      files[ref] = (
        await runGit(["--git-dir", lab.remote.gitDir, "ls-tree", "-r", commit])
      ).stdout.toString("utf8")
    }
    return { files, refs }
  }

  it("refuses an existing target ref that holds only unrelated files, in both directions", async () => {
    const lab = await Lab.create()
    await sqlSource(lab)
    const structuredSource = "refs/gitdb-data/structured-source"
    const structured = await lab.open(structuredSource, "structured")
    await structured.execute("CREATE TABLE s (id STRING PRIMARY KEY)")
    const initial = (
      await runGit(["--git-dir", lab.remote.gitDir, "rev-list", "--max-parents=0", lab.remote.ref])
    ).stdout
      .toString("utf8")
      .trim()
    // Both targets exist and hold only the fixture README: no database file.
    await runGit(["--git-dir", lab.remote.gitDir, "update-ref", STRUCTURED_TARGET, initial])
    await runGit(["--git-dir", lab.remote.gitDir, "update-ref", SQL_TARGET, initial])
    const before = await snapshotRemote(lab)
    for (const [run, ref] of [
      [
        () =>
          migrateSqlToStructured({
            source: lab.store(lab.remote.ref, "sql"),
            target: lab.store(STRUCTURED_TARGET, "structured"),
          }),
        STRUCTURED_TARGET,
      ],
      [
        () =>
          migrateStructuredToSql({
            source: lab.store(structuredSource, "structured"),
            target: lab.store(SQL_TARGET, "sql"),
          }),
        SQL_TARGET,
      ],
    ] as const) {
      const error = await run().catch((caught: unknown) => caught)
      expect(error, ref).toBeInstanceOf(GitDbDatabaseExistsError)
      expect((error as GitDbDatabaseExistsError).ref).toBe(ref)
      expect((error as GitDbDatabaseExistsError).revision).toBe(initial)
    }
    expect(await snapshotRemote(lab)).toEqual(before)
  })

  it("refuses a target on the source's own ref under another prefix, in both directions", async () => {
    const lab = await Lab.create()
    await sqlSource(lab)
    const structuredSource = "refs/gitdb-data/structured-source"
    const structured = await lab.open(structuredSource, "structured")
    await structured.execute("CREATE TABLE s (id STRING PRIMARY KEY)")
    const before = await snapshotRemote(lab)
    const other = { prefix: "gitdb/other" }
    const branch = lab.remote.ref.replace(/^refs\/heads\//, "")
    const runs: readonly (() => Promise<unknown>)[] = [
      // Separate caches, the same remote spelling.
      () =>
        migrateSqlToStructured({
          source: lab.store(lab.remote.ref, "sql"),
          target: lab.store(lab.remote.ref, "structured", other),
        }),
      () =>
        migrateStructuredToSql({
          source: lab.store(structuredSource, "structured"),
          target: lab.store(structuredSource, "sql", other),
        }),
      // A ref alias: the short branch name resolves to the same full ref.
      () =>
        migrateSqlToStructured({
          source: lab.store(lab.remote.ref, "sql"),
          target: new NativeGitPlaintextStore({
            branch,
            cacheDir: join(lab.dir, "branch-alias.git"),
            journal: "structured",
            prefix: other.prefix,
            publication: "remoteAuthoritative",
            remote: lab.remote.url,
          }),
        }),
    ]
    for (const [index, run] of runs.entries()) {
      const error = await run().catch((caught: unknown) => caught)
      expect(error, `run ${index}: ${String(error)}`).toBeInstanceOf(GitDbMigrationError)
      expect((error as GitDbMigrationError).reason).toBe("sameDatabase")
    }
    // A repository alias (the bare path for the file URL) has another
    // repository key, so the identities are not known to match; the verified
    // absence of the target ref still refuses it before anything is written.
    for (const run of [
      () =>
        migrateSqlToStructured({
          source: lab.store(lab.remote.ref, "sql"),
          target: lab.store(lab.remote.ref, "structured", { ...other, remote: lab.remote.gitDir }),
        }),
      () =>
        migrateStructuredToSql({
          source: lab.store(structuredSource, "structured"),
          target: lab.store(structuredSource, "sql", { ...other, remote: lab.remote.gitDir }),
        }),
    ]) {
      const error = await run().catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(GitDbDatabaseExistsError)
    }
    expect(await snapshotRemote(lab)).toEqual(before)
  })

  it("never stages a migration candidate on an existing revision, even through direct use", async () => {
    const lab = await Lab.create()
    await sqlSource(lab)
    const initial = (
      await runGit(["--git-dir", lab.remote.gitDir, "rev-list", "--max-parents=0", lab.remote.ref])
    ).stdout
      .toString("utf8")
      .trim()
    await runGit(["--git-dir", lab.remote.gitDir, "update-ref", SQL_TARGET, initial])
    const before = await snapshotRemote(lab)
    const migration = {
      history: "reconstruction",
      sourceFormat: "gitdb.structured-journal",
      sourceRevision: initial,
      sourceSequence: 1,
      stateDigest: `sha256:${"0".repeat(64)}`,
    } as const
    const at = new Date().toISOString()
    const candidate = {
      manifest: {
        createdAt: at,
        logSegments: [segmentId("00000000000000000001")],
        metadata: { storageEngine: "gitdb" },
        sequence: 1,
        updatedAt: at,
        version: 2,
      },
      migration,
      mutations: [{ at, sequence: 1, sql: "CREATE TABLE t (id STRING PRIMARY KEY)" }],
    } as const
    const existing = await lab.store(SQL_TARGET, "sql").pinRevision({ freshness: "validate" })
    try {
      expect(existing.revision).toBe(initial)
      expect(existing.manifest).toBeNull()
      await expect(existing.stage?.(candidate)).rejects.toThrow(/migration candidate/)
    } finally {
      await existing.release()
    }
    // On an absent ref the same candidate stages (and is discarded unpublished).
    const absent = await lab
      .store("refs/gitdb-data/absent", "sql")
      .pinRevision({ freshness: "validate" })
    try {
      expect(absent.revision).toBeNull()
      const staged = await (absent.stage as NonNullable<typeof absent.stage>)(candidate)
      expect(staged.base).toBeNull()
      await staged.discard()
    } finally {
      await absent.release()
    }
    expect(await snapshotRemote(lab)).toEqual(before)
  })

  it("refuses a migration-tagged publication through the legacy commitStructured path", async () => {
    const lab = await Lab.create()
    await sqlSource(lab)
    const migrated = await migrateSqlToStructured({
      source: lab.store(lab.remote.ref, "sql"),
      target: lab.store(STRUCTURED_TARGET, "structured"),
    })
    const files = await lab.files(STRUCTURED_TARGET)
    const manifest = files.get("manifest.json") as string
    const publication = {
      expectedSequence: null,
      files: [...files]
        .filter(([path]) => path.startsWith("log/checkpoint"))
        .map(([path, content]) => ({ content, path })),
      manifest,
      migration: migrated.provenance,
    }
    const legacy = "refs/gitdb-data/legacy"
    const before = await snapshotRemote(lab)
    const store = lab.store(legacy, "structured", { publication: "sync" })
    await expect(store.commitStructured(publication)).rejects.toThrow(
      /migration .*only through a pinned revision/,
    )
    expect(await snapshotRemote(lab)).toEqual(before)
  })

  it("lets exactly one of two concurrent migrations create the destination", async () => {
    const lab = await Lab.create()
    const digest = await sqlSource(lab)
    const results = await Promise.allSettled(
      [0, 1].map(
        async () =>
          await migrateSqlToStructured({
            source: lab.store(lab.remote.ref, "sql"),
            target: lab.store(STRUCTURED_TARGET, "structured"),
          }),
      ),
    )
    const won = results.filter((result) => result.status === "fulfilled")
    const lost = results.filter((result) => result.status === "rejected")
    expect(won).toHaveLength(1)
    expect(lost).toHaveLength(1)
    const reason = (lost[0] as PromiseRejectedResult).reason
    expect(
      reason instanceof GitDbRevisionConflictError || reason instanceof GitDbDatabaseExistsError,
    ).toBe(true)
    const winner = (won[0] as PromiseFulfilledResult<GitDbMigrationResult>).value
    expect(await lab.remote.refAt(STRUCTURED_TARGET)).toBe(winner.target.revision)
    expect(await lab.digest(STRUCTURED_TARGET, "structured")).toBe(digest)
  })

  it("recovers an interrupted publication without publishing twice or partially", async () => {
    const lab = await Lab.create()
    const digest = await sqlSource(lab)
    const control = await gitControl(await scratch("git"), {
      lostAck: { after: true, pattern: '*" push "*', script: "exit 128" },
      noPush: { pattern: '*" push "*', script: "exit 128" },
    })
    const cache = join(lab.dir, "target-cache.git")
    const target = () =>
      lab.store(STRUCTURED_TARGET, "structured", { cache, gitBinary: control.binary })
    const migrate = async () =>
      await migrateSqlToStructured({ source: lab.store(lab.remote.ref, "sql"), target: target() })

    // The push never happens and nothing is reported: unknown, nothing published.
    await control.arm("noPush")
    const unknown = await migrate().catch((caught: unknown) => caught)
    await control.disarm("noPush")
    expect(unknown).toBeInstanceOf(GitDbPublicationUncertainError)
    expect(await lab.remote.refAt(STRUCTURED_TARGET)).toBeNull()
    // While pending, a retry stages nothing and pushes nothing.
    const pushes = (await control.pushes()).length
    expect(await migrate().catch((caught: unknown) => caught)).toBeInstanceOf(
      GitDbPublicationPendingError,
    )
    expect(await control.pushes()).toHaveLength(pushes)
    // The remote still lacks the ref, which proves nothing; the explicit
    // exact retry publishes the same verified candidate once.
    await expect(target().resolvePendingPublication()).resolves.toMatchObject({
      status: "unknown",
    })
    expect(await lab.remote.refAt(STRUCTURED_TARGET)).toBeNull()
    await expect(target().resolvePendingPublication({ retry: true })).resolves.toMatchObject({
      status: "committed",
    })
    expect(await lab.remote.refAt(STRUCTURED_TARGET)).toBe(
      (unknown as GitDbPublicationUncertainError).candidateRevision,
    )
    expect(await lab.digest(STRUCTURED_TARGET, "structured")).toBe(digest)
    expect(await migrate().catch((caught: unknown) => caught)).toBeInstanceOf(
      GitDbDatabaseExistsError,
    )

    // The push lands but its acknowledgement is lost (another target ref and cache).
    const second = "refs/gitdb-data/second"
    const secondCache = join(lab.dir, "second-cache.git")
    const secondTarget = () =>
      lab.store(second, "structured", { cache: secondCache, gitBinary: control.binary })
    const migrateSecond = async () =>
      await migrateSqlToStructured({
        source: lab.store(lab.remote.ref, "sql"),
        target: secondTarget(),
      })
    await control.arm("lostAck")
    const lost = await migrateSecond().catch((caught: unknown) => caught)
    await control.disarm("lostAck")
    expect(lost).toBeInstanceOf(GitDbPublicationUncertainError)
    const landed = await lab.remote.refAt(second)
    expect(landed).toBe((lost as GitDbPublicationUncertainError).candidateRevision)
    // The landed candidate is complete: it was verified before the push.
    expect(await lab.digest(second, "structured")).toBe(digest)
    expect(await migrateSecond().catch((caught: unknown) => caught)).toBeInstanceOf(
      GitDbPublicationPendingError,
    )
    await expect(secondTarget().resolvePendingPublication()).resolves.toMatchObject({
      status: "committed",
    })
    // Retried after resolution: the destination exists and stays as it is.
    expect(await migrateSecond().catch((caught: unknown) => caught)).toBeInstanceOf(
      GitDbDatabaseExistsError,
    )
    expect(await lab.remote.refAt(second)).toBe(landed)
  })

  it.each([
    ["sql", "structured"],
    ["structured", "sql"],
  ] as const)("refuses a %s source with a pending write that landed, then migrates the landed row", async (from, to) => {
    const lab = await Lab.create()
    const control = await gitControl(await scratch("git"), {
      lostAck: { after: true, pattern: '*" push "*', script: "exit 128" },
    })
    const sourceRef = `refs/gitdb-data/${from}-source`
    const cache = join(lab.dir, "source-cache.git")
    const sourceStore = () => lab.store(sourceRef, from, { cache, gitBinary: control.binary })
    const writer = await GitDb.open({
      initialize: "ifMissing",
      snapshotPolicy: NEVER,
      store: sourceStore(),
    })
    await writer.execute("CREATE TABLE t (id STRING PRIMARY KEY, n INT)")
    const confirmed = await lab.remote.refAt(sourceRef)
    // The remote accepts the insert; its acknowledgement is lost.
    await control.arm("lostAck")
    const lost = await writer
      .execute("INSERT INTO t VALUES ('landed', 1)")
      .catch((caught: unknown) => caught)
    await control.disarm("lostAck")
    expect(lost).toBeInstanceOf(GitDbPublicationUncertainError)
    const landed = await lab.remote.refAt(sourceRef)
    expect(landed).not.toBe(confirmed)
    await expect(sourceStore().readPendingPublication()).resolves.not.toBeNull()

    const migrate = async (source: GitDbStore, target: string) =>
      from === "sql"
        ? await migrateSqlToStructured({ source, target: lab.store(target, to) })
        : await migrateStructuredToSql({ source, target: lab.store(target, to) })
    const targetRef = (name: string) => `refs/gitdb-data/migrated-${name}`
    // The pending source is refused before anything is staged or pushed.
    const before = await lab.remote.allRefs()
    const pushes = (await control.pushes()).length
    const refused = await migrate(sourceStore(), targetRef("pending")).catch(
      (caught: unknown) => caught,
    )
    expect(refused).toBeInstanceOf(GitDbPublicationPendingError)
    expect(await lab.remote.allRefs()).toEqual(before)
    expect(await control.pushes()).toHaveLength(pushes)
    await expect(sourceStore().readPendingPublication()).resolves.not.toBeNull()

    const rows = async (ref: string) =>
      await (await GitDb.open({ store: lab.store(ref, to) })).query("SELECT * FROM t")
    // A fresh, verified cache reads the landed revision.
    const fresh = await migrate(lab.store(sourceRef, from), targetRef("fresh"))
    expect(fresh.source.revision).toBe(landed)
    expect(fresh.rows).toBe(1)
    expect(await rows(targetRef("fresh"))).toEqual([{ id: "landed", n: 1 }])
    // After explicit recovery, the original cache does too.
    await expect(sourceStore().resolvePendingPublication()).resolves.toMatchObject({
      status: "committed",
    })
    const recovered = await migrate(sourceStore(), targetRef("recovered"))
    expect(recovered.source.revision).toBe(landed)
    expect(await rows(targetRef("recovered"))).toEqual([{ id: "landed", n: 1 }])
    expect(await lab.remote.refAt(sourceRef)).toBe(landed)
  })

  it("publishes nothing when the remote refuses, and succeeds on retry", async () => {
    const lab = await Lab.create()
    const source = await lab.open(lab.remote.ref, "structured")
    await source.execute("CREATE TABLE t (id STRING PRIMARY KEY, n INT)")
    await source.execute("INSERT INTO t VALUES ('a', 1)")
    const digest = await source.getEngine().logicalStateDigest()
    const hook = join(lab.remote.gitDir, "hooks", "pre-receive")
    await writeFile(hook, "#!/bin/sh\necho 'refused by policy' >&2\nexit 1\n", { mode: 0o755 })
    const cache = join(lab.dir, "target-cache.git")
    const migrate = async () =>
      await migrateStructuredToSql({
        source: lab.store(lab.remote.ref, "structured"),
        target: lab.store(SQL_TARGET, "sql", { cache }),
      })
    const rejected = await migrate().catch((caught: unknown) => caught)
    expect(rejected).toBeInstanceOf(GitDbPublicationRejectedError)
    expect(await lab.remote.refAt(SQL_TARGET)).toBeNull()
    await expect(
      lab.store(SQL_TARGET, "sql", { cache }).readPendingPublication(),
    ).resolves.toBeNull()
    await rm(hook)
    const result = await migrate()
    expect(result.stateDigest).toBe(digest)
    expect(await lab.digest(SQL_TARGET, "sql")).toBe(digest)
  })

  it("never publishes a candidate that does not read back as prepared", async () => {
    const lab = await Lab.create()
    await sqlSource(lab)
    const inner = lab.store(STRUCTURED_TARGET, "structured")
    // A store whose staged candidates read one checkpoint page back altered.
    const tampering: GitDbStore = Object.assign(Object.create(inner) as GitDbStore, {
      capabilities: inner.capabilities,
      pinRevision: async (input: Parameters<NonNullable<GitDbStore["pinRevision"]>>[0]) => {
        const pinned = await inner.pinRevision(input)
        return {
          ...pinned,
          confirm: () => pinned.confirm(),
          release: () => pinned.release(),
          stageStructured: async (
            publication: Parameters<NonNullable<typeof pinned.stageStructured>>[0],
          ) => {
            const staged = (await pinned.stageStructured?.(publication)) as GitDbStagedRevision
            const view = staged.structured as NonNullable<GitDbStagedRevision["structured"]>
            const alter = (path: string, content: string | null) =>
              path.startsWith("log/checkpoint/") && content !== null ? `${content} ` : content
            return {
              ...staged,
              discard: () => staged.discard(),
              publish: () => staged.publish(),
              readMutations: (segments: Parameters<GitDbStagedRevision["readMutations"]>[0]) =>
                staged.readMutations(segments),
              readVisibleSnapshot: () => staged.readVisibleSnapshot(),
              structured: {
                ...view,
                readFile: async (path: string) => alter(path, await view.readFile(path)),
                readFiles: async (paths: readonly string[]) =>
                  (
                    await (view.readFiles?.(paths) ??
                      Promise.all(paths.map((path) => view.readFile(path))))
                  ).map((content, index) => alter(paths[index] as string, content)),
              },
            }
          },
        }
      },
      resolveDatabaseIdentity: () => inner.resolveDatabaseIdentity(),
    })
    const error = await migrateSqlToStructured({
      source: lab.store(lab.remote.ref, "sql"),
      target: tampering,
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(GitDbMigrationError)
    expect((error as GitDbMigrationError).reason).toBe("verificationFailed")
    expect(await lab.remote.refAt(STRUCTURED_TARGET)).toBeNull()
  })

  it("never writes the source, and ordinary readers open the targets", async () => {
    const lab = await Lab.create()
    const digest = await sqlSource(lab)
    const control = await gitControl(await scratch("git"))
    const before = await lab.remote.allRefs()
    await migrateSqlToStructured({
      source: lab.store(lab.remote.ref, "sql", { gitBinary: control.binary }),
      target: lab.store(STRUCTURED_TARGET, "structured"),
    })
    expect(await control.pushes()).toEqual([])
    await expectOnlyCreated(lab, before, [STRUCTURED_TARGET])

    // Structured readers in other publication modes open it; SQL-mode readers refuse it.
    const synced = await GitDb.open({
      store: lab.store(STRUCTURED_TARGET, "structured", { publication: "sync" }),
    })
    expect(await synced.getEngine().logicalStateDigest()).toBe(digest)
    const local = await GitDb.open({
      store: new NativeGitPlaintextStore({
        bootstrap: "remote",
        cacheDir: join(lab.dir, "local-first.git"),
        journal: "structured",
        publication: "localFirst",
        ref: STRUCTURED_TARGET,
        remote: lab.remote.url,
      }),
    })
    expect(await local.getEngine().logicalStateDigest()).toBe(digest)
    const refusedBySql = await GitDb.open({ store: lab.store(STRUCTURED_TARGET, "sql") }).catch(
      (caught: unknown) => caught,
    )
    expect(refusedBySql).toBeInstanceOf(GitDbDatabaseLayoutError)
    const tip = await lab.remote.refAt(STRUCTURED_TARGET)
    await synced.execute("INSERT INTO t VALUES ('c', 3)")
    expect(await lab.parents(STRUCTURED_TARGET)).toEqual([tip])

    // The SQL reconstruction opens through the plain SQL `sync` reader too.
    await migrateStructuredToSql({
      source: lab.store(STRUCTURED_TARGET, "structured"),
      target: lab.store(SQL_TARGET, "sql"),
    })
    const plain = await GitDb.open({ store: lab.store(SQL_TARGET, "sql", { publication: "sync" }) })
    expect(await plain.query("SELECT * FROM t ORDER BY id")).toEqual([
      { id: "a", n: 1 },
      { id: "b", n: 2 },
      { id: "c", n: 3 },
    ])
    expect(await lab.remote.refAt(lab.remote.ref)).toBe(before[lab.remote.ref])
  })
})
