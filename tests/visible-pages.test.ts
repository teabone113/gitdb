import { describe, expect, it } from "vitest"
import { githubVisibleSnapshotEntries } from "../src/github/github-visible-snapshot.js"
import { stringifyPlaintext } from "../src/storage/plaintext-codec.js"
import { visibleSnapshotFiles, visibleTablePages } from "../src/storage/visible-pages.js"
import type { SqlRow, VisibleDatabaseSnapshot } from "../src/types.js"
import {
  jsonSize,
  phase1VisibleSnapshotFiles,
  phase1VisibleTablePages,
} from "./visible-pages-reference.js"

const COLUMNS = ["id", "label", "count", "flag", "note"] as const

/** Strings that stress UTF-8 width and JSON escaping in the pretty-printed page encoding. */
const AWKWARD_STRINGS = [
  "",
  "plain ascii",
  "café ñandú",
  "日本語のテキスト",
  "emoji 🚀🧪 and 👩‍💻",
  'quote " and backslash \\ end',
  "line\nbreak\r\nand\ttab",
  "control \u0000\u0001\u001f\u007f",
  "lone surrogate \ud800 and \udc00",
  "separators   ",
  '{"looks":"like json"}',
  "  leading and trailing  ",
] as const

function awkwardRows(count: number, seed = 1): SqlRow[] {
  let state = seed
  const next = () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return state
  }
  return Array.from({ length: count }, (_, index) => {
    const text = AWKWARD_STRINGS[next() % AWKWARD_STRINGS.length] ?? ""
    const repeat = 1 + (next() % 4)
    const kind = next() % 5
    return {
      count: kind === 0 ? null : kind === 1 ? -1.5e-7 : next() % 100_000,
      flag: next() % 2 === 0,
      id: `r${index}`,
      label: text.repeat(repeat),
      note: kind === 2 ? null : `${index}:${text}`,
    }
  })
}

/** Paths and exact bytes of every snapshot file, as both adapters write them. */
function encodedFiles(files: ReturnType<typeof visibleSnapshotFiles>) {
  return files.map((file) => ({ bytes: stringifyPlaintext(file.value), path: file.path }))
}

function expectPhase1Pages(rows: readonly SqlRow[], pageSizeBytes: number): void {
  const actual = visibleTablePages(rows, pageSizeBytes)
  const expected = phase1VisibleTablePages(rows, pageSizeBytes)
  expect(actual.map((page) => page.fileName)).toEqual(expected.map((page) => page.fileName))
  expect(actual.map((page) => stringifyPlaintext(page.rows))).toEqual(
    expected.map((page) => stringifyPlaintext(page.rows)),
  )
  // Then: row order and identity are preserved across page boundaries.
  expect(actual.flatMap((page) => page.rows)).toEqual(rows)
  actual
    .flatMap((page) => page.rows)
    .forEach((row, index) => {
      expect(row).toBe(rows[index])
    })
}

