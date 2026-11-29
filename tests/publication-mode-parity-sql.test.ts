import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { defineTable, GitDb, type SnapshotPolicy } from "../src/index.js"
import { GitDbEngine } from "../src/sql/engine.js"
import { hermeticGitEnvironment } from "./native-git-fixtures.js"
import { CONSTRAINT_CASES, type Step } from "./sql-constraint-cases.js"
import { DATABASE_REFS } from "./support/database-refs.js"
import {
  type ParityScenario,
  PublicationModeLab,
  runAcrossModes as runAcrossModes_,
} from "./support/publication-modes.js"

/**
 * Application-level parity across publication modes (#20): SQL, indexes,
 * bulk table operations and constraints. Core CRUD, transactions and snapshots
 * are in `publication-mode-parity.test.ts`; both use the same mode runner.
 *
 * Every scenario runs the same statements, table operations and assertions,
 * taken from the existing Phase 1 suites, under each of:
 * legacy REST, native Git sync (Phase 1), local-first with manual flush and
 * local-first with automatic background publication. Each mode runs on its own
 * temporary bare remote. After the scenario (which reopens its database), the
 * local-first modes publish, and the published remote is read back through a
 * Phase 1 native reader on a fresh cache, the legacy REST adapter and the
 * browser fetch adapter. Every mode must produce the same operation results,
 * reopened state, published state, journal and published files. Commit
 * history must equal Phase 1 sync history, except that local-first folds a due
 * visible snapshot into its transaction's commit (one commit per transaction).
 *
 * #33: the whole suite runs on the Phase 1-3 branch configuration and on a
 * custom database ref (`DATABASE_REFS`), unchanged, as the core parity suite does.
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

const PersonTable = defineTable({
  columns: { id: "STRING", name: "STRING", team_id: "STRING" },
  name: "people",
  primaryKey: "id",
  row: z.object({ id: z.string(), name: z.string(), team_id: z.string() }),
})

const IndexedPersonTable = defineTable({
  columns: { id: "STRING", name: "STRING", team_id: "STRING" },
  indexes: [{ columns: ["team_id"], name: "people_team_id_idx" }],
  name: "people",
  primaryKey: "id",
  row: z.object({ id: z.string(), name: z.string(), team_id: z.string() }),
})

const LoosePersonTable = defineTable({
  columns: { id: "STRING", name: "STRING", team_id: "STRING" },
  name: "people",
  primaryKey: "id",
  row: z.object({
    id: z.string(),
    name: z.union([z.string(), z.object({ nested: z.boolean() })]),
    team_id: z.string(),
  }),
})

const NO_SNAPSHOTS: SnapshotPolicy = { mode: "interval", mutations: 1_000 }
const EVERY_MUTATION: SnapshotPolicy = { mode: "everyMutation" }

describe.each(DATABASE_REFS)("SQL and index parity across publication modes ($name)", {
  timeout: 300_000,
}, ({ ref }) => {
  const lab = new PublicationModeLab(
    (remote) => {
      github.remote = remote
    },
    { ref },
  )

  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    await lab.dispose()
    github.remote = undefined
  })

  const runAcrossModes = async (scenario: ParityScenario) =>
    await runAcrossModes_(lab, scenario, expect)

  it("uses primary and secondary indexes for equality lookups, and rebuilds them on reopen", async () => {
    await runAcrossModes({
      name: "indexes",
      run: async (openStore) => {
        const engine = await GitDbEngine.open({
          snapshotPolicy: EVERY_MUTATION,
          store: openStore(),
        })
        const db = new GitDb(engine)
        await db.createTable(IndexedPersonTable)
        const people = db.table(IndexedPersonTable)
        await people.insertMany(peopleRows(40))
        const before = engine.getIndexStats()
        const byPrimary = await people.select({ id: "p7" })
        const bySecondary = await people.select({ team_id: "storage" })
        expect(byPrimary).toEqual([{ id: "p7", name: "Person 7", team_id: "runtime" }])
        expect(bySecondary).toHaveLength(20)
        expect(engine.getIndexStats()).toMatchObject({
          indexedRows: 40,
          lookupHits: before.lookupHits + 2,
        })
        // Then: a reopened engine rebuilds the indexes from committed state.
        const reopened = await GitDbEngine.open({ store: openStore() })
        const again = await new GitDb(reopened).table(IndexedPersonTable).select({
          team_id: "storage",
        })
        expect(again).toHaveLength(20)
        expect(reopened.getIndexStats()).toMatchObject({ indexedRows: 40, lookupHits: 1 })
        return { byPrimary, bySecondary: bySecondary.length, reopenedLookup: again.length }
      },
      state: async (db) => ({
        runtime: await db.query("SELECT id FROM people WHERE team_id = 'runtime' ORDER BY id"),
        storage: (await db.table(IndexedPersonTable).select({ team_id: "storage" })).length,
      }),
    })
  })

  it("applies bulk table operations as atomic transactions", async () => {
    await runAcrossModes({
      name: "bulk table API",
      run: async (openStore) => {
        const db = await GitDb.open({
          snapshotPolicy: EVERY_MUTATION,
          store: openStore(),
          syncSchema: true,
          tables: [PersonTable],
        })
        const people = db.table(PersonTable)
        const empty = await people.insertMany([])
        const inserted = await people.insertMany([{ id: "p1", name: "Lin", team_id: "storage" }])
        const invalid = await db
          .table(LoosePersonTable)
          .insertMany([
            { id: "p50", name: "Lin", team_id: "storage" },
            { id: "bad", name: { nested: true }, team_id: "runtime" },
          ])
          .then(
            () => "committed",
            (error: Error) => error.message,
          )
        expect(invalid).toContain("table value for name")
        const upserted = await people.upsertMany(
          Array.from({ length: 100 }, (_, index) => ({
            id: `p${index + 1}`,
            name: `Person ${index + 1}`,
            team_id: index % 2 === 0 ? "storage" : "runtime",
          })),
        )
        expect(await db.query("SELECT * FROM people WHERE id = 'p1'")).toEqual([
          { id: "p1", name: "Person 1", team_id: "storage" },
        ])
        await expect(db.query("SELECT id FROM people WHERE id = 'bad'")).resolves.toEqual([])
        return { empty, inserted, invalid, upserted }
      },
      state: async (db) => ({
        count: await db.query("SELECT COUNT(*) AS n FROM people"),
        groups: await db.query("SELECT team_id, COUNT(*) AS n FROM people GROUP BY team_id"),
        sample: await db.query(
          "SELECT * FROM people WHERE id IN ('p1', 'p50', 'p100') ORDER BY id",
        ),
      }),
    })
  })

  it("executes joins and aggregates and replays them after reopen", async () => {
    await runAcrossModes({
      name: "joins and aggregates",
      run: async (openStore) => {
        const db = await GitDb.open({ snapshotPolicy: NO_SNAPSHOTS, store: openStore() })
        await db.execute("CREATE TABLE users (id STRING, name STRING, org_id STRING)")
        await db.execute("CREATE TABLE orgs (id STRING, name STRING)")
        await db.execute("INSERT INTO orgs VALUES ('o1', 'Core')")
        await db.execute("INSERT INTO users VALUES ('u1', 'Ada', 'o1')")
        await db.execute("INSERT INTO users VALUES ('u2', 'Grace', 'o1')")
        const queries = await joinsAndAggregates(db)
        expect(queries.joined).toEqual([
          { org_name: "Core", user_name: "Ada" },
          { org_name: "Core", user_name: "Grace" },
        ])
        expect(queries.aggregate).toEqual([{ members: 2, org_id: "o1" }])
        const reopened = await GitDb.open({ snapshotPolicy: NO_SNAPSHOTS, store: openStore() })
        expect(await joinsAndAggregates(reopened)).toEqual(queries)
        return queries
      },
      state: joinsAndAggregates,
    })
  })

  describe("SQL constraints and schema metadata", () => {
    it.each(CONSTRAINT_CASES)("enforces $name like Phase 1 in every mode", async (constraint) => {
      await runAcrossModes({
        name: constraint.name,
        run: async (openStore) => {
          const db = await GitDb.open({ snapshotPolicy: NO_SNAPSHOTS, store: openStore() })
          const steps = await runSteps(db, constraint.steps, "open")
          const reopened = await GitDb.open({ snapshotPolicy: NO_SNAPSHOTS, store: openStore() })
          const afterReopen = await runSteps(reopened, constraint.afterReopen, "reopened")
          return { afterReopen, steps }
        },
        state: async (db) => await dumpTables(db, [...constraint.steps, ...constraint.afterReopen]),
      })
    })
  })
})

async function runSteps(db: GitDb, steps: readonly Step[], label: string): Promise<unknown[]> {
  const outcomes: unknown[] = []
  for (const step of steps) {
    const attempt = db.execute(step.sql)
    if (step.rejects !== undefined) {
      await expect(attempt, `${label}: ${step.sql}`).rejects.toThrow(step.rejects)
      outcomes.push("rejected")
      continue
    }
    const result = await attempt
    if (step.rows !== undefined) {
      expect(result.rows, `${label}: ${step.sql}`).toEqual(step.rows)
    }
    outcomes.push(result.rows)
  }
  return outcomes
}

/** Every table a case creates, with its rows in a stable order, or `absent` once dropped. */
async function dumpTables(db: GitDb, steps: readonly Step[]): Promise<unknown> {
  const names = new Set<string>()
  for (const step of steps) {
    const match = /^CREATE TABLE (\w+)/i.exec(step.sql)
    if (match?.[1] !== undefined) names.add(match[1])
  }
  const out: Record<string, unknown> = {}
  for (const name of [...names].sort()) {
    out[name] = await db.query(`SELECT * FROM ${name}`).then(
      (rows) => [...rows].map((row) => JSON.stringify(row)).sort(),
      () => "absent",
    )
  }
  return out
}

async function joinsAndAggregates(db: GitDb) {
  return {
    aggregate: await db.query("SELECT org_id, COUNT(*) AS members FROM users GROUP BY org_id"),
    joined: await db.query(
      "SELECT users.name AS user_name, orgs.name AS org_name FROM users JOIN orgs ON users.org_id = orgs.id ORDER BY users.name",
    ),
  }
}

function peopleRows(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `p${index}`,
    name: `Person ${index}`,
    team_id: index % 2 === 0 ? "storage" : "runtime",
  }))
}
