// Scaling profiles and the deterministic synthetic fixture plan.
// The same profile ids are intended for reuse by the native-store comparison (#7).

export const PROFILES = {
  "p1-small": {
    commits: 10,
    description:
      "100 rows, 10 commits: smallest realistic database; isolates fixed per-request cost.",
    rows: 100,
  },
  "p2-rows": {
    commits: 100,
    description:
      "10,000 rows, 100 commits: row-count scaling; snapshot stays below the 1 MB contents-API inline limit.",
    rows: 10_000,
  },
  "p3-history": {
    commits: 1_000,
    description:
      "100 rows, 1,000 commits: history scaling at constant row count; large manifest and replay log.",
    rows: 100,
  },
  "p4-large-probe": {
    commits: 10,
    description:
      "100,000 rows, 10 commits: probes the REST store's large-snapshot limit (pages exceed 1 MB).",
    probe: true,
    rows: 100_000,
  },
}

export const DEFAULT_PROFILE_IDS = ["p1-small", "p2-rows", "p3-history"]

export const MUTATIONS_PER_TRANSACTION = [1, 10, 100]

export const TABLE_NAME = "items"
export const TEAM_COUNT = 10

export const CREATE_TABLE_SQL = `CREATE TABLE ${TABLE_NAME} (id STRING, name STRING, team_id STRING, revision INT)`

export function profileById(id) {
  const profile = PROFILES[id]
  if (profile === undefined) {
    throw new Error(`unknown baseline profile ${id}; known: ${Object.keys(PROFILES).join(", ")}`)
  }
  return { id, ...profile }
}

export function rowId(index) {
  return `p${index}`
}

function rowLiteral(index) {
  return `('${rowId(index)}', 'Item ${index}', 't${index % TEAM_COUNT}', 0)`
}

// Returns one SQL statement per Git commit. Commit 1 creates the table; rows are
// spread across as many following commits as possible with multi-row INSERTs, and
// any remaining commits are single-row UPDATEs so history length is independent of
// row count. Every statement is one GitDB mutation (one log segment).
export function commitPlan({ rows, commits }) {
  if (commits < 2) {
    throw new Error("a fixture needs at least 2 commits (schema + data)")
  }
  const statements = [CREATE_TABLE_SQL]
  const dataCommits = commits - 1
  const insertCommits = Math.min(dataCommits, rows)
  const chunk = Math.ceil(rows / insertCommits)
  let next = 0
  for (let commit = 0; commit < insertCommits; commit += 1) {
    const end = Math.min(rows, next + chunk)
    const values = []
    for (let index = next; index < end; index += 1) {
      values.push(rowLiteral(index))
    }
    if (values.length > 0) {
      statements.push(`INSERT INTO ${TABLE_NAME} VALUES ${values.join(", ")}`)
    }
    next = end
  }
  let revision = 1
  while (statements.length < commits) {
    const target = rowId((revision - 1) % rows)
    statements.push(`UPDATE ${TABLE_NAME} SET revision = ${revision} WHERE id = '${target}'`)
    revision += 1
  }
  return statements
}

// Deterministic row targets for write sample `sample` with `mutations` statements.
export function writeTargets({ rows, mutations, sample, offset = 0 }) {
  const targets = []
  for (let index = 0; index < mutations; index += 1) {
    targets.push(rowId((offset + sample * mutations + index) % rows))
  }
  return targets
}
