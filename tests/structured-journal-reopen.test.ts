import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import alasql from "alasql"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { canonicalJson, sha256Digest } from "../scripts/structured-journal/logical-state.mjs"
import {
  GitDb,
  GitDbJournalFormatError,
  NativeGitPlaintextStore,
  type NativeGitPublicationMode,
  type SnapshotPolicy,
} from "../src/index.js"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { replayStoredDatabase } from "./structured-journal-reference.js"
import { type GitControl, gitControl } from "./support/git-control.js"
import {
  cleanup,
  PREFIX,
  remoteFiles,
  scratch,
  storedDatabase,
} from "./support/structured-journal.js"

/**
 * Structured journal replay and reopen through the public API (#36), on real
 * temporary bare remotes in every native publication mode: a structured
 * database reopens (cold, from the remote; and from its local cache with no
 * network operation) with exactly the state its writer had (logical state,
 * physical row order, keyless identities, identity counters, NULLs and
 * non-finite numbers), keeps writing after reopen (round trips), refreshes
 * incrementally when the new revision extends the installed journal and in
 * full otherwise, and refuses corrupt journals at open, refresh, bootstrap
 * and local-first adoption without installing, adopting or writing anything.
 */

const NEVER: SnapshotPolicy = { mode: "interval", mutations: 1_000_000_000 }
const MODES = ["sync", "localFirst", "remoteAuthoritative"] as const
const POLICIES: readonly (readonly [string, SnapshotPolicy])[] = [
  ["never", NEVER],
  ["interval 4", { mode: "interval", mutations: 4 }],
  ["everyMutation", { mode: "everyMutation" }],
]
const seg = (sequence: number) => sequence.toString().padStart(20, "0")
const envelopePath = (sequence: number) => `log/${seg(sequence)}.structured.json`

async function newRemote() {
  const remote = await BareGitHubRemote.create("main")
  cleanup.push(() => remote.dispose())
  return remote
}

type Opened = {
  readonly db: GitDb
  readonly store: NativeGitPlaintextStore
  readonly cacheDir: string
  readonly control: GitControl
}

async function openStore(
  remote: BareGitHubRemote,
  mode: NativeGitPublicationMode,
  options: {
    readonly journal?: "sql" | "structured"
    readonly cacheDir?: string
    readonly policy?: SnapshotPolicy
    readonly freshness?: "cached" | "validate"
    readonly manual?: boolean
  } = {},
): Promise<Opened> {
  const cacheDir = options.cacheDir ?? join(await scratch("cache"), "cache.git")
  const control = await gitControl(await scratch("git"))
  const store = new NativeGitPlaintextStore({
    cacheDir,
    gitBinary: control.binary,
    journal: options.journal ?? "structured",
    publication: mode,
    remote: remote.url,
    ...(mode === "localFirst" ? { bootstrap: "remote" as const } : {}),
    ...(options.manual === true ? { synchronization: { mode: "manual" as const } } : {}),
  })
  const db = await GitDb.open({
    snapshotPolicy: options.policy ?? NEVER,
    store,
    ...(mode === "remoteAuthoritative"
      ? options.freshness === "cached"
        ? { freshness: "cached" as const }
        : { initialize: "ifMissing" as const }
      : {}),
  })
  return { cacheDir, control, db, store }
}

/** Publishes everything a handle committed (local-first commits are local until flushed). */
async function publish(opened: Opened, mode: NativeGitPublicationMode): Promise<void> {
  if (mode === "localFirst") await opened.store.flush()
}

async function referenceDigest(remote: BareGitHubRemote): Promise<string> {
  return replayStoredDatabase(storedDatabase(await remoteFiles(remote))).digest
}

/**
 * A workload over the supported subset: composite keys, a unique column, an
 * identity counter (with an explicit jump), defaults, a CHECK, a foreign key,
 * a keyless table with identical rows, an index, a column added to a table
 * with rows, a dropped and recreated table, same-row effects in one
 * transaction and multi-row statements.
 */
