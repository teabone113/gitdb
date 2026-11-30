import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { z } from "zod"
import { defineTable, GitDb, NativeGitPlaintextStore, type SnapshotPolicy } from "../src/index.js"
import { runGit } from "../src/native-git/git-cli.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { CONSTRAINT_CASES, type Step } from "./sql-constraint-cases.js"
import { replayStoredDatabase } from "./structured-journal-reference.js"
import { cleanup, filesAt, scratch, storedDatabase } from "./support/structured-journal.js"

/**
 * SQL/structured parity (#35, #36): the shared constraint cases
 * (`sql-constraint-cases.ts`, also run by the backend and publication-mode
 * parity suites) and a CRUD flow run through the ordinary GitDb API against
 * a SQL-journal and a structured-journal native Git database with identical
 * fixtures. Every step must have the same outcome in both; the SQL database
 * is then reopened (journal replay), and its logical state (schemas, keys,
 * constraints, identity counters, indexes and rows; SPEC.md §13) must equal
 * both the structured handle's and the independent reference reader's replay
 * of the structured bytes. The structured database is then reopened too, on a
 * same cache (structured replay, #36), and must hold the same state; the
 * cases' after-reopen steps run on both reopened handles with identical
 * outcomes, and a further cold reopen of the structured database from the
 * remote on a fresh cache (a writable round trip) must again equal the reopened SQL state and the reference
 * reader's replay of the bytes it wrote.
 */

const NEVER: SnapshotPolicy = { mode: "interval", mutations: 1_000_000_000 }

type Database = {
  readonly db: GitDb
  readonly store: NativeGitPlaintextStore
  readonly cacheDir: string
}

async function open(
  remote: BareGitHubRemote,
  journal: "sql" | "structured",
  cacheDir?: string,
  tables?: Parameters<typeof GitDb.open>[0]["tables"],
): Promise<Database> {
  const dir = cacheDir ?? join(await scratch(journal), "cache.git")
  const store = new NativeGitPlaintextStore({
    bootstrap: "remote",
    cacheDir: dir,
    journal,
    publication: "localFirst",
    remote: remote.url,
  })
  const db = await GitDb.open({
    snapshotPolicy: NEVER,
    store,
    ...(tables === undefined ? {} : { syncSchema: true, tables }),
  })
  return { cacheDir: dir, db, store }
}

type Outcome = { readonly rejected: string } | { readonly rows: unknown }

async function outcome(db: GitDb, sql: string): Promise<Outcome> {
  try {
    return { rows: (await db.execute(sql)).rows }
  } catch (error: unknown) {
    return { rejected: error instanceof Error ? error.message : String(error) }
  }
}

async function runStep(sql: Database, structured: Database, step: Step): Promise<void> {
  const left = await outcome(sql.db, step.sql)
  const right = await outcome(structured.db, step.sql)
  if (step.rejects !== undefined) {
    expect("rejected" in left && left.rejected, step.sql).toContain(step.rejects)
    expect("rejected" in right && right.rejected, step.sql).toContain(step.rejects)
    return
  }
  expect(right, step.sql).toEqual(left)
  if (step.rows !== undefined) expect(left, step.sql).toEqual({ rows: step.rows })
}

async function structuredReplayDigest(database: Database): Promise<string> {
  const tip = (
    await runGit(["--git-dir", database.cacheDir, "rev-parse", database.store.localCommittedRef])
  ).stdout
    .toString("utf8")
    .trim()
  return replayStoredDatabase(storedDatabase(await filesAt(database.cacheDir, tip))).digest
}

