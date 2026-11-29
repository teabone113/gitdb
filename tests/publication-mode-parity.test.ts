import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import {
  EXPECTED_FINAL,
  logicalState,
  runBackendSwitch,
} from "../examples/backend-switching/round-trip.mjs"
import { defineTable, GitDb, type SnapshotPolicy } from "../src/index.js"
import { hermeticGitEnvironment } from "./native-git-fixtures.js"
import { DATABASE_REFS } from "./support/database-refs.js"
import {
  type ParityScenario,
  PublicationModeLab,
  runAcrossModes as runAcrossModes_,
} from "./support/publication-modes.js"

/**
 * Application-level parity across publication modes (#20).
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

const TeamTable = defineTable({
  columns: { id: "STRING", name: "STRING" },
  name: "teams",
  primaryKey: "id",
  row: z.object({ id: z.string(), name: z.string() }),
})

const PersonTable = defineTable({
  columns: { id: "STRING", name: "STRING", team_id: "STRING" },
  name: "people",
  primaryKey: "id",
  row: z.object({ id: z.string(), name: z.string(), team_id: z.string() }),
})

const TABLES = [TeamTable, PersonTable]
const JOIN_SQL =
  "SELECT p.id AS person, t.name AS team FROM people p JOIN teams t ON p.team_id = t.id ORDER BY p.id"
const NO_SNAPSHOTS: SnapshotPolicy = { mode: "interval", mutations: 1_000 }
const EVERY_MUTATION: SnapshotPolicy = { mode: "everyMutation" }

describe.each(DATABASE_REFS)("application parity across publication modes ($name)", {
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

  describe("backend-switching round trip (CRUD, upsert, joins, filters, transaction, rollback, reopen)", () => {
    it.each([
      { name: "every mutation", policy: EVERY_MUTATION },
      { name: "interval 3", policy: { mode: "interval", mutations: 3 } },
      { name: "interval 1000", policy: NO_SNAPSHOTS },
    ] satisfies readonly {
      readonly name: string
      readonly policy: SnapshotPolicy
    }[])("matches across modes with snapshot policy $name", async ({ policy }) => {
      await runAcrossModes({
        name: "backend switching",
        run: async (openStore) => {
          const result = await runBackendSwitch({
            gitdb: { defineTable, GitDb },
            openStore: () => openStore(),
            snapshotPolicy: policy,
          })
          expect(result.finalState).toEqual(EXPECTED_FINAL)
          return result
        },
        state: async (db) => await logicalState(db, TeamTable, PersonTable),
      })
    })
  })

  it("initializes schema on a nonempty ref and round-trips CRUD after reopen", async () => {
    await runAcrossModes({
      name: "schema and CRUD",
      run: async (openStore) => {
        const db = await GitDb.open({
          snapshotPolicy: EVERY_MUTATION,
          store: openStore(),
          syncSchema: true,
          tables: TABLES,
        })
        const results = {
          teams: await db.table(TeamTable).insertMany([
            { id: "t1", name: "Storage" },
            { id: "t2", name: "Runtime" },
          ]),
          insert: await db.table(PersonTable).insert({ id: "p1", name: "Lin", team_id: "t1" }),
          insertMany: await db.table(PersonTable).insertMany([
            { id: "p2", name: "Mara", team_id: "t2" },
            { id: "p3", name: "Oskar", team_id: "t1" },
          ]),
          update: (await db.execute("UPDATE people SET name = 'Lin Q' WHERE id = 'p1'")).rowCount,
          upsertMany: await db.table(PersonTable).upsertMany([
            { id: "p2", name: "Mara", team_id: "t1" },
            { id: "p4", name: "Quill", team_id: "t2" },
          ]),
          deleted: await db.table(PersonTable).deleteWhere({ id: "p3" }),
        }
        expect(results.deleted).toBe(1)
        const reopened = await GitDb.open({ store: openStore(), syncSchema: true, tables: TABLES })
        const state = await committedState(reopened)
        expect(state.people).toEqual([
          { id: "p1", name: "Lin Q", team_id: "t1" },
          { id: "p2", name: "Mara", team_id: "t1" },
          { id: "p4", name: "Quill", team_id: "t2" },
        ])
        expect(state.join).toEqual([
          { person: "p1", team: "Storage" },
          { person: "p2", team: "Storage" },
          { person: "p4", team: "Runtime" },
        ])
        return results
      },
      state: committedState,
    })
  })

  it("commits a multi-statement transaction atomically and rolls back a failed one", async () => {
    await runAcrossModes({
      name: "transaction and rollback",
      run: async (openStore) => {
        const db = await GitDb.open({
          snapshotPolicy: NO_SNAPSHOTS,
          store: openStore(),
          syncSchema: true,
          tables: TABLES,
        })
        await db.table(TeamTable).insert({ id: "t1", name: "Storage" })
        const before = (await openStore().readManifest()) ?? fail()
        const committed = await db.transaction(async (tx) => {
          const added = await tx.execute("INSERT INTO teams VALUES ('t2', 'Runtime')")
          await tx.execute("INSERT INTO people VALUES ('p1', 'Lin', 't2')")
          const renamed = await tx.execute("UPDATE teams SET name = 'Storage 2' WHERE id = 't1'")
          return { added: added.rowCount, renamed: renamed.rowCount }
        })
        const after = (await openStore().readManifest()) ?? fail()
        // Then: one transaction adds exactly its three journal segments.
        expect(after.sequence).toBe(before.sequence + 3)
        expect(after.logSegments.length).toBe(before.logSegments.length + 3)
        const rollback = await db
          .transaction(async (tx) => {
            await tx.execute("INSERT INTO teams VALUES ('t9', 'Never')")
            throw new Error("abort transaction")
          })
          .then(
            () => "committed",
            (error: Error) => error.message,
          )
        expect(rollback).toBe("abort transaction")
        await expect(db.query("SELECT id FROM teams WHERE id = 't9'")).resolves.toEqual([])
        // Then: a failed transaction leaves the committed manifest unchanged.
        expect(await openStore().readManifest()).toEqual(after)
        const state = await committedState(await GitDb.open({ store: openStore() }))
        expect(state.teams).toEqual([
          { id: "t1", name: "Storage 2" },
          { id: "t2", name: "Runtime" },
        ])
        expect(state.join).toEqual([{ person: "p1", team: "Runtime" }])
        return { committed, rollback, sequence: after.sequence }
      },
      state: committedState,
    })
  })

  describe("visible snapshot cadence and paged layout", () => {
    it.each([
      { expectedSnapshot: 7, name: "every mutation", policy: EVERY_MUTATION },
      // Commits land at sequences 1, 2, 4, 5, 6 and 7; every second sequence snapshots.
      { expectedSnapshot: 6, name: "interval 2", policy: { mode: "interval", mutations: 2 } },
      { expectedSnapshot: null, name: "interval 1000", policy: NO_SNAPSHOTS },
    ] satisfies readonly {
      readonly expectedSnapshot: number | null
      readonly name: string
      readonly policy: SnapshotPolicy
    }[])("keeps the $name cadence across modes", async ({ expectedSnapshot, policy }) => {
      await runAcrossModes({
        name: "snapshot cadence",
        run: async (openStore) => {
          const db = await GitDb.open({ snapshotPolicy: policy, store: openStore() })
          await seedWorkload(db)
          const reopened = await GitDb.open({ snapshotPolicy: policy, store: openStore() })
          const state = await committedState(reopened)
          expect(state.join).toEqual([
            { person: "p1", team: "Storage" },
            { person: "p2", team: "Runtime" },
            { person: "p3", team: "Storage" },
          ])
          const snapshot = (await openStore().readVisibleSnapshot?.()) ?? null
          expect(snapshot?.sequence ?? null).toBe(expectedSnapshot)
          return { snapshotSequence: snapshot?.sequence ?? null }
        },
        state: committedState,
        storeOptions: { visibleSnapshotPageSizeBytes: 64 },
        verifyPublished: async (remote) => {
          const checkpoint = await remote.fileAt("gitdb/v1/snapshot.json")
          expect(checkpoint === null ? null : JSON.parse(checkpoint).sequence).toBe(
            expectedSnapshot,
          )
          if (expectedSnapshot !== null) {
            const pages = JSON.parse((await remote.fileAt("gitdb/v1/people/pages.json")) ?? "{}")
            expect(pages.pages.length).toBeGreaterThan(1)
          }
        },
      })
    })
  })
})

async function seedWorkload(db: GitDb): Promise<void> {
  await db.createTable(TeamTable)
  await db.createTable(PersonTable)
  await db.table(TeamTable).insertMany([
    { id: "t1", name: "Storage" },
    { id: "t2", name: "Runtime" },
  ])
  await db.table(PersonTable).insert({ id: "p1", name: "Lin", team_id: "t1" })
  await db.table(PersonTable).insert({ id: "p2", name: "Mara", team_id: "t2" })
  await db.table(PersonTable).insert({ id: "p3", name: "Oskar", team_id: "t1" })
}

async function committedState(db: GitDb) {
  return {
    join: await db.query(JOIN_SQL),
    people: [...(await db.table(PersonTable).select())].sort(byId),
    teams: [...(await db.table(TeamTable).select())].sort(byId),
  }
}

function byId(a: { readonly id: string }, b: { readonly id: string }): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

function fail(): never {
  throw new Error("expected value to be present")
}
