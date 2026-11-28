import { deepStrictEqual } from "node:assert/strict"
import { z } from "zod"

/**
 * Backend-switching round trip: REST writes, native Git reopens and writes, then
 * REST reopens and writes again, all on one database ref with one schema.
 *
 * Only the store passed to `GitDb.open` changes between phases. The phases run
 * strictly one after another: GitDB supports ONE ACTIVE WRITER PER DATABASE REF.
 * Each phase opens a fresh store after the previous writer has finished; never
 * keep a REST and a native writer open on the same ref at the same time.
 *
 * `gitdb` is the package module (`{ GitDb, defineTable }`) and `openStore(backend)`
 * returns a new store for `"rest"` or `"native"`, so the same scenario runs live
 * (index.mjs) and against temporary local remotes (tests).
 */
export async function runBackendSwitch({ gitdb, openStore, snapshotPolicy }) {
  const { GitDb, defineTable } = gitdb
  const Team = defineTable({
    columns: { id: "STRING", name: "STRING" },
    name: "teams",
    primaryKey: "id",
    row: z.object({ id: z.string(), name: z.string() }),
  })
  const Person = defineTable({
    columns: { id: "STRING", name: "STRING", team_id: "STRING" },
    name: "people",
    primaryKey: "id",
    row: z.object({ id: z.string(), name: z.string(), team_id: z.string() }),
  })
  const tables = [Team, Person]
  const policy = snapshotPolicy === undefined ? {} : { snapshotPolicy }
  const open = async (backend, options = {}) =>
    await GitDb.open({ ...policy, ...options, store: openStore(backend) })
  const phases = []

  // Phase 1 (REST): initialize the schema and write the starting rows.
  {
    const db = await open("rest", { syncSchema: true, tables })
    const results = {
      teams: await db.table(Team).insertMany([
        { id: "t1", name: "Storage" },
        { id: "t2", name: "Runtime" },
      ]),
      people: await db.table(Person).insertMany([
        { id: "p1", name: "Lin", team_id: "t1" },
        { id: "p2", name: "Mara", team_id: "t2" },
        { id: "p3", name: "Oskar", team_id: "t1" },
      ]),
      upsert: await db.table(Person).upsert({ id: "p2", name: "Mara", team_id: "t1" }),
    }
    deepStrictEqual(results, {
      people: { inserted: 3 },
      teams: { inserted: 2 },
      upsert: { upserted: 1 },
    })
    phases.push({ backend: "rest", results })
  }

  // Phase 2 (native Git): reopen the REST-written database, then write.
  {
    const db = await open("native")
    deepStrictEqual(await logicalState(db, Team, Person), EXPECTED_AFTER_REST)
    const results = {
      delete: await db.table(Person).deleteWhere({ id: "p1" }),
      insert: await db.table(Person).insert({ id: "p4", name: "Quill", team_id: "t2" }),
      transaction: await db.transaction(async (tx) => {
        const renamed = await tx.execute("UPDATE teams SET name = 'Platform' WHERE id = 't2'")
        const added = await tx.execute("INSERT INTO teams VALUES ('t3', 'Docs')")
        const counted = await tx.execute("SELECT COUNT(*) AS n FROM people WHERE team_id = 't2'")
        return { added: added.rowCount, counted: counted.rows, renamed: renamed.rowCount }
      }),
      upsert: await db.table(Person).upsertMany([
        { id: "p3", name: "Oskar", team_id: "t2" },
        { id: "p5", name: "Rue", team_id: "t1" },
      ]),
    }
    const rollback = await db
      .transaction(async (tx) => {
        await tx.execute("INSERT INTO teams VALUES ('t9', 'Never')")
        throw new Error("rolled back on purpose")
      })
      .then(
        () => "committed",
        (error) => error.message,
      )
    results.rollback = {
      error: rollback,
      visible: await db.query("SELECT id FROM teams WHERE id = 't9'"),
    }
    deepStrictEqual(results, {
      delete: 1,
      insert: { inserted: 1 },
      rollback: { error: "rolled back on purpose", visible: [] },
      transaction: { added: 1, counted: [{ n: 1 }], renamed: 1 },
      upsert: { upserted: 2 },
    })
    phases.push({ backend: "native", results })
  }

  // Phase 3 (REST): reopen the native-written database, verify everything, then write.
  {
    const db = await open("rest")
    deepStrictEqual(await logicalState(db, Team, Person), EXPECTED_AFTER_NATIVE)
    const results = {
      delete: await db.table(Person).deleteWhere({ id: "p5" }),
      insert: await db.table(Person).insert({ id: "p6", name: "Sol", team_id: "t3" }),
    }
    deepStrictEqual(results, { delete: 1, insert: { inserted: 1 } })
    phases.push({ backend: "rest", results })
  }

  // Final check: both backends reopen the same complete logical state.
  const finalState = {
    native: await logicalState(await open("native"), Team, Person),
    rest: await logicalState(await open("rest"), Team, Person),
  }
  deepStrictEqual(finalState.rest, EXPECTED_FINAL)
  deepStrictEqual(finalState.native, EXPECTED_FINAL)
  return { finalState: finalState.rest, phases }
}

