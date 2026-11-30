import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import alasql from "alasql"
import { afterEach, describe, expect, it } from "vitest"
import { canonicalJson } from "../scripts/structured-journal/logical-state.mjs"
import { disposeDatabase } from "../src/sql/database.js"
import { logicalStateDigest, StructuredFormatError } from "../src/sql/structured/format.js"
import { logicalTables } from "../src/sql/structured/journal.js"
import {
  replayStructured,
  replayStructuredTail,
  type StructuredReplay,
  type StructuredSource,
} from "../src/sql/structured/replay.js"
import {
  replayStoredDatabase,
  SPEC_DIR,
  type StoredDatabase,
  StructuredJournalError,
} from "./structured-journal-reference.js"

/**
 * Runtime structured replay (#36) against the normative contract (#34):
 * every normative example replays through the engine materializer to its
 * documented logical-state digest (the same one the independent reference
 * reader reproduces), every invalid case is refused with its SPEC.md §12
 * category, and row operations and checkpoint rows are applied without
 * parsing or executing any SQL (only the trusted, generated schema DDL runs).
 */

type Document = object | string
type ExampleDatabase = {
  readonly manifest: Document
  readonly segments: Readonly<Record<string, Document>>
  readonly checkpoint?: Document
  readonly pages?: Readonly<Record<string, Document>>
}
type Example = {
  readonly file: string
  readonly database: ExampleDatabase
  readonly expected: { readonly sequence: number; readonly stateDigest: string }
}
type InvalidCase = {
  readonly name: string
  readonly expectedError: string
  readonly database: ExampleDatabase
}

const EXAMPLES_DIR = join(SPEC_DIR, "examples")
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"))
const EXAMPLES = readdirSync(EXAMPLES_DIR)
  .filter((file) => /^\d\d-.*\.json$/.test(file))
  .sort()
  .map((file) => ({ file, ...(readJson(join(EXAMPLES_DIR, file)) as Omit<Example, "file">) }))
const INVALID = (readJson(join(EXAMPLES_DIR, "invalid-cases.json")) as { cases: InvalidCase[] })
  .cases

const bytes = (document: Document): string =>
  typeof document === "string" ? document : canonicalJson(document)

function stored(database: ExampleDatabase): StoredDatabase {
  const mapBytes = (record: Readonly<Record<string, Document>>) =>
    Object.fromEntries(Object.entries(record).map(([name, document]) => [name, bytes(document)]))
  return {
    manifest: bytes(database.manifest),
    segments: mapBytes(database.segments),
    ...(database.checkpoint === undefined ? {} : { checkpoint: bytes(database.checkpoint) }),
    ...(database.pages === undefined ? {} : { pages: mapBytes(database.pages) }),
  }
}

/** An in-memory structured source over stored bytes. */
function memorySource(database: StoredDatabase): StructuredSource & { reads: string[] } {
  const files = new Map<string, string>()
  for (const [segment, text] of Object.entries(database.segments)) {
    files.set(`log/${segment}.structured.json`, text)
  }
  if (database.checkpoint !== undefined)
    files.set("log/checkpoint.structured.json", database.checkpoint)
  for (const [hex, text] of Object.entries(database.pages ?? {})) {
    files.set(`log/checkpoint/${hex}.json`, text)
  }
  const reads: string[] = []
  return {
    manifest: database.manifest,
    readFiles: async (paths) => {
      reads.push(...paths)
      return paths.map((path) => files.get(path) ?? null)
    },
    reads,
  }
}

/** A stored database of one envelope per operation list, sequences 1…n. */
function journal(transactions: readonly (readonly object[])[]): StoredDatabase {
  const segments: Record<string, string> = {}
  transactions.forEach((operations, index) => {
    const sequence = index + 1
    segments[sequence.toString().padStart(20, "0")] = canonicalJson({
      committedAt: "2026-11-30T00:00:00.000Z",
      firstSequence: sequence,
      format: "gitdb.structured-journal",
      formatVersion: 1,
      id: sequence.toString(16).padStart(32, "0"),
      kind: "transaction",
      lastSequence: sequence,
      operations,
    })
  })
  return {
    manifest: canonicalJson({
      createdAt: "2026-11-30T00:00:00.000Z",
      journal: {
        checkpoint: null,
        format: "gitdb.structured-journal",
        formatVersion: 1,
        origin: { kind: "created" },
      },
      logSegments: Object.keys(segments),
      metadata: { storageEngine: "gitdb" },
      sequence: transactions.length,
      updatedAt: "2026-11-30T00:00:00.000Z",
      version: 3,
    }),
    segments,
  }
}

const opened: StructuredReplay[] = []
afterEach(() => {
  for (const replay of opened.splice(0)) disposeDatabase(replay.db)
})

async function replay(source: StructuredSource): Promise<StructuredReplay> {
  const result = await replayStructured(source, new WeakMap())
  opened.push(result)
  return result
}

async function digestOf(result: StructuredReplay): Promise<string> {
  return await logicalStateDigest(logicalTables(result.db, result.state.catalog))
}

async function category(work: () => Promise<unknown>): Promise<string> {
  try {
    await work()
  } catch (error: unknown) {
    if (error instanceof StructuredFormatError) return error.category
    throw error
  }
  return "accepted"
}