describe("SQL and structured journal parity (#35)", { timeout: 600_000 }, () => {
  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    for (const dispose of cleanup.splice(0).reverse()) await dispose()
  })

  it.each(
    CONSTRAINT_CASES.map((testCase) => [testCase.name, testCase] as const),
  )("%s", async (_name, testCase) => {
    const remote = await BareGitHubRemote.create()
    cleanup.push(() => remote.dispose())
    const sql = await open(remote, "sql")
    const structured = await open(remote, "structured")
    for (const step of testCase.steps) await runStep(sql, structured, step)
    const written = await structured.db.getEngine().logicalStateDigest()
    expect(await structuredReplayDigest(structured)).toBe(written)
    expect(await sql.db.getEngine().logicalStateDigest()).toBe(written)
    // Reopen the SQL database by journal replay on the same cache.
    const reopened = await open(remote, "sql", sql.cacheDir)
    expect(reopened.db.getEngine().getRevision()).toBeUndefined()
    expect(await reopened.db.getEngine().logicalStateDigest()).toBe(written)
    // Reopen the structured database by structured replay on the same cache.
    const replayed = await open(remote, "structured", structured.cacheDir)
    expect(await replayed.db.getEngine().logicalStateDigest()).toBe(written)
    for (const step of testCase.afterReopen) await runStep(reopened, replayed, step)
    const after = await reopened.db.getEngine().logicalStateDigest()
    expect(await replayed.db.getEngine().logicalStateDigest()).toBe(after)
    expect(await structuredReplayDigest(replayed)).toBe(after)
    // Round trip: what the reopened structured handle wrote reopens again,
    // from the remote on a fresh cache.
    await replayed.store.flush()
    const again = await open(remote, "structured")
    expect(await again.db.getEngine().logicalStateDigest()).toBe(after)
  })

  it("CRUD API and table schema sync", async () => {
    const Person = defineTable({
      columns: { active: "BOOL", id: "STRING", name: "STRING", score: "INT" },
      indexes: [{ columns: ["name"], name: "people_name_idx" }],
      name: "people",
      primaryKey: "id",
      row: z.object({ active: z.boolean(), id: z.string(), name: z.string(), score: z.number() }),
    })
    const remote = await BareGitHubRemote.create()
    cleanup.push(() => remote.dispose())
    const sql = await open(remote, "sql", undefined, [Person])
    const structured = await open(remote, "structured", undefined, [Person])
    for (const database of [sql, structured]) {
      const people = database.db.table(Person)
      await people.insert({ active: true, id: "p1", name: "Ada", score: 1 })
      await people.insertMany([
        { active: false, id: "p2", name: "Grace", score: 2 },
        { active: true, id: "p3", name: "Edsger", score: 3 },
      ])
      await people.upsert({ active: true, id: "p2", name: "Grace", score: 20 })
      await people.upsertMany([
        { active: false, id: "p3", name: "Edsger", score: 30 },
        { active: true, id: "p4", name: "Barbara", score: 4 },
      ])
      await people.deleteWhere({ active: false })
    }
    const rows = async (database: Database) => ({
      all: await database.db.query("SELECT * FROM people ORDER BY id"),
      indexed: await database.db.query("SELECT * FROM people WHERE name = 'Grace'"),
      selected: await database.db.table(Person).select({ active: true }),
    })
    expect(await rows(structured)).toEqual(await rows(sql))
    const written = await structured.db.getEngine().logicalStateDigest()
    expect(await structuredReplayDigest(structured)).toBe(written)
    const reopened = await open(remote, "sql", sql.cacheDir, [Person])
    expect(await reopened.db.getEngine().logicalStateDigest()).toBe(written)
    expect(await rows(structured)).toEqual(await rows(reopened))
    // The structured database reopens by structured replay with the same rows,
    // and keeps writing through the CRUD API after reopen.
    const replayed = await open(remote, "structured", structured.cacheDir, [Person])
    expect(await replayed.db.getEngine().logicalStateDigest()).toBe(written)
    expect(await rows(replayed)).toEqual(await rows(reopened))
    for (const database of [reopened, replayed]) {
      const people = database.db.table(Person)
      await people.upsert({ active: true, id: "p1", name: "Ada", score: 10 })
      await people.insert({ active: false, id: "p5", name: "Grace", score: 5 })
      await people.deleteWhere({ id: "p4" })
    }
    expect(await rows(replayed)).toEqual(await rows(reopened))
    const after = await reopened.db.getEngine().logicalStateDigest()
    expect(await replayed.db.getEngine().logicalStateDigest()).toBe(after)
    expect(await structuredReplayDigest(replayed)).toBe(after)
    await replayed.store.flush()
    const again = await open(remote, "structured", undefined, [Person])
    expect(await again.db.getEngine().logicalStateDigest()).toBe(after)
    expect(await rows(again)).toEqual(await rows(reopened))
  })
})
