// Matched fixtures for structured-journal comparisons (#34): the shared #3
// commit plan (scripts/baseline/profiles.mjs), its logical state, and the SQL
// journal GitDB writes for it. Later phases (#35-#38) build their structured
// journals from the same plan and compare against these digests.
import {
  CREATE_TABLE_SQL,
  commitPlan,
  rowId,
  TABLE_NAME,
  TEAM_COUNT,
} from "../baseline/profiles.mjs"
import { encodeValue } from "./logical-state.mjs"

// Never persist a visible snapshot, so every open replays the journal and
// every write records only its journal (the #23 replay benchmark policy).
export const SNAPSHOT_POLICY = { mode: "interval", mutations: 1_000_000_000 }

// The fixture schema (CREATE_TABLE_SQL) as logical-state columns: no key.
export const FIXTURE_COLUMNS = [
  { name: "id", notNull: false, type: "STRING" },
  { name: "name", notNull: false, type: "STRING" },
  { name: "team_id", notNull: false, type: "STRING" },
  { name: "revision", notNull: false, type: "INT" },
]

if (!CREATE_TABLE_SQL.includes("(id STRING, name STRING, team_id STRING, revision INT)")) {
  throw new Error("the shared fixture schema changed; update FIXTURE_COLUMNS")
}

/** Logical state of the fixture table from rows as GitDB returns them (`SELECT *`). */
export function fixtureState(rows) {
  return {
    tables: [
      {
        columns: FIXTURE_COLUMNS,
        name: TABLE_NAME,
        rows: rows.map((row) => FIXTURE_COLUMNS.map((column) => encodeValue(row[column.name]))),
      },
    ],
  }
}

/**
 * The plan's logical state computed from the plan itself, without any SQL
 * engine: rows p0..pN-1 from the multi-row INSERTs, then each UPDATE's revision.
 */
export function plannedState({ rows, commits }) {
  const revisions = new Map()
  for (let index = 0; index < rows; index += 1) revisions.set(rowId(index), 0)
  for (const sql of commitPlan({ commits, rows })) {
    const update = /^UPDATE \w+ SET revision = (\d+) WHERE id = '(p\d+)'$/.exec(sql)
    if (update !== null) revisions.set(update[2], Number(update[1]))
  }
  return fixtureState(
    [...revisions].map(([id, revision], index) => ({
      id,
      name: `Item ${index}`,
      revision,
      team_id: `t${index % TEAM_COUNT}`,
    })),
  )
}

/**
 * Writes the plan's SQL journal through a GitDB store exactly as the engine
 * persists N single-statement calls: an initial version 1 manifest at sequence
 * 0, then one batch (one segment) per statement with the engine's manifest
 * metadata. Timestamps are fixed so journal bytes are reproducible.
 */
export async function seedSqlJournal({ store, rows, commits }) {
  const epoch = Date.UTC(2026, 10, 30)
  const timestamp = (sequence) => new Date(epoch + sequence * 1000).toISOString()
  let manifest = {
    createdAt: timestamp(0),
    logSegments: [],
    sequence: 0,
    updatedAt: timestamp(0),
    version: 1,
  }
  await store.writeManifest(manifest)
  for (const sql of commitPlan({ commits, rows })) {
    const sequence = manifest.sequence + 1
    const at = timestamp(sequence)
    const next = {
      ...manifest,
      logSegments: [...manifest.logSegments, sequence.toString().padStart(20, "0")],
      metadata: { migratedFrom: 1, storageEngine: "gitdb" },
      sequence,
      updatedAt: at,
      version: 2,
    }
    await store.commitBatch({
      compareAndSwap: { expectedSequence: manifest.sequence },
      manifest: next,
      mutations: [{ at, sequence, sql }],
    })
    manifest = next
  }
  return manifest
}
