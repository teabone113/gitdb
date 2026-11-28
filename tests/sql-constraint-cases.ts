/**
 * SQL constraint and schema metadata cases with their Phase 1 outcomes. Shared
 * by the backend parity suite (`sql-constraint-parity.test.ts`) and the
 * publication-mode parity suite (`publication-mode-parity.test.ts`), so every
 * backend and publication mode is held to the same statements and assertions.
 */

export type Step = {
  readonly sql: string
  /** A substring of the expected rejection, or the rows a query returns; omitted = succeeds. */
  readonly rejects?: string
  readonly rows?: readonly Record<string, unknown>[]
}

export type ConstraintCase = {
  readonly name: string
  readonly steps: readonly Step[]
  /** Run after reopening (journal replay): the constraint state must survive. */
  readonly afterReopen: readonly Step[]
}

export const CONSTRAINT_JOIN_SQL =
  "SELECT p.id AS person, t.name AS team FROM people p JOIN teams t ON p.team_id = t.id ORDER BY p.id"

export const CONSTRAINT_CASES: readonly ConstraintCase[] = [
  {
    afterReopen: [{ rows: [{ person: "p1", team: "Renamed" }], sql: CONSTRAINT_JOIN_SQL }],
    name: "a join after its joined rows change",
    steps: [
      { sql: "CREATE TABLE teams (id STRING PRIMARY KEY, name STRING)" },
      { sql: "CREATE TABLE people (id STRING PRIMARY KEY, team_id STRING)" },
      { sql: "INSERT INTO teams VALUES ('t1', 'Storage')" },
      { sql: "INSERT INTO people VALUES ('p1', 't1')" },
      { rows: [{ person: "p1", team: "Storage" }], sql: CONSTRAINT_JOIN_SQL },
      { sql: "UPDATE teams SET name = 'Renamed' WHERE id = 't1'" },
      { rows: [{ person: "p1", team: "Renamed" }], sql: CONSTRAINT_JOIN_SQL },
    ],
  },
  {
    afterReopen: [
      { rejects: "primary key", sql: "INSERT INTO items VALUES ('same')" },
      { rows: [{ id: "same" }], sql: "SELECT * FROM items" },
    ],
    name: "a duplicate raw SQL primary key",
    steps: [
      { sql: "CREATE TABLE items (id STRING PRIMARY KEY)" },
      { sql: "INSERT INTO items VALUES ('same')" },
      { rejects: "already exists in primary key index", sql: "INSERT INTO items VALUES ('same')" },
      { rows: [{ id: "same" }], sql: "SELECT * FROM items" },
    ],
  },
  {
    afterReopen: [{ rejects: "already exists", sql: "UPDATE items SET id = 'a' WHERE id = 'b'" }],
    name: "an update onto an existing primary key",
    steps: [
      { sql: "CREATE TABLE items (id STRING PRIMARY KEY)" },
      { sql: "INSERT INTO items VALUES ('a')" },
      { sql: "INSERT INTO items VALUES ('b')" },
      { rejects: "Record already exists", sql: "UPDATE items SET id = 'a' WHERE id = 'b'" },
      { rows: [{ id: "a" }, { id: "b" }], sql: "SELECT * FROM items ORDER BY id" },
    ],
  },
  {
    afterReopen: [{ rejects: "primary key", sql: "INSERT INTO items VALUES ('x', 'y')" }],
    name: "a duplicate composite primary key",
    steps: [
      { sql: "CREATE TABLE items (a STRING, b STRING, PRIMARY KEY (a, b))" },
      { sql: "INSERT INTO items VALUES ('x', 'y')" },
      { sql: "INSERT INTO items VALUES ('x', 'z')" },
      {
        rejects: "already exists in primary key index",
        sql: "INSERT INTO items VALUES ('x', 'y')",
      },
    ],
  },
  {
    afterReopen: [{ rejects: "unique index", sql: "INSERT INTO items VALUES ('3', 'e')" }],
    name: "a duplicate unique column",
    steps: [
      { sql: "CREATE TABLE items (id STRING, email STRING UNIQUE)" },
      { sql: "INSERT INTO items VALUES ('1', 'e')" },
      { rejects: "already exists in unique index", sql: "INSERT INTO items VALUES ('2', 'e')" },
    ],
  },
  {
    afterReopen: [{ rejects: "unique index", sql: "INSERT INTO items VALUES ('3', 1)" }],
    name: "a duplicate key in a unique index",
    steps: [
      { sql: "CREATE TABLE items (id STRING, n INT)" },
      { sql: "CREATE UNIQUE INDEX ux ON items (n)" },
      { sql: "INSERT INTO items VALUES ('1', 1)" },
      { rejects: "already exists in unique index", sql: "INSERT INTO items VALUES ('2', 1)" },
      { rows: [{ id: "1" }], sql: "SELECT id FROM items WHERE n = 1" },
    ],
  },
  {
    afterReopen: [{ rejects: "CHECK", sql: "INSERT INTO items VALUES ('2', -1)" }],
    name: "a CHECK violation",
    steps: [
      { sql: "CREATE TABLE items (id STRING, qty INT CHECK (qty > 0))" },
      { rejects: "Violation of CHECK constraint", sql: "INSERT INTO items VALUES ('1', 0)" },
      { sql: "INSERT INTO items VALUES ('1', 1)" },
    ],
  },
  {
    afterReopen: [{ rejects: "NOT NULL", sql: "INSERT INTO items VALUES (NULL)" }],
    name: "a NOT NULL violation",
    steps: [
      { sql: "CREATE TABLE items (id STRING NOT NULL)" },
      { rejects: "Wrong NULL value in NOT NULL column id", sql: "INSERT INTO items VALUES (NULL)" },
    ],
  },
  {
    afterReopen: [{ rejects: "Foreign key", sql: "INSERT INTO c VALUES ('c3', 'missing')" }],
    name: "a foreign key violation",
    steps: [
      { sql: "CREATE TABLE p (id STRING PRIMARY KEY)" },
      { sql: "CREATE TABLE c (id STRING, pid STRING REFERENCES p(id))" },
      { rejects: 'Foreign key "missing" not found', sql: "INSERT INTO c VALUES ('c1', 'missing')" },
      { sql: "INSERT INTO p VALUES ('p1')" },
      { sql: "INSERT INTO c VALUES ('c2', 'p1')" },
      { rows: [{ id: "c2", pid: "p1" }], sql: "SELECT * FROM c" },
    ],
  },
  {
    afterReopen: [
      { sql: "INSERT INTO items (id) VALUES ('2')" },
      {
        rows: [
          { id: "1", status: "new" },
          { id: "2", status: "new" },
        ],
        sql: "SELECT * FROM items ORDER BY id",
      },
    ],
    name: "column defaults",
    steps: [
      { sql: "CREATE TABLE items (id STRING, status STRING DEFAULT 'new')" },
      { sql: "INSERT INTO items (id) VALUES ('1')" },
      { rows: [{ id: "1", status: "new" }], sql: "SELECT * FROM items" },
    ],
  },
  {
    afterReopen: [
      { sql: "INSERT INTO items (name) VALUES ('c')" },
      { rows: [{ id: 1 }, { id: 2 }, { id: 3 }], sql: "SELECT id FROM items ORDER BY id" },
    ],
    name: "identity counters",
    steps: [
      { sql: "CREATE TABLE items (id INT IDENTITY(1,1), name STRING)" },
      { sql: "INSERT INTO items (name) VALUES ('a')" },
      { sql: "INSERT INTO items (name) VALUES ('b')" },
      {
        rows: [
          { id: 1, name: "a" },
          { id: 2, name: "b" },
        ],
        sql: "SELECT * FROM items ORDER BY id",
      },
    ],
  },
  {
    afterReopen: [
      { sql: "INSERT INTO items VALUES ('same')" },
      { rejects: "primary key", sql: "INSERT INTO items VALUES ('same')" },
    ],
    name: "a primary key freed by delete and reused",
    steps: [
      { sql: "CREATE TABLE items (id STRING PRIMARY KEY)" },
      { sql: "INSERT INTO items VALUES ('same')" },
      { sql: "DELETE FROM items WHERE id = 'same'" },
      { sql: "INSERT INTO items VALUES ('same')" },
      { rejects: "primary key", sql: "INSERT INTO items VALUES ('same')" },
      { sql: "DELETE FROM items" },
    ],
  },
  {
    afterReopen: [
      { rejects: "primary key", sql: "INSERT INTO items VALUES ('c', 2)" },
      { sql: "INSERT INTO items VALUES ('a', 3)" },
    ],
    name: "a table dropped and recreated with another key",
    steps: [
      { sql: "CREATE TABLE items (id STRING PRIMARY KEY, n INT)" },
      { sql: "INSERT INTO items VALUES ('a', 1)" },
      { sql: "CREATE INDEX ix ON items (n)" },
      { sql: "DROP TABLE items" },
      { sql: "CREATE TABLE items (id STRING, n INT PRIMARY KEY)" },
      { sql: "INSERT INTO items VALUES ('a', 1)" },
      { sql: "INSERT INTO items VALUES ('b', 1)", rejects: "primary key" },
      { sql: "INSERT INTO items VALUES ('b', 2)" },
      { rows: [{ id: "a" }], sql: "SELECT id FROM items WHERE n = 1" },
    ],
  },
]