const WORKLOAD: readonly (string | readonly string[])[] = [
  "CREATE TABLE teams (id STRING PRIMARY KEY, name STRING NOT NULL, UNIQUE (name))",
  "CREATE TABLE people (org STRING, id INT, team STRING REFERENCES teams(id), score INT DEFAULT 7, PRIMARY KEY (org, id), CHECK (score >= 0))",
  "CREATE TABLE tickets (n INT IDENTITY(10,5) PRIMARY KEY, title STRING)",
  "CREATE TABLE tags (label STRING, weight INT)",
  "CREATE INDEX tags_label ON tags (label)",
  "INSERT INTO teams VALUES ('t1', 'Storage'), ('t2', 'Query')",
  "INSERT INTO people (org, id, team) VALUES ('a', 1, 't1'), ('a', 2, 't2'), ('b', 1, 't1')",
  "INSERT INTO tickets (title) VALUES ('first'), ('second')",
  "INSERT INTO tickets (n, title) VALUES (100, 'jump')",
  "INSERT INTO tags VALUES ('x', 1), ('x', 1), ('y', 2), ('x', 1)",
  [
    "UPDATE people SET score = score + 1 WHERE org = 'a'",
    "UPDATE people SET score = score * 2 WHERE org = 'a' AND id = 1",
    "DELETE FROM tags WHERE label = 'y'",
    "INSERT INTO tags VALUES ('z', 3)",
  ],
  // One transaction, so the SQL-mode twin never holds a NULL (PG-12).
  ["ALTER TABLE tags ADD COLUMN note STRING", "UPDATE tags SET note = 'n'"],
  "UPDATE tags SET note = 'kept' WHERE label = 'z'",
  "CREATE TABLE scratch (v INT)",
  "INSERT INTO scratch VALUES (1), (2)",
  "DROP TABLE scratch",
  "CREATE TABLE scratch (k STRING PRIMARY KEY)",
  "INSERT INTO scratch VALUES ('again')",
  "UPDATE teams SET name = 'Storage engine' WHERE id = 't1'",
]

/** Writes after reopen: counters, row ids, keys and constraints must continue exactly. */
const AFTER_REOPEN: readonly string[] = [
  "INSERT INTO tickets (title) VALUES ('after')",
  "INSERT INTO tags (label, weight, note) VALUES ('x', 1, 'n')",
  "DELETE FROM tags WHERE label = 'x' AND weight = 1",
  "UPDATE people SET org = 'c' WHERE org = 'b' AND id = 1",
  "INSERT INTO people (org, id, team) VALUES ('a', 3, 't2')",
]

const REJECTED_AFTER_REOPEN: readonly (readonly [string, string])[] = [
  ["INSERT INTO teams VALUES ('t3', 'Query')", "unique"],
  ["INSERT INTO people (org, id, team) VALUES ('a', 1, 't1')", "already exists"],
  ["INSERT INTO people (org, id, team, score) VALUES ('z', 1, 't1', -1)", "CHECK"],
  ["INSERT INTO people (org, id, team) VALUES ('z', 2, 'nope')", "Foreign key"],
]

const QUERIES: readonly string[] = [
  // Physical order (no ORDER BY): replay preserves it (PG-11 says tests must
  // not rely on it for parity with SQL mode, but structured replay keeps it).
  "SELECT * FROM teams",
  "SELECT * FROM people",
  "SELECT * FROM tickets",
  "SELECT * FROM tags",
  "SELECT * FROM scratch",
  "SELECT org, id, score FROM people ORDER BY org, id",
  "SELECT label, COUNT(*) AS c FROM tags GROUP BY label ORDER BY label",
  "SELECT * FROM tags WHERE label = 'x'",
  "SELECT p.org, p.id, t.name FROM people p JOIN teams t ON p.team = t.id ORDER BY p.org, p.id",
]

async function run(db: GitDb, step: string | readonly string[]): Promise<void> {
  if (typeof step === "string") {
    await db.execute(step)
    return
  }
  await db.transaction(async (transaction) => {
    for (const sql of step) await transaction.execute(sql)
  })
}

async function results(db: GitDb): Promise<unknown[]> {
  const out: unknown[] = []
  for (const sql of QUERIES) out.push(await db.query(sql))
  return out
}

async function installedRefs(gitDir: string): Promise<readonly string[]> {
  const result = await runGitAllowFailure([
    "--git-dir",
    gitDir,
    "for-each-ref",
    "--format=%(refname) %(objectname)",
  ])
  if (result.exitCode !== 0) return []
  return result.stdout
    .toString("utf8")
    .split("\n")
    .filter((line) => line !== "" && !/\/tracking\//.test(line))
}

/** One raw Git commit on `main` writing `files` (paths relative to the prefix); `null` removes. */
async function rawPush(
  remote: BareGitHubRemote,
  files: Readonly<Record<string, string | null>>,
): Promise<string> {
  const work = join(await scratch("work"), "clone")
  await runGit(["clone", "--quiet", "--branch", "main", remote.url, work])
  for (const [path, content] of Object.entries(files)) {
    const target = join(work, PREFIX, path)
    if (content === null) {
      await runGit(["-C", work, "rm", "--quiet", join(PREFIX, path)])
      continue
    }
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content)
  }
  await runGit(["-C", work, "add", "-A"])
  await runGit(["-C", work, "commit", "--quiet", "-m", "raw edit"])
  await runGit(["-C", work, "push", "--quiet", "origin", "main"])
  return await remote.head()
}

