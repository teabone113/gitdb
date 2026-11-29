import alasql from "alasql"
import { describe, expect, it } from "vitest"
import { normalizeGitDbSql } from "../src/sql/normalize.js"
import {
  classifyStatement,
  databaseQualifier,
  schemaWriteRefusal,
} from "../src/sql/statement-kind.js"

/** The SQL classification revision-aware databases apply before executing anything (#8). */
describe("classifyStatement", () => {
  const kind = (sql: string) => classifyStatement(normalizeGitDbSql(sql)).kind

  it.each([
    "SELECT * FROM teams",
    "select id from teams where id = 't1'",
    "-- leading comment\nSELECT * FROM teams",
    "/* block */ SELECT COUNT(*) AS n FROM people",
    "SELECT * FROM teams; ",
    "WITH active AS (SELECT * FROM people WHERE team_id = 't1') SELECT id FROM active",
    "WITH a AS (SELECT id FROM teams), b AS (SELECT team_id FROM people) SELECT * FROM a JOIN b ON a.id = b.team_id",
    "SELECT t.name, COUNT(p.id) AS n FROM teams t LEFT JOIN people p ON p.team_id = t.id GROUP BY t.name ORDER BY n DESC LIMIT 5",
    "SELECT * FROM teams WHERE id IN (SELECT team_id FROM people) UNION ALL SELECT * FROM teams",
    "SELECT * FROM teams WHERE name = '; DROP TABLE teams' -- INSERT",
    "SELECT * FROM teams t JOIN (SELECT team_id FROM people) s ON s.team_id = t.id",
    "SELECT CASE WHEN id = 't1' THEN 'a' ELSE 'b' END AS k FROM teams WHERE EXISTS (SELECT 1 FROM people)",
  ])("read: %s", (sql) => {
    expect(kind(sql)).toBe("read")
  })

  it.each([
    "INSERT INTO teams VALUES ('t9', 'x')",
    "-- comment\nINSERT INTO teams VALUES ('t9', 'x')",
    "/* comment */ DELETE FROM teams",
    "  /* a */ -- b\n UPDATE teams SET name = 'x'",
    "SELECT id FROM teams; INSERT INTO teams VALUES ('uncommitted', 'x')",
    "SELECT * INTO other FROM teams",
    "CREATE TABLE other (id TEXT)",
    "ALTER TABLE teams ADD COLUMN extra TEXT",
    "TRUNCATE TABLE teams",
    "CREATE INDEX idx ON teams (name)",
  ])("write: %s", (sql) => {
    expect(kind(sql)).toBe("write")
  })

  it.each([
    "SELECT 1; SELECT 2",
    "SHOW TABLES",
    "SET @x = 1",
    "DECLARE @x INT",
    "SELECT ``1 + 1`` AS x",
    "SELECT * FROM CSV('/etc/passwd')",
    "SELECT * FROM teams t JOIN JSON('/tmp/x.json') j ON 1 = 1",
    "SELECT * FROM ?",
    "SELECT FROM WHERE",
    // Writes whose journal entry would not reproduce them (#10).
    "SELECT id FROM teams; DROP TABLE teams",
    "SELECT 1 AS x; CREATE TABLE other (id TEXT)",
    "INSERT INTO teams SELECT * FROM CSV('/etc/hosts')",
    "SELECT * INTO CSV('/tmp/out.csv') FROM teams",
    "INSERT INTO teams VALUES (?, ?)",
    "INSERT INTO teams VALUES (@id, 'x')",
    "UPDATE teams SET name = ``'x'``",
    "INSERT INTO teams VALUES (NEWID(), 'x')",
    "UPDATE teams SET name = NOW()",
    "INSERT INTO teams VALUES ('t1', 'x'); SHOW TABLES",
    "CREATE TRIGGER audit BEFORE INSERT ON teams audit_fn",
  ])("unsupported: %s", (sql) => {
    expect(kind(sql)).toBe("unsupported")
  })

  it("marks schema changes, which always stand alone", () => {
    const of = (sql: string) => classifyStatement(normalizeGitDbSql(sql))
    expect(of("-- c\nCREATE TABLE other (id TEXT)")).toEqual({ kind: "write", schema: true })
    expect(of("DROP TABLE IF EXISTS other")).toEqual({ kind: "write", schema: true })
    expect(of("INSERT INTO teams VALUES ('a', 'b'), ('c', 'd')")).toEqual({
      kind: "write",
      schema: false,
    })
    expect(of("SELECT id FROM teams; DELETE FROM teams WHERE id = 'a'")).toEqual({
      kind: "write",
      schema: false,
    })
  })
})

