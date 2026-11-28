// Verbatim copy of the Phase 1 page builder (src/storage/visible-pages.ts at d955a8f).
// It re-serializes every candidate page, so it is quadratic; tests use it only as the
// byte-for-byte oracle for the linear implementation.
import { stringifyPlaintext } from "../src/storage/plaintext-codec.js"
import { visibleTableIndexArtifact } from "../src/storage/visible-indexes.js"
import type { VisiblePageFile, VisibleSnapshotFile } from "../src/storage/visible-pages.js"
import type { VisibleDatabaseSnapshot, VisibleTableSnapshot } from "../src/types.js"

export function phase1VisibleSnapshotFiles(
  snapshot: VisibleDatabaseSnapshot,
  pageSizeBytes: number,
): readonly VisibleSnapshotFile[] {
  const files = snapshot.tables.flatMap((table) => phase1VisibleTableFiles(table, pageSizeBytes))
  if (snapshot.sequence === undefined) {
    return files
  }
  return [...files, { path: "snapshot.json", value: { sequence: snapshot.sequence } }]
}

function phase1VisibleTableFiles(
  table: VisibleTableSnapshot,
  pageSizeBytes: number,
): readonly VisibleSnapshotFile[] {
  const pages = phase1VisibleTablePages(table.rows, pageSizeBytes)
  return [
    {
      path: `${table.name}/schema.json`,
      value: { columns: table.columns, name: table.name },
    },
    ...pages.map((page) => ({
      path: `${table.name}/pages/${page.fileName}`,
      value: page.rows,
    })),
    {
      path: `${table.name}/pages.json`,
      value: {
        pages: pages.map((page) => page.fileName),
        rowCount: table.rows.length,
        version: 1,
      },
    },
    {
      path: `${table.name}/indexes.json`,
      value: visibleTableIndexArtifact(table),
    },
  ]
}

export function phase1VisibleTablePages(
  rows: VisibleTableSnapshot["rows"],
  pageSizeBytes: number,
): readonly VisiblePageFile[] {
  const targetSizeBytes = Math.max(1, Math.floor(pageSizeBytes))
  const pages: VisiblePageFile[] = []
  let currentRows: VisibleTableSnapshot["rows"] = []
  for (const row of rows) {
    const candidateRows = [...currentRows, row]
    if (currentRows.length > 0 && jsonSize(candidateRows) > targetSizeBytes) {
      pages.push(pageFile(pages.length, currentRows))
      currentRows = [row]
    } else {
      currentRows = candidateRows
    }
  }
  if (currentRows.length > 0) {
    pages.push(pageFile(pages.length, currentRows))
  }
  return pages
}

function pageFile(index: number, rows: VisibleTableSnapshot["rows"]): VisiblePageFile {
  return {
    fileName: `${index.toString().padStart(6, "0")}.json`,
    rows,
  }
}

export function jsonSize(value: unknown): number {
  return Buffer.byteLength(stringifyPlaintext(value), "utf8")
}
