import { describe, expect, it } from "vitest"
import type { GitDbReadFilesOptions } from "../src/index.js"
import {
  type CandidateFileCheck,
  readCandidateFiles,
  utf8Length,
} from "../src/sql/structured/candidate-read.js"

/**
 * Bounded read-back of a staged structured candidate (#41): grouping by
 * expected UTF-8 bytes, the `maxBytes` fence passed to the store, and
 * per-file fallback in order for oversized files and failed, short or
 * malformed batch results.
 */

type Call =
  | { readonly kind: "readFile"; readonly path: string }
  | { readonly kind: "readFiles"; readonly paths: readonly string[]; readonly maxBytes?: number }

function fakeView(
  stored: Readonly<Record<string, string>>,
  batch?: (paths: readonly string[], options?: GitDbReadFilesOptions) => unknown,
) {
  const calls: Call[] = []
  const readFile = async (path: string) => {
    calls.push({ kind: "readFile", path })
    if (path === "broken") throw new Error("read failed: broken")
    return stored[path] ?? null
  }
  const readFiles = async (paths: readonly string[], options?: GitDbReadFilesOptions) => {
    calls.push({
      kind: "readFiles",
      paths,
      ...(options?.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
    })
    if (batch !== undefined) return batch(paths, options) as readonly (string | null)[]
    return paths.map((path) => stored[path] ?? null)
  }
  return { calls, view: { readFile, readFiles } }
}

async function collect(
  view: Parameters<typeof readCandidateFiles>[0],
  checks: readonly CandidateFileCheck[],
  groupBytes: number,
) {
  const seen: [string, string | null][] = []
  for await (const [check, actual] of readCandidateFiles(view, checks, groupBytes)) {
    seen.push([check.path, actual])
  }
  return seen
}

describe("structured candidate read-back (#41)", () => {
  it("groups consecutive files by expected bytes and fences each group at its expected total", async () => {
    const stored = { a: "aaaa", b: "bbbb", c: "cc", d: "dddddddd", e: "é" }
    const { calls, view } = fakeView(stored)
    const checks = [
      { expected: "aaaa", path: "a" },
      { expected: "bbbb", path: "b" },
      { expected: "cc", path: "c" },
      { expected: "dddddddd", path: "d" },
      { expected: "é", path: "e" },
      { expected: null, path: "gone1" },
      { expected: null, path: "gone2" },
    ]

    const seen = await collect(view, checks, 10)

    expect(seen).toEqual(checks.map((check) => [check.path, stored[check.path as "a"] ?? null]))
    expect(calls).toEqual([
      { kind: "readFiles", maxBytes: 10, paths: ["a", "b", "c"] },
      // "d" (8) and "é" (2 UTF-8 bytes) fill the next group; removals add 0.
      { kind: "readFiles", maxBytes: 10, paths: ["d", "e", "gone1", "gone2"] },
    ])
  })

  it("reads a file expected to exceed the group budget on its own, in order", async () => {
    const stored = { big: "x".repeat(20), s1: "1", s2: "2" }
    const { calls, view } = fakeView(stored)

    const seen = await collect(
      view,
      [
        { expected: "1", path: "s1" },
        { expected: "x".repeat(20), path: "big" },
        { expected: "2", path: "s2" },
        { expected: null, path: "gone" },
      ],
      10,
    )

    expect(seen.map(([path]) => path)).toEqual(["s1", "big", "s2", "gone"])
    expect(calls).toEqual([
      { kind: "readFile", path: "s1" },
      { kind: "readFile", path: "big" },
      { kind: "readFiles", maxBytes: 1, paths: ["s2", "gone"] },
    ])
  })

  it.each([
    {
      name: "a short result",
      result: (paths: readonly string[]) => paths.slice(1).map(() => null),
    },
    { name: "a long result", result: (paths: readonly string[]) => [...paths, "extra"] },
    { name: "a sparse result", result: (paths: readonly string[]) => Array<null>(paths.length) },
    { name: "a non-string entry", result: (paths: readonly string[]) => paths.map(() => 7) },
    { name: "a non-array result", result: () => ({ length: 2 }) },
    {
      name: "a refused (over-budget) batch",
      result: () => {
        throw new Error("over budget")
      },
    },
  ])("falls back to per-file reads, in order, after $name", async ({ result }) => {
    // Given: a removal that is in fact still present, after a matching file.
    const stored = { kept: "k", removed: "still here" }
    const { calls, view } = fakeView(stored, result)

    const seen = await collect(
      view,
      [
        { expected: "k", path: "kept" },
        { expected: null, path: "removed" },
      ],
      1024,
    )

    // Then: never read as absent from a malformed batch; each file read on its own.
    expect(seen).toEqual([
      ["kept", "k"],
      ["removed", "still here"],
    ])
    expect(calls.slice(1)).toEqual([
      { kind: "readFile", path: "kept" },
      { kind: "readFile", path: "removed" },
    ])
  })

  it("surfaces a per-file read error at its position after a failed batch", async () => {
    const { view } = fakeView({ first: "1" }, () => {
      throw new Error("batch failed")
    })
    const seen: string[] = []
    const reading = (async () => {
      for await (const [check] of readCandidateFiles(
        view,
        [
          { expected: "1", path: "first" },
          { expected: "2", path: "broken" },
          { expected: "3", path: "never" },
        ],
        1024,
      )) {
        seen.push(check.path)
      }
    })()
    await expect(reading).rejects.toThrow("read failed: broken")
    expect(seen).toEqual(["first"])
  })

  it("stops reading groups after the caller stops at a difference", async () => {
    const { calls, view } = fakeView({ a: "A", b: "b", c: "c", d: "d" })
    for await (const [check, actual] of readCandidateFiles(
      view,
      [
        { expected: "a", path: "a" },
        { expected: "b", path: "b" },
        { expected: "c", path: "c" },
        { expected: "d", path: "d" },
      ],
      2,
    )) {
      if (actual !== check.expected) break
    }
    expect(calls).toEqual([{ kind: "readFiles", maxBytes: 2, paths: ["a", "b"] }])
  })

  it("uses readFile alone for a view without readFiles", async () => {
    const calls: string[] = []
    const view = {
      readFile: async (path: string) => {
        calls.push(path)
        return path
      },
    }
    const seen = await collect(
      view,
      [
        { expected: "x", path: "x" },
        { expected: "y", path: "y" },
      ],
      1024,
    )
    expect(seen).toEqual([
      ["x", "x"],
      ["y", "y"],
    ])
    expect(calls).toEqual(["x", "y"])
  })

  it("measures UTF-8 length as TextEncoder encodes it", () => {
    for (const text of ["", "ascii", "é", "€", "😀", "a\ud800b", "\udc00", "x\ud83d"]) {
      expect(utf8Length(text)).toBe(new TextEncoder().encode(text).length)
    }
  })
})