/** The fail-closed reproducibility policy for writes (#10 review). */
describe("the write function policy", () => {
  const fn = alasql.fn as Record<string, unknown>
  const of = (sql: string) => classifyStatement(normalizeGitDbSql(sql))

  it("allows deterministic built-ins in writes, anywhere", () => {
    for (const sql of [
      "INSERT INTO teams VALUES (UPPER('a'), CONCAT('x', LOWER('Y')))",
      "UPDATE teams SET name = COALESCE(name, 'x') WHERE LENGTH(id) > 1",
      "INSERT INTO teams SELECT id, TRIM(name) FROM teams WHERE ABS(1) = 1",
      "CREATE TABLE other (id STRING DEFAULT UPPER('x'), n INT CHECK (ROUND(n) > 0))",
      "UPDATE teams SET name = CAST(LENGTH(id) AS STRING)",
      "INSERT INTO counts SELECT team_id, COUNT(*) FROM people GROUP BY team_id",
    ]) {
      expect(of(sql).kind, sql).toBe("write")
    }
  })

  it.each([
    "INSERT INTO teams VALUES ('t1', Date())",
    "INSERT INTO teams SELECT id, GITDB_USER_AGGR(name) FROM teams GROUP BY id",
    "UPDATE teams SET name = YEAR('2024-01-01')",
    "UPDATE teams SET name = CURRENT_TIMESTAMP",
    "UPDATE teams SET name = CAST('2024-01-01' AS DATE)",
    "UPDATE teams SET name = name->toUpperCase()",
    "CREATE TABLE other (id STRING DEFAULT NOW())",
    "UPDATE teams SET name = 'x' WHERE RANDOM() > 0.5",
    "INSERT INTO teams VALUES ('t1', constructor())",
  ])("refuses an unreproducible function or effect in a write: %s", (sql) => {
    expect(of(sql).kind).toBe("unsupported")
  })

  it("refuses application functions in writes but not in reads, checked at every call", () => {
    const write = "INSERT INTO teams VALUES (GITDB_POLICY_FN(), 'x')"
    const read = "SELECT GITDB_POLICY_FN() AS n FROM teams"
    expect(of(write).kind).toBe("unsupported")
    fn["GITDB_POLICY_FN"] = () => "1"
    try {
      expect(of(write)).toMatchObject({
        kind: "unsupported",
        reason: expect.stringMatching(/registered with AlaSQL/),
      })
      expect(of(read).kind).toBe("read")
      // An override of a built-in by the name AlaSQL resolves first is an application function.
      expect(of("INSERT INTO teams VALUES (upper('a'), 'x')").kind).toBe("write")
      fn["upper"] = (value: unknown) => value
      expect(of("INSERT INTO teams VALUES (upper('a'), 'x')").kind).toBe("unsupported")
    } finally {
      delete fn["GITDB_POLICY_FN"]
      delete fn["upper"]
    }
    expect(of("INSERT INTO teams VALUES (upper('a'), 'x')").kind).toBe("write")
  })

  it("refuses writes to a schema built with an unreproducible effect", () => {
    expect(
      schemaWriteRefusal(["CREATE TABLE teams (id STRING PRIMARY KEY, name STRING)"]),
    ).toBeNull()
    expect(schemaWriteRefusal(["CREATE TABLE t (id STRING DEFAULT NOW())"])).toMatch(/NOW\(\)/)
    expect(
      schemaWriteRefusal([
        "CREATE TABLE teams (id STRING)",
        "CREATE TRIGGER audit BEFORE INSERT ON teams audit_fn",
      ]),
    ).toMatch(/CreateTrigger/)
  })
})

/** Explicit database qualifiers reach outside the pinned state (PR #40 review). */
describe("database qualifiers", () => {
  const of = (sql: string) => classifyStatement(normalizeGitDbSql(sql))

  it.each([
    "SELECT * FROM otherdb.source",
    "INSERT INTO dest SELECT * FROM otherdb.source",
    "UPDATE otherdb.dest SET x = 1",
    "CREATE VIEW v AS SELECT * FROM otherdb.source",
    "SELECT * INTO otherdb.t FROM s",
    "MERGE INTO otherdb.t USING s ON t.a = s.a WHEN MATCHED THEN DELETE",
    "CREATE TABLE t (a INT, CONSTRAINT fk FOREIGN KEY (a) REFERENCES otherdb.p(a))",
    "CREATE TRIGGER tr BEFORE INSERT ON otherdb.t CALL f()",
    "SELECT * FROM alasql.teams",
  ])("refuses %s, naming the database", (sql) => {
    expect(of(sql)).toMatchObject({
      kind: "unsupported",
      reason: expect.stringMatching(/names the database \w+ explicitly \(in a Table\)/),
    })
  })

  it("finds qualifiers outside table nodes, in any statement", () => {
    expect(databaseQualifier("DROP DATABASE otherdb")).toMatch(/otherdb.*DropDatabase/)
    expect(databaseQualifier("USE otherdb")).toMatch(/otherdb.*UseDatabase/)
    expect(databaseQualifier("ATTACH localStorage DATABASE otherdb")).toMatch(/AttachDatabase/)
    expect(databaseQualifier("SHOW TABLES FROM otherdb")).toMatch(/ShowTables/)
    expect(databaseQualifier("SELECT 1; INSERT INTO t SELECT * FROM otherdb.s")).toMatch(/Table/)
  })

  it("ignores aliases, table-qualified columns, quoting, literals and unparseable SQL", () => {
    for (const sql of [
      "SELECT t.id, teams.name FROM teams t JOIN teams ON teams.id = t.id",
      "SELECT [id] FROM [teams] WHERE name = 'otherdb.source' -- otherdb.source",
      "WITH s AS (SELECT * FROM teams) SELECT s.id FROM s",
      "CREATE TABLE fk (id STRING REFERENCES teams(id))",
      "SELECT FROM WHERE",
    ]) {
      expect(databaseQualifier(normalizeGitDbSql(sql)), sql).toBeNull()
    }
    expect(of("CREATE VIEW v AS SELECT t.id FROM teams AS t")).toEqual({
      kind: "write",
      schema: true,
    })
  })
})
