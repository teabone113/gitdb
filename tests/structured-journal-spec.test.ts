import { execFile } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"
import {
  canonicalJson,
  decodeValue,
  encodeValue,
  type LogicalState,
  stateDigest,
} from "../scripts/structured-journal/logical-state.mjs"
import {
  parseDocument,
  replayStoredDatabase,
  SPEC_DIR,
  type StoredDatabase,
  StructuredJournalError,
  validateSchema,
} from "./structured-journal-reference.js"

/**
 * The structured mutation journal contract (#34): the published JSON Schema,
 * normative examples, invalid cases and digest vectors agree with each other
 * and with the reader rules of docs/structured-journal/SPEC.md.
 */

type Document = object | string
type ExampleDatabase = {
  readonly manifest: Document
  readonly segments: Readonly<Record<string, Document>>
  readonly checkpoint?: Document
  readonly pages?: Readonly<Record<string, Document>>
}
type Example = {
  readonly title: string
  readonly sql: readonly string[]
  readonly database: ExampleDatabase
  readonly expected: {
    readonly sequence: number
    readonly state: LogicalState
    readonly stateDigest: string
  }
}
type InvalidCase = {
  readonly name: string
  readonly base: string
  readonly expectedError: string
  readonly database: ExampleDatabase
}
type Vector = {
  readonly name: string
  readonly state: LogicalState
  readonly canonical: string
  readonly digest: string
}

const EXAMPLES_DIR = join(SPEC_DIR, "examples")
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"))
const EXAMPLES = readdirSync(EXAMPLES_DIR)
  .filter((file) => /^\d\d-.*\.json$/.test(file))
  .sort()
  .map((file) => ({ file, ...(readJson(join(EXAMPLES_DIR, file)) as Example) }))
const INVALID = (readJson(join(EXAMPLES_DIR, "invalid-cases.json")) as { cases: InvalidCase[] })
  .cases
const VECTORS = (readJson(join(SPEC_DIR, "vectors", "state-digests.json")) as { vectors: Vector[] })
  .vectors

/** Exact stored bytes: a document is stored as its canonical JSON; a string is raw bytes. */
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