/** Rows, joins and filtered queries that together describe the committed database. */
export async function logicalState(db, Team, Person) {
  const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  return {
    countsByTeam: await db.query(
      "SELECT team_id, COUNT(*) AS n FROM people GROUP BY team_id ORDER BY team_id",
    ),
    filtered: {
      first: await db.table(Person).first({ id: "p3" }),
      sqlWhere: await db.query("SELECT id FROM people WHERE team_id <> 't1' ORDER BY id"),
      table: [...(await db.table(Person).select({ team_id: "t2" }))].sort(byId),
    },
    join: await db.query(
      "SELECT p.id AS person, t.name AS team FROM people p JOIN teams t ON p.team_id = t.id ORDER BY p.id",
    ),
    joinFiltered: await db.query(
      "SELECT p.id AS person FROM people p JOIN teams t ON p.team_id = t.id WHERE t.name = 'Platform' ORDER BY p.id",
    ),
    people: [...(await db.table(Person).select())].sort(byId),
    teams: [...(await db.table(Team).select())].sort(byId),
  }
}

export const EXPECTED_AFTER_REST = {
  countsByTeam: [{ n: 3, team_id: "t1" }],
  filtered: { first: { id: "p3", name: "Oskar", team_id: "t1" }, sqlWhere: [], table: [] },
  join: [
    { person: "p1", team: "Storage" },
    { person: "p2", team: "Storage" },
    { person: "p3", team: "Storage" },
  ],
  joinFiltered: [],
  people: [
    { id: "p1", name: "Lin", team_id: "t1" },
    { id: "p2", name: "Mara", team_id: "t1" },
    { id: "p3", name: "Oskar", team_id: "t1" },
  ],
  teams: [
    { id: "t1", name: "Storage" },
    { id: "t2", name: "Runtime" },
  ],
}

export const EXPECTED_AFTER_NATIVE = {
  countsByTeam: [
    { n: 2, team_id: "t1" },
    { n: 2, team_id: "t2" },
  ],
  filtered: {
    first: { id: "p3", name: "Oskar", team_id: "t2" },
    sqlWhere: [{ id: "p3" }, { id: "p4" }],
    table: [
      { id: "p3", name: "Oskar", team_id: "t2" },
      { id: "p4", name: "Quill", team_id: "t2" },
    ],
  },
  join: [
    { person: "p2", team: "Storage" },
    { person: "p3", team: "Platform" },
    { person: "p4", team: "Platform" },
    { person: "p5", team: "Storage" },
  ],
  joinFiltered: [{ person: "p3" }, { person: "p4" }],
  people: [
    { id: "p2", name: "Mara", team_id: "t1" },
    { id: "p3", name: "Oskar", team_id: "t2" },
    { id: "p4", name: "Quill", team_id: "t2" },
    { id: "p5", name: "Rue", team_id: "t1" },
  ],
  teams: [
    { id: "t1", name: "Storage" },
    { id: "t2", name: "Platform" },
    { id: "t3", name: "Docs" },
  ],
}

export const EXPECTED_FINAL = {
  countsByTeam: [
    { n: 1, team_id: "t1" },
    { n: 2, team_id: "t2" },
    { n: 1, team_id: "t3" },
  ],
  filtered: {
    ...EXPECTED_AFTER_NATIVE.filtered,
    sqlWhere: [{ id: "p3" }, { id: "p4" }, { id: "p6" }],
  },
  join: [
    { person: "p2", team: "Storage" },
    { person: "p3", team: "Platform" },
    { person: "p4", team: "Platform" },
    { person: "p6", team: "Docs" },
  ],
  joinFiltered: [{ person: "p3" }, { person: "p4" }],
  people: [
    { id: "p2", name: "Mara", team_id: "t1" },
    { id: "p3", name: "Oskar", team_id: "t2" },
    { id: "p4", name: "Quill", team_id: "t2" },
    { id: "p6", name: "Sol", team_id: "t3" },
  ],
  teams: EXPECTED_AFTER_NATIVE.teams,
}