describe("visible snapshot page sizing", () => {
  it("matches the Phase 1 pages for awkward strings across every small budget", () => {
    // Given: rows mixing multibyte UTF-8, escapes, control characters and nulls.
    const rows = awkwardRows(40)

    // When/Then: every budget from 1 byte to beyond the whole table yields identical pages.
    const whole = jsonSize(rows)
    for (let budget = 1; budget <= 1_200; budget += 1) {
      expectPhase1Pages(rows, budget)
    }
    for (const budget of [whole - 1, whole, whole + 1, 4 * 1024 * 1024]) {
      expectPhase1Pages(rows, budget)
    }
  })

  it("splits exactly at a page that fits and one byte over", () => {
    // Given: a budget equal to the encoded size of the first k rows.
    const rows = awkwardRows(12, 7)
    for (let k = 1; k < rows.length; k += 1) {
      const fit = jsonSize(rows.slice(0, k))

      // When: the budget is an exact fit, one byte short of the next row, or one byte under.
      const exact = visibleTablePages(rows, fit)
      const under = visibleTablePages(rows, fit - 1)
      const nextFit = jsonSize(rows.slice(0, k + 1))
      const oneShort = visibleTablePages(rows, nextFit - 1)

      // Then: the exact-fit page holds k rows and is exactly the budget in bytes.
      expect(exact[0]?.rows.length).toBe(k)
      expect(jsonSize(exact[0]?.rows)).toBe(fit)
      expect(oneShort[0]?.rows.length).toBe(k)
      expect(under[0]?.rows.length).toBe(k === 1 ? 1 : k - 1)
      for (const budget of [fit - 1, fit, fit + 1, nextFit - 1, nextFit]) {
        expectPhase1Pages(rows, budget)
      }
    }
  })

  it("keeps an oversized row on its own page", () => {
    // Given: a row whose own encoding is larger than the budget between small rows.
    const big = { count: 1, flag: true, id: "big", label: "ü".repeat(500), note: "\n".repeat(50) }
    const rows = [...awkwardRows(3, 3), big, ...awkwardRows(3, 4)]

    // When: the budget is below the big row's size.
    const pages = visibleTablePages(rows, 200)

    // Then: the big row is alone on a page that exceeds the budget, as in Phase 1.
    const bigPage = pages.find((page) => page.rows.includes(big))
    expect(bigPage?.rows).toEqual([big])
    expect(jsonSize(bigPage?.rows)).toBeGreaterThan(200)
    expectPhase1Pages(rows, 200)
    expectPhase1Pages([big], 1)
  })

  it("handles empty tables, zero and fractional budgets", () => {
    // Given/When/Then: no rows produce no pages; degenerate budgets clamp like Phase 1.
    expect(visibleTablePages([], 64)).toEqual([])
    const rows = awkwardRows(5, 9)
    for (const budget of [0, -5, 0.5, 63.9, Number.NaN]) {
      expect(visibleTablePages(rows, budget)).toEqual(phase1VisibleTablePages(rows, budget))
    }
  })

  it("matches Phase 1 for nested values in rows", () => {
    // Given: rows outside the SQL row schema that still pass through the shared encoder.
    const rows = [
      { a: [], b: {}, c: [1, [2, { d: "é\n" }]], e: { f: { g: null } } },
      {},
      { only: "x" },
      { list: ["🚀", "\\", '"'] },
    ] as unknown as SqlRow[]
    for (let budget = 1; budget <= 300; budget += 1) {
      expectPhase1Pages(rows, budget)
    }
  })

  it("writes the same snapshot paths and bytes as the Phase 1 encoder", () => {
    // Given: a multi-table snapshot with an empty table and a sequence checkpoint.
    const snapshot: VisibleDatabaseSnapshot = {
      sequence: 42,
      tables: [
        { columns: [...COLUMNS], name: "events", rows: awkwardRows(250, 11) },
        { columns: ["id"], name: "empty", rows: [] },
        { columns: [...COLUMNS], name: "tiny", rows: awkwardRows(1, 13) },
      ],
    }
    for (const budget of [1, 64, 333, 1_024, 4 * 1024 * 1024]) {
      // When: both encoders produce the visible snapshot file set.
      const actual = encodedFiles(visibleSnapshotFiles(snapshot, budget))
      const expected = encodedFiles(phase1VisibleSnapshotFiles(snapshot, budget))

      // Then: file paths, order and serialized bytes are identical.
      expect(actual).toEqual(expected)
      expect(githubVisibleSnapshotEntries("gitdb/v1", snapshot, budget)).toEqual(
        expected.map((file) => ({ content: file.bytes, path: `gitdb/v1/${file.path}` })),
      )
    }
  })

  it("matches Phase 1 on a larger table without quadratic work", () => {
    // Given: enough rows that every page boundary lands on a different awkward row.
    const rows = awkwardRows(3_000, 21)
    for (const budget of [512, 4_096, 65_536]) {
      expectPhase1Pages(rows, budget)
    }
  })
})