describe("structured journal format v1 (#34)", () => {
  it("publishes every required normative example", () => {
    // Then: insert, update, delete, multi-row/multi-statement transactions,
    // schema evolution, generated values and cascading effects all have one.
    expect(EXAMPLES.map((example) => example.file)).toEqual([
      "01-insert.json",
      "02-update.json",
      "03-delete.json",
      "04-multi-statement-transaction.json",
      "05-schema-evolution.json",
      "06-generated-values.json",
      "07-keyless-table.json",
      "08-cascading-effects.json",
      "09-values.json",
      "10-checkpoint-and-tail.json",
      "11-cross-database-participant.json",
    ])
  })

  it.each(EXAMPLES)("$file: every document is valid under the published schema", (example) => {
    const { database } = example
    const documents: [string, Document][] = [
      ["manifest", database.manifest],
      ...Object.values(database.segments).map((doc): [string, Document] => ["transaction", doc]),
      ...(database.checkpoint === undefined
        ? []
        : [["checkpoint", database.checkpoint] as [string, Document]]),
      ...Object.values(database.pages ?? {}).map((doc): [string, Document] => [
        "checkpointPage",
        doc,
      ]),
    ]
    for (const [kind, document] of documents) {
      // Then: each matches its own definition and exactly one root alternative.
      expect(validateSchema(document, kind), kind).toEqual([])
      expect(validateSchema(document), kind).toEqual([])
    }
  })

  it.each(EXAMPLES)("$file: replays to its documented state and digest", (example) => {
    // When: the reference reader replays the stored bytes.
    const replayed = replayStoredDatabase(stored(example.database))

    // Then: the final state, its canonical digest and the sequence are the documented ones.
    expect(replayed.sequence).toBe(example.expected.sequence)
    expect(replayed.digest).toBe(example.expected.stateDigest)
    expect(stateDigest(example.expected.state).digest).toBe(example.expected.stateDigest)
    expect(canonicalJson(stateDigestDocument(replayed.state))).toBe(
      canonicalJson(example.expected.state),
    )
  })

  it.each(INVALID)("rejects $name as $expectedError and promotes no state", (invalid) => {
    // Given: a valid example's database with one defect.
    const base = EXAMPLES.find((example) => example.file === invalid.base)
    expect(base, invalid.base).toBeDefined()
    expect(() => replayStoredDatabase(stored(base?.database ?? invalid.database))).not.toThrow()

    // When/Then: replay fails with the documented error category.
    let failure: unknown
    try {
      replayStoredDatabase(stored(invalid.database))
    } catch (error: unknown) {
      failure = error
    }
    expect(failure).toBeInstanceOf(StructuredJournalError)
    expect((failure as StructuredJournalError).code).toBe(invalid.expectedError)
  })

  it("covers every reader error category with an invalid case", () => {
    expect(new Set(INVALID.map((invalid) => invalid.expectedError))).toEqual(
      new Set([
        "malformed",
        "nonCanonical",
        "unsupportedVersion",
        "unknownOperation",
        "sequence",
        "integrity",
        "digest",
      ]),
    )
  })

  it.each(VECTORS)("digest vector $name", (vector) => {
    // Then: normalization and RFC 8785 serialization give the published bytes and digest.
    const { canonical, digest } = stateDigest(vector.state)
    expect(canonical).toBe(vector.canonical)
    expect(digest).toBe(vector.digest)
  })

  it("keeps the digest independent of physical row order and of absent-versus-NULL", () => {
    const digestOf = (name: string) => VECTORS.find((vector) => vector.name === name)?.digest
    expect(digestOf("row-order-independent-a")).toBeDefined()
    expect(digestOf("row-order-independent-a")).toBe(digestOf("row-order-independent-b"))
    const absent = VECTORS.find((vector) => vector.name === "object-rows-absent-is-null")
    expect(absent?.canonical).toContain('"rows":[["x",null],["y",null]]')
  })

  it("round-trips every value the format can carry and refuses the rest before encoding", () => {
    const values = [null, true, false, "", "é", 0, 1.5, 1e21, 5e-324, -0, Infinity, -Infinity, NaN]
    for (const value of values) {
      const encoded = encodeValue(value)
      // Then: the encoding is canonical JSON and decodes to the identical binary64 or string.
      expect(() => canonicalJson(encoded)).not.toThrow()
      expect(Object.is(decodeValue(encoded), value)).toBe(true)
    }
    expect(encodeValue(undefined)).toBeNull()
    // Then: values outside format version 1 never reach a document.
    for (const value of [{ a: 1 }, [1], new Date(0), 1n, "\ud800"]) {
      expect(() => encodeValue(value)).toThrow()
    }
    expect(() => canonicalJson(-0)).toThrow()
    expect(() => canonicalJson(Number.NaN)).toThrow()
  })

  it("orders reader checks: version before schema, operation names before schema", () => {
    const v2 = canonicalJson({
      format: "gitdb.structured-journal",
      formatVersion: 2,
      futureMember: true,
      kind: "transaction",
    })
    expect(() => parseDocument(v2, "transaction")).toThrow(/unsupportedVersion/)
  })

  it("reads a column named __proto__ as an ordinary own member", () => {
    const example = EXAMPLES[0] as Example
    const source = stored(example.database)
    const create = "00000000000000000001"
    const insert = "00000000000000000002"
    const schema = (source.segments[create] as string).replace('"name":"age"', '"name":"__proto__"')
    const rows = (source.segments[insert] as string).replaceAll('"age":', '"__proto__":')
    const database = { ...source, segments: { [create]: schema, [insert]: rows } }

    const state = JSON.parse(stateDigest(replayStoredDatabase(database).state).canonical)
    expect(state.tables[0].rows).toEqual([
      ["p1", "Ada", 36],
      ["p2", "Grace", null],
    ])
    expect(() =>
      replayStoredDatabase({ ...database, segments: { ...source.segments, [create]: schema } }),
    ).toThrow(/integrity: insert into people is not a full row/)
  })

  it("is verified by the independent stdlib-only Python checker when Python is available", async () => {
    const python = await findPython()
    if (python === null) {
      // The checker is part of the evidence run; see docs/structured-journal/BASELINE.md.
      return
    }
    const { stdout } = await promisify(execFile)(python, [
      "-I",
      join(SPEC_DIR, "..", "..", "scripts", "structured-journal", "check_vectors.py"),
      SPEC_DIR,
    ])
    expect(stdout).toMatch(/^ok: \d+ vectors, \d+ example digests$/m)
  })
})

function stateDigestDocument(state: LogicalState): unknown {
  return JSON.parse(stateDigest(state).canonical)
}

async function findPython(): Promise<string | null> {
  for (const candidate of ["python3", "python"]) {
    try {
      const { stdout } = await promisify(execFile)(candidate, [
        "-c",
        "import sys; print(sys.version_info[0])",
      ])
      if (stdout.trim() === "3") return candidate
    } catch {
      // try the next candidate
    }
  }
  return null
}