/** Appends one envelope (canonical bytes) and the manifest that lists it. */
function appendEnvelope(
  files: ReadonlyMap<string, string>,
  operations: readonly object[],
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, string> {
  const manifest = JSON.parse(files.get("manifest.json") as string) as Record<string, unknown>
  const sequence = (manifest["sequence"] as number) + 1
  const envelope = canonicalJson({
    committedAt: "2026-11-30T00:00:00.000Z",
    firstSequence: sequence,
    format: "gitdb.structured-journal",
    formatVersion: 1,
    id: "f".repeat(32),
    kind: "transaction",
    lastSequence: sequence,
    operations,
    ...overrides,
  })
  return {
    [envelopePath(sequence)]: envelope,
    "manifest.json": canonicalJson({
      ...manifest,
      logSegments: [...(manifest["logSegments"] as string[]), seg(sequence)],
      sequence,
    }),
  }
}

function expectJournalError(error: unknown, category: string): void {
  expect(error).toBeInstanceOf(GitDbJournalFormatError)
  expect((error as GitDbJournalFormatError).reason).toBe("invalidJournal")
  expect((error as GitDbJournalFormatError).category).toBe(category)
}

describe("structured journal replay and reopen (#36)", { timeout: 600_000 }, () => {
  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    for (const dispose of cleanup.splice(0).reverse()) await dispose()
  })

  describe.each(MODES)("%s", (mode) => {
    it.each(
      POLICIES,
    )("snapshot policy %s: a cold reopen holds the writer's exact state, keeps writing, and matches SQL mode", async (_label, policy) => {
      const remote = await newRemote()
      const sqlRemote = await newRemote()
      const writer = await openStore(remote, mode, { policy })
      // The SQL twin always replays its journal (a SQL visible snapshot keeps
      // no types or keys, so its logical state is only meaningful by replay),
      // in local-first mode, which stages every SQL write on a faithful copy
      // as the shared parity suite does.
      const sqlWriter = await openStore(sqlRemote, "localFirst", { journal: "sql" })
      for (const step of WORKLOAD) {
        await run(writer.db, step)
        await run(sqlWriter.db, step)
      }
      await publish(writer, mode)
      await publish(sqlWriter, "localFirst")
      const written = await writer.db.getEngine().logicalStateDigest()
      expect(await referenceDigest(remote)).toBe(written)
      expect(await sqlWriter.db.getEngine().logicalStateDigest()).toBe(written)
      const expected = await results(writer.db)

      // Cold reopen from the remote on a fresh cache.
      const reopened = await openStore(remote, mode, { policy })
      expect(await reopened.db.getEngine().logicalStateDigest()).toBe(written)
      expect(await results(reopened.db)).toEqual(expected)
      if (mode === "remoteAuthoritative") {
        const materialization = reopened.db.getRevision()?.materialization
        expect(materialization?.kind).toBe("full")
        if (policy.mode === "everyMutation") {
          expect(materialization?.checkpoint).toEqual({
            sequence: reopened.db.getRevision()?.sequence,
            trust: "restored",
          })
          expect(materialization?.replayedMutations).toBe(0)
        } else if (policy.mode === "interval" && policy.mutations === 4) {
          expect(materialization?.checkpoint?.trust).toBe("verified")
        } else {
          expect(materialization?.checkpoint).toBeUndefined()
          expect(materialization?.replayedMutations).toBe(WORKLOAD.length)
        }
      }

      // The SQL-mode twin reopens by SQL replay to the same state.
      const sqlReopened = await openStore(sqlRemote, "localFirst", { journal: "sql" })
      expect(await sqlReopened.db.getEngine().logicalStateDigest()).toBe(written)

      // Writes after reopen continue counters, row ids, keys and constraints exactly.
      for (const sql of AFTER_REOPEN) {
        await reopened.db.execute(sql)
        await sqlReopened.db.execute(sql)
      }
      for (const [sql, rejection] of REJECTED_AFTER_REOPEN) {
        await expect(reopened.db.execute(sql)).rejects.toThrow(rejection)
        await expect(sqlReopened.db.execute(sql)).rejects.toThrow(rejection)
      }
      const after = await sqlReopened.db.getEngine().logicalStateDigest()
      expect(await reopened.db.getEngine().logicalStateDigest()).toBe(after)
      expect(await reopened.db.query("SELECT * FROM tickets ORDER BY n")).toEqual([
        { n: 10, title: "first" },
        { n: 15, title: "second" },
        { n: 100, title: "jump" },
        { n: 105, title: "after" },
      ])
      await publish(reopened, mode)
      expect(await referenceDigest(remote)).toBe(after)

      // Round trip: the reopened writer's own publications reopen again.
      const again = await openStore(remote, mode, { policy })
      expect(await again.db.getEngine().logicalStateDigest()).toBe(after)
      expect(await results(again.db)).toEqual(await results(reopened.db))
    })
  })

  it("preserves resolved values exactly: NULL, negative zero, infinities, NaN and strings", async () => {
    const remote = await newRemote()
    const writer = await openStore(remote, "sync")
    await writer.db.execute("CREATE TABLE v (id INT PRIMARY KEY, x FLOAT, s STRING, b BOOL)")
    await writer.db.execute("INSERT INTO v (id, x, s, b) VALUES (1, -0, 'é', TRUE)")
    await writer.db.execute("INSERT INTO v (id, x, s) VALUES (2, 1/0, 'é')")
    await writer.db.execute("INSERT INTO v (id, x) VALUES (3, -1/0)")
    // A positional NULL into a numeric column is stored as NaN (CAPTURE.md).
    await writer.db.execute("INSERT INTO v VALUES (4, NULL, NULL, NULL)")
    await writer.db.execute("INSERT INTO v (id, s) VALUES (5, '')")
    await writer.db.execute("UPDATE v SET s = NULL WHERE id = 1")
    const expected = await writer.db.query("SELECT * FROM v ORDER BY id")
    expect(Object.is(expected[0]?.["x"], -0)).toBe(true)
    expect(expected[3]?.["x"]).toBeNaN()
    for (const mode of MODES) {
      if (mode === "localFirst") continue
      const reopened = await openStore(remote, mode)
      const rows = await reopened.db.query("SELECT * FROM v ORDER BY id")
      expect(rows).toEqual(expected)
      expect(Object.is(rows[0]?.["x"], -0)).toBe(true)
      expect(rows[1]?.["x"]).toBe(Number.POSITIVE_INFINITY)
      expect(rows[2]?.["x"]).toBe(Number.NEGATIVE_INFINITY)
      expect(rows[3]?.["x"]).toBeNaN()
      expect(rows.map((row) => row["s"])).toEqual([null, "é", null, null, ""])
      expect(await reopened.db.query("SELECT id FROM v WHERE s IS NULL ORDER BY id")).toEqual([
        { id: 1 },
        { id: 3 },
        { id: 4 },
      ])
      expect(await reopened.db.getEngine().logicalStateDigest()).toBe(
        await writer.db.getEngine().logicalStateDigest(),
      )
    }
  })

  it("keyless identity survives reopen: identical rows stay distinct and row ids continue", async () => {
    const remote = await newRemote()
    const writer = await openStore(remote, "sync")
    await writer.db.execute("CREATE TABLE t (v INT)")
    await writer.db.execute("INSERT INTO t VALUES (1), (1), (2), (1)")
    await writer.db.execute("DELETE FROM t WHERE v = 2")
    const reopened = await openStore(remote, "sync")
    await reopened.db.execute("INSERT INTO t VALUES (3)")
    await reopened.db.execute("UPDATE t SET v = 9 WHERE v = 3")
    await reopened.db.execute("DELETE FROM t WHERE v = 1")
    const files = await remoteFiles(remote)
    const operations = (sequence: number) =>
      (JSON.parse(files.get(envelopePath(sequence)) as string) as { operations: object[] })
        .operations
    // Row ids 1–4 were allocated before reopen; the new row gets 5, is
    // addressed by it, and the three identical rows by their own ids.
    expect(operations(4)).toEqual([{ op: "insert", rid: 5, row: { v: 3 }, table: "t" }])
    expect(operations(5)).toEqual([
      { after: { v: 9 }, before: { v: 3 }, op: "update", rid: 5, table: "t" },
    ])
    expect(operations(6)).toEqual([
      { before: { v: 1 }, op: "delete", rid: 1, table: "t" },
      { before: { v: 1 }, op: "delete", rid: 2, table: "t" },
      { before: { v: 1 }, op: "delete", rid: 4, table: "t" },
    ])
    expect(await reopened.db.query("SELECT * FROM t")).toEqual([{ v: 9 }])
    expect(await referenceDigest(remote)).toBe(await reopened.db.getEngine().logicalStateDigest())
  })

  it("reopens from the local cache with no network operation (local-first and cached pins)", async () => {
    const remote = await newRemote()
    const local = await openStore(remote, "localFirst")
    for (const step of WORKLOAD) await run(local.db, step)
    const digest = await local.db.getEngine().logicalStateDigest()
    const reopened = await openStore(remote, "localFirst", { cacheDir: local.cacheDir })
    expect(await reopened.control.networkCalls()).toEqual([])
    expect(await reopened.db.getEngine().logicalStateDigest()).toBe(digest)
    await reopened.db.execute("INSERT INTO tickets (title) VALUES ('offline')")
    expect(await reopened.control.networkCalls()).toEqual([])

    await reopened.store.flush()
    const authority = await openStore(remote, "remoteAuthoritative")
    expect(await authority.db.getEngine().logicalStateDigest()).toBe(
      await reopened.db.getEngine().logicalStateDigest(),
    )
    const cached = await openStore(remote, "remoteAuthoritative", {
      cacheDir: authority.cacheDir,
      freshness: "cached",
    })
    expect(await cached.control.networkCalls()).toEqual([])
    expect(await cached.db.getEngine().logicalStateDigest()).toBe(
      await reopened.db.getEngine().logicalStateDigest(),
    )
  })

  it("parses and executes no SQL for row operations on a public reopen", async () => {
    const remote = await newRemote()
    const writer = await openStore(remote, "remoteAuthoritative", {
      policy: { mode: "interval", mutations: 6 },
    })
    for (const step of WORKLOAD) await run(writer.db, step)
    const reader = await openStore(remote, "remoteAuthoritative")
    const sql: string[] = []
    const engine = alasql as unknown as Record<string, (...args: unknown[]) => unknown>
    const prototype = (alasql as unknown as { Database: { prototype: Record<string, unknown> } })
      .Database.prototype
    const parse = engine["parse"] as (...args: unknown[]) => unknown
    const exec = prototype["exec"] as (...args: unknown[]) => unknown
    engine["parse"] = function (this: unknown, ...args: unknown[]) {
      sql.push(String(args[0]))
      return parse.apply(this, args)
    }
    prototype["exec"] = function (this: unknown, ...args: unknown[]) {
      sql.push(String(args[0]))
      return exec.apply(this, args)
    }
    let diagnostics: ReturnType<ReturnType<GitDb["getEngine"]>["structuredReplayDiagnostics"]>
    try {
      const cold = await openStore(remote, "remoteAuthoritative", {
        cacheDir: reader.cacheDir,
        freshness: "cached",
      })
      diagnostics = cold.db.getEngine().structuredReplayDiagnostics()
    } finally {
      engine["parse"] = parse
      prototype["exec"] = exec
    }
    // The checkpoint's rows and the tail's row operations ran no SQL; the only
    // SQL is the generated DDL of the recorded schema (trusted schema path).
    expect(diagnostics?.operations).toBeGreaterThan(0)
    expect(diagnostics?.checkpointRows).toBeGreaterThan(0)
    expect(sql.length).toBeGreaterThan(0)
    expect(sql.filter((text) => !/^(CREATE|ALTER|DROP) /.test(text))).toEqual([])
  })

  describe("refresh (remote-authoritative)", () => {
    it("replays only the appended envelopes and equals a cold open", async () => {
      const remote = await newRemote()
      const writer = await openStore(remote, "remoteAuthoritative")
      for (const step of WORKLOAD.slice(0, 6)) await run(writer.db, step)
      const reader = await openStore(remote, "remoteAuthoritative")
      const before = reader.db.getRevision()
      for (const step of WORKLOAD.slice(6)) await run(writer.db, step)
      const refreshed = await reader.db.refresh()
      expect(refreshed.previousRevision).toBe(before?.revision)
      expect(refreshed.materialization).toEqual({
        kind: "incremental",
        replayed: { from: (before?.sequence ?? 0) + 1, through: refreshed.sequence },
        replayedMutations: WORKLOAD.length - 6,
      })
      expect(reader.db.getEngine().structuredReplayDiagnostics()?.mode).toBe("incremental")
      const cold = await openStore(remote, "remoteAuthoritative")
      expect(await reader.db.getEngine().logicalStateDigest()).toBe(
        await cold.db.getEngine().logicalStateDigest(),
      )
      expect(await results(reader.db)).toEqual(await results(cold.db))
      // The refreshed handle keeps writing on exactly its installed revision,
      // and the first writer refreshes onto it incrementally.
      await reader.db.execute("INSERT INTO tickets (title) VALUES ('from reader')")
      const back = await writer.db.refresh()
      expect(back.materialization).toMatchObject({ kind: "incremental", replayedMutations: 1 })
      expect(await writer.db.getEngine().logicalStateDigest()).toBe(
        await reader.db.getEngine().logicalStateDigest(),
      )
      expect(await referenceDigest(remote)).toBe(await writer.db.getEngine().logicalStateDigest())
    })

    it("materializes in full from a newer checkpoint and from a stale checkpoint with a tail", async () => {
      const remote = await newRemote()
      const policy: SnapshotPolicy = { mode: "interval", mutations: 5 }
      const writer = await openStore(remote, "remoteAuthoritative", { policy })
      for (const step of WORKLOAD.slice(0, 3)) await run(writer.db, step)
      const reader = await openStore(remote, "remoteAuthoritative", { policy })
      // Sequence 5 writes a checkpoint; 6 and 7 are its tail.
      for (const step of WORKLOAD.slice(3, 7)) await run(writer.db, step)
      const refreshed = await reader.db.refresh()
      expect(refreshed.materialization.kind).toBe("full")
      expect(refreshed.materialization.fallbackReason).toMatch(/checkpoint/)
      expect(refreshed.materialization.checkpoint).toEqual({ sequence: 5, trust: "verified" })
      expect(refreshed.materialization.replayed).toEqual({ from: 6, through: refreshed.sequence })
      // Continuing on the same checkpoint is incremental again.
      await run(writer.db, WORKLOAD[7] as string)
      const next = await reader.db.refresh()
      expect(next.materialization).toMatchObject({ kind: "incremental", replayedMutations: 1 })
      expect(await reader.db.getEngine().logicalStateDigest()).toBe(
        await writer.db.getEngine().logicalStateDigest(),
      )
    })

    it("a refused revision leaves the installed state, revision and writes intact", async () => {
      const remote = await newRemote()
      const writer = await openStore(remote, "remoteAuthoritative")
      for (const step of WORKLOAD.slice(0, 10)) await run(writer.db, step)
      const reader = await openStore(remote, "remoteAuthoritative")
      const revision = reader.db.getRevision()
      const digest = await reader.db.getEngine().logicalStateDigest()
      const rows = await reader.db.query("SELECT * FROM teams")
      // A corrupt continuation: the delete's before-image does not match the row.
      const files = await remoteFiles(remote)
      const corrupt = appendEnvelope(files, [
        { before: { id: "t1", name: "Wrong" }, key: ["t1"], op: "delete", table: "teams" },
      ])
      await rawPush(remote, corrupt)
      const error = await reader.db.refresh().catch((caught: unknown) => caught)
      expectJournalError(error, "integrity")
      expect(reader.db.getRevision()).toEqual(revision)
      expect(await reader.db.getEngine().logicalStateDigest()).toBe(digest)
      expect(await reader.db.query("SELECT * FROM teams")).toEqual(rows)
      // A fixed continuation (the bad segment replaced) refreshes incrementally.
      const good = appendEnvelope(files, [
        {
          after: { name: "Renamed" },
          before: { name: "Storage" },
          key: ["t1"],
          op: "update",
          table: "teams",
        },
      ])
      await rawPush(remote, good)
      const refreshed = await reader.db.refresh()
      expect(refreshed.materialization).toMatchObject({ kind: "incremental", replayedMutations: 1 })
      expect(await reader.db.query("SELECT name FROM teams WHERE id = 't1'")).toEqual([
        { name: "Renamed" },
      ])
      expect(await referenceDigest(remote)).toBe(await reader.db.getEngine().logicalStateDigest())
    })
    it.each([
      ["checkpoint plus tail", { mode: "interval", mutations: 6 } as SnapshotPolicy],
      ["checkpoint only", { mode: "everyMutation" } as SnapshotPolicy],
    ])("%s: a descendant that rewrites the installed checkpoint is replayed in full and refused", async (_label, policy) => {
      const remote = await newRemote()
      const writer = await openStore(remote, "remoteAuthoritative", { policy })
      for (const step of WORKLOAD.slice(0, 7)) await run(writer.db, step)
      const reader = await openStore(remote, "remoteAuthoritative", { policy })
      expect(reader.db.getRevision()?.materialization.checkpoint).toBeDefined()
      const good = await remote.head()
      const files = await remoteFiles(remote)
      const head = files.get("log/checkpoint.structured.json") as string
      const pagePath = [...files.keys()].find(
        (path) =>
          path.startsWith("log/checkpoint/") && files.get(path)?.includes('"Query"') === true,
      ) as string
      const page = files.get(pagePath) as string
      const revision = reader.db.getRevision()
      const digest = await reader.db.getEngine().logicalStateDigest()
      const view = async (db: GitDb) => [
        await db.query("SELECT * FROM teams"),
        await db.query("SELECT * FROM people"),
        await db.query("SELECT * FROM tags WHERE label = 'x'"),
      ]
      const before = await view(reader.db)
      // Each rewrite keeps the manifest and every segment; only checkpoint
      // files change, so the manifest entry still matches the installed one.
      const rewrites: readonly (readonly [string, Record<string, string | null>, string])[] = [
        ["a corrupted head", { "log/checkpoint.structured.json": "{}" }, "digest"],
        ["a re-encoded head", { "log/checkpoint.structured.json": `${head}\n` }, "digest"],
        ["a missing page", { [pagePath]: null }, "sequence"],
        ["an altered page", { [pagePath]: page.replace('"Query"', '"Tampered"') }, "digest"],
      ]
      for (const [name, rewrite, category] of rewrites) {
        await runGit(["--git-dir", remote.gitDir, "update-ref", "refs/heads/main", good])
        await rawPush(remote, rewrite)
        const error = await reader.db.refresh().catch((caught: unknown) => caught)
        expectJournalError(error, category)
        // An independent cold open refuses the same revision.
        expectJournalError(
          await openStore(remote, "remoteAuthoritative").catch((caught: unknown) => caught),
          category,
        )
        expect(reader.db.getRevision(), name).toEqual(revision)
        expect(await reader.db.getEngine().logicalStateDigest(), name).toBe(digest)
        expect(await view(reader.db), name).toEqual(before)
        // The cached view still serves the previously installed revision.
        const cached = await openStore(remote, "remoteAuthoritative", {
          cacheDir: reader.cacheDir,
          freshness: "cached",
        })
        expect(cached.db.getRevision()?.revision, name).toBe(revision?.revision)
        expect(await cached.db.getEngine().logicalStateDigest(), name).toBe(digest)
      }
      // The untouched checkpoint with an append-only tail still refreshes
      // incrementally (no new checkpoint under the interval policy).
      await runGit(["--git-dir", remote.gitDir, "update-ref", "refs/heads/main", good])
      await run(writer.db, WORKLOAD[7] as string)
      const refreshed = await reader.db.refresh()
      expect(refreshed.materialization).toMatchObject(
        policy.mode === "everyMutation"
          ? { kind: "full", fallbackReason: expect.stringMatching(/checkpoint/) }
          : { kind: "incremental", replayedMutations: 1 },
      )
      expect(await reader.db.getEngine().logicalStateDigest()).toBe(
        await writer.db.getEngine().logicalStateDigest(),
      )
    })
  })

  describe("corrupt journals are refused before anything is installed", () => {
    type Corruption = {
      readonly name: string
      readonly category: string
      readonly files: (files: ReadonlyMap<string, string>) => Record<string, string | null>
    }
    const CORRUPTIONS: readonly Corruption[] = [
      {
        category: "integrity",
        files: (files) =>
          appendEnvelope(files, [
            {
              after: { name: "x" },
              before: { name: "not the row" },
              key: ["t1"],
              op: "update",
              table: "teams",
            },
          ]),
        name: "a before-image that does not match",
      },
      {
        category: "malformed",
        files: (files) => {
          const next = appendEnvelope(files, [])
          const path = Object.keys(next).find((key) => key.startsWith("log/")) as string
          return { ...next, [path]: (next[path] as string).slice(0, -5) }
        },
        name: "a truncated envelope",
      },
      {
        category: "unsupportedVersion",
        files: (files) => appendEnvelope(files, [], { formatVersion: 2 }),
        name: "an unknown envelope format version",
      },
      {
        category: "unknownOperation",
        files: (files) =>
          appendEnvelope(files, [{ op: "renameTable", table: "tags", to: "labels" }]),
        name: "an operation this reader does not implement",
      },
      {
        category: "sequence",
        files: (files) => {
          const next = appendEnvelope(files, [], { firstSequence: 1 })
          return next
        },
        name: "a non-contiguous envelope",
      },
      {
        category: "integrity",
        files: (files) =>
          appendEnvelope(files, [
            { op: "insert", row: { n: "10", title: "string key" }, table: "tickets" },
          ]),
        name: "distinct keys that collide in the engine's index (PG-9)",
      },
      {
        category: "integrity",
        files: (files) =>
          appendEnvelope(files, [
            { op: "insert", row: { label: "x", note: null, weight: 1 }, rid: 2, table: "tags" },
          ]),
        name: "a reused row id",
      },
    ]

    it.each(MODES)("%s: open, bootstrap and adoption refuse every corruption", async (mode) => {
      const remote = await newRemote()
      const writer = await openStore(remote, "sync")
      for (const step of WORKLOAD) await run(writer.db, step)
      const good = await remote.head()
      const base = await remoteFiles(remote)
      for (const corruption of CORRUPTIONS) {
        // Restore the good journal, then publish the corruption on top of it.
        await runGit(["--git-dir", remote.gitDir, "update-ref", "refs/heads/main", good])
        await rawPush(remote, corruption.files(base))
        const refs = await remote.allRefs()
        const cacheDir = join(await scratch("cache"), "cache.git")
        const error = await openStore(remote, mode, { cacheDir }).catch((caught: unknown) => caught)
        expectJournalError(error, corruption.category)
        expect(await remote.allRefs(), corruption.name).toEqual(refs)
        if (mode === "localFirst") {
          // Bootstrap replays before it installs: no local state is left behind.
          expect(await installedRefs(cacheDir), corruption.name).toEqual([])
        }
      }
    })

    it("a tampered checkpoint page and a checkpoint state that differs from its digest", async () => {
      const remote = await newRemote()
      const writer = await openStore(remote, "sync", { policy: { mode: "everyMutation" } })
      for (const step of WORKLOAD.slice(0, 10)) await run(writer.db, step)
      const good = await remote.head()
      const files = await remoteFiles(remote)
      const pagePath = [...files.keys()].find(
        (path) =>
          path.startsWith("log/checkpoint/") && files.get(path)?.includes('"Query"') === true,
      ) as string
      const page = files.get(pagePath) as string
      await rawPush(remote, { [pagePath]: page.replace('"Query"', '"Tampered"') })
      expectJournalError(
        await openStore(remote, "sync").catch((caught: unknown) => caught),
        "digest",
      )
      // A self-consistent page whose rows differ from the checkpoint's stateDigest.
      await runGit(["--git-dir", remote.gitDir, "update-ref", "refs/heads/main", good])
      const tampered = page.replace('"Query"', '"Tampered"')
      const hex = sha256Digest(tampered).slice("sha256:".length)
      const head = (files.get("log/checkpoint.structured.json") as string).replace(
        pagePath.slice("log/checkpoint/".length, -".json".length),
        hex,
      )
      const manifest = JSON.parse(files.get("manifest.json") as string)
      manifest.journal.checkpoint.digest = sha256Digest(head)
      await rawPush(remote, {
        [pagePath]: null,
        [`log/checkpoint/${hex}.json`]: tampered,
        "log/checkpoint.structured.json": head,
        "manifest.json": canonicalJson(manifest),
      })
      expectJournalError(
        await openStore(remote, "sync").catch((caught: unknown) => caught),
        "digest",
      )
    })

    it("local-first adoption replays the remote advance and refuses a corrupt one", async () => {
      const remote = await newRemote()
      const writer = await openStore(remote, "sync")
      for (const step of WORKLOAD.slice(0, 8)) await run(writer.db, step)
      const local = await openStore(remote, "localFirst", { manual: true })
      // A good remote advance is adopted and reopens with the new state.
      await writer.db.execute("INSERT INTO tickets (title) VALUES ('remote')")
      const adopted = await local.store.sync()
      expect(adopted.status).toBe("adopted")
      const reopened = await openStore(remote, "localFirst", {
        cacheDir: local.cacheDir,
        manual: true,
      })
      expect(await reopened.db.getEngine().logicalStateDigest()).toBe(
        await writer.db.getEngine().logicalStateDigest(),
      )
      // A corrupt remote advance is not adopted; local state is unchanged.
      const localRefs = await installedRefs(local.cacheDir)
      await rawPush(
        remote,
        appendEnvelope(await remoteFiles(remote), [
          { before: { id: "t1", name: "Wrong" }, key: ["t1"], op: "delete", table: "teams" },
        ]),
      )
      const refused = await reopened.store.sync()
      expect(refused.status).toBe("invalidRemote")
      expect(String((refused as { error: Error }).error.message)).toMatch(/integrity/)
      expect(await installedRefs(local.cacheDir)).toEqual(localRefs)
      expect(await reopened.db.getEngine().logicalStateDigest()).toBe(
        await writer.db.getEngine().logicalStateDigest(),
      )
    })
  })

  describe("a column added with a lower-case type coerces alike before and after reopen", () => {
    const SETUP = [
      "CREATE TABLE items (id INT PRIMARY KEY)",
      "ALTER TABLE items ADD COLUMN payload int",
      "INSERT INTO items VALUES (1, '12')",
    ]
    const LATER = [
      "INSERT INTO items VALUES (2, '12')",
      "INSERT INTO items (id, payload) VALUES (3, '12')",
      "UPDATE items SET payload = '7' WHERE id = 3",
    ]
    const EXPECTED = [
      { id: 1, payload: 12 },
      { id: 2, payload: 12 },
      { id: 3, payload: "7" },
    ]
    it.each(
      MODES.flatMap((mode) => POLICIES.map(([label, policy]) => [mode, label, policy] as const)),
    )("%s, snapshot policy %s", async (mode, _label, policy) => {
      const uninterrupted = await newRemote()
      const writer = await openStore(uninterrupted, mode, { policy })
      for (const sql of [...SETUP, ...LATER]) await writer.db.execute(sql)
      await publish(writer, mode)
      const interrupted = await newRemote()
      const first = await openStore(interrupted, mode, { policy })
      for (const sql of SETUP) await first.db.execute(sql)
      await publish(first, mode)
      const reopened = await openStore(interrupted, mode, { policy })
      for (const sql of LATER) await reopened.db.execute(sql)
      await publish(reopened, mode)
      const query = "SELECT * FROM items ORDER BY id"
      expect(await writer.db.query(query)).toEqual(EXPECTED)
      expect(await reopened.db.query(query)).toEqual(EXPECTED)
      expect(await reopened.db.getEngine().logicalStateDigest()).toBe(
        await writer.db.getEngine().logicalStateDigest(),
      )
      // Both journals are the same canonical documents apart from envelope
      // ids and times, and a further cold open of each equals the writer.
      for (const remote of [uninterrupted, interrupted]) {
        expect(await referenceDigest(remote)).toBe(await writer.db.getEngine().logicalStateDigest())
        const cold = await openStore(remote, "sync")
        expect(await cold.db.query(query)).toEqual(EXPECTED)
      }
    })

    it("SQL mode keeps AlaSQL's lower-case ADD COLUMN type (no coercion)", async () => {
      const remote = await newRemote()
      const writer = await openStore(remote, "sync", { journal: "sql" })
      for (const sql of [...SETUP, ...LATER]) await writer.db.execute(sql)
      expect(await writer.db.query("SELECT * FROM items ORDER BY id")).toEqual([
        { id: 1, payload: "12" },
        { id: 2, payload: "12" },
        { id: 3, payload: "7" },
      ])
    })
  })

  it("SQL-mode stores keep refusing a structured database (SPEC.md §17)", async () => {
    const remote = await newRemote()
    const writer = await openStore(remote, "sync")
    await writer.db.execute("CREATE TABLE t (id INT PRIMARY KEY)")
    const head = await remote.head()
    for (const mode of MODES) {
      await expect(openStore(remote, mode, { journal: "sql" })).rejects.toThrow()
    }
    expect(await remote.head()).toBe(head)
  })
})