/** Records every SQL text AlaSQL parses or executes while `work` runs. */
async function recordingSql<T>(work: () => Promise<T>): Promise<{ value: T; sql: string[] }> {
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
  try {
    return { sql, value: await work() }
  } finally {
    engine["parse"] = parse
    prototype["exec"] = exec
  }
}

const SCHEMA_SQL = /^(CREATE|ALTER|DROP) /

describe("structured replay of the normative contract (#36)", () => {
  it.each(
    EXAMPLES.filter((example) => example.file !== "05-schema-evolution.json"),
  )("$file: replays through the engine to its documented digest", async (example) => {
    const database = stored(example.database)
    const result = await replay(memorySource(database))
    expect(result.state.manifest.sequence).toBe(example.expected.sequence)
    expect(await digestOf(result)).toBe(example.expected.stateDigest)
    // The independent reference reader agrees.
    expect(replayStoredDatabase(database).digest).toBe(example.expected.stateDigest)
  })

  it("05-schema-evolution: refuses the format operations it does not implement", async () => {
    // renameColumn, renameTable and dropIndex are defined by format version 1
    // but refused by the GitDB writer until shared-suite cases exist (SPEC.md
    // §14); the runtime reader does not implement them and fails closed.
    const example = EXAMPLES.find((item) => item.file === "05-schema-evolution.json") as Example
    expect(await category(async () => await replay(memorySource(stored(example.database))))).toBe(
      "unknownOperation",
    )
  })

  it.each(INVALID)("invalid case $name: refused as $expectedError", async (testCase) => {
    const database = stored(testCase.database)
    // drop-table-row-count is built on example 05, whose earlier renameColumn
    // this reader refuses first (see above); the row count itself is covered
    // by "refuses a dropTable whose rowCount differs" below.
    const expected =
      testCase.name === "drop-table-row-count" ? "unknownOperation" : testCase.expectedError
    expect(await category(async () => await replay(memorySource(database)))).toBe(expected)
    // The reference reader reports the same category.
    let reference = "accepted"
    try {
      replayStoredDatabase(database)
    } catch (error: unknown) {
      if (!(error instanceof StructuredJournalError)) throw error
      reference = error.code
    }
    expect(reference).toBe(testCase.expectedError)
  })

  it("refuses a dropTable whose rowCount differs", async () => {
    const table = {
      op: "createTable",
      schema: {
        checks: [],
        columns: [{ name: "x", notNull: false, type: "INT" }],
        foreignKeys: [],
        identity: null,
        primaryKey: [],
        uniques: [],
      },
      table: "scratch",
    }
    const database = journal([
      [table, { op: "insert", rid: 1, row: { x: 1 }, table: "scratch" }],
      [{ op: "dropTable", rowCount: 2, table: "scratch" }],
    ])
    expect(await category(async () => await replay(memorySource(database)))).toBe("integrity")
    const valid = journal([
      [table, { op: "insert", rid: 1, row: { x: 1 }, table: "scratch" }],
      [{ op: "dropTable", rowCount: 1, table: "scratch" }],
    ])
    expect((await replay(memorySource(valid))).state.catalog.size).toBe(0)
  })

  it("applies row operations and checkpoint rows without parsing or executing SQL", async () => {
    const example = EXAMPLES.find((item) => item.file === "10-checkpoint-and-tail.json") as Example
    const source = memorySource(stored(example.database))
    const { sql, value } = await recordingSql(async () => await replay(source))
    // Only the generated DDL of the checkpoint's schema ran (each statement is
    // parsed by the trusted-schema classifier and the capture planner, then
    // executed); the tail's inserts, updates and deletes ran no SQL at all.
    expect(sql.length).toBeGreaterThan(0)
    expect(sql.every((text) => SCHEMA_SQL.test(text))).toBe(true)
    expect(value.envelopes).toBe(2)
    expect(value.stats.operations).toBeGreaterThan(0)
    expect(await digestOf(value)).toBe(example.expected.stateDigest)
  })

  it("replays an incremental tail on a staged copy without row SQL", async () => {
    const example = EXAMPLES.find(
      (item) => item.file === "04-multi-statement-transaction.json",
    ) as Example
    const database = stored(example.database)
    const segments = Object.keys(database.segments).sort()
    const manifest = JSON.parse(database.manifest) as Record<string, unknown>
    // The installed state: the database through its first envelope.
    const first = segments[0] as string
    const base = await replay(
      memorySource({
        ...database,
        manifest: canonicalJson({ ...manifest, logSegments: [first], sequence: Number(first) }),
      }),
    )
    const full = memorySource(database)
    const { sql, value } = await recordingSql(
      async () =>
        await replayStructuredTail(full, { db: base.db, state: base.state }, new WeakMap()),
    )
    opened.push(value)
    // Staging the installed state replays its recorded schema DDL; nothing else ran.
    expect(sql.every((text) => SCHEMA_SQL.test(text))).toBe(true)
    expect(value.envelopes).toBe(segments.length - 1)
    expect(full.reads).toEqual(segments.slice(1).map((segment) => `log/${segment}.structured.json`))
    expect(await digestOf(value)).toBe(example.expected.stateDigest)
    // The installed state is untouched.
    expect(await digestOf(base)).not.toBe(example.expected.stateDigest)
  })
})
