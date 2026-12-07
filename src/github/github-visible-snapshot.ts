import {
  parseVisibleSnapshotMetadata,
  parseVisibleTablePageIndex,
  parseVisibleTableRows,
  parseVisibleTableSchema,
  stringifyPlaintext,
} from "../storage/plaintext-codec.js"
import { visibleSnapshotFiles } from "../storage/visible-pages.js"
import type {
  SqlRow,
  VisibleDatabaseSnapshot,
  VisibleSnapshotSqlCheckpoint,
  VisibleTableSnapshot,
} from "../types.js"
import type { GitHubTreeEntry } from "./git-database-client.js"

type GitHubVisibleSnapshotInput = {
  /**
   * Reads a checkpoint without tables as `{ sequence, tables: [] }` rather
   * than as no snapshot (the legacy result), so a writer can verify the
   * sequence of the empty checkpoint it staged. Readers that open a
   * database leave it unset.
   */
  readonly emptyCheckpoint?: boolean
  readonly prefix: string
  readonly readNullable: (path: string) => Promise<string | null>
  readonly readTableNames: () => Promise<readonly string[]>
  /**
   * Optional hint (#41): the small metadata files the reader is about to
   * request through `readNullable` (the checkpoint and each table's
   * `schema.json` and `pages.json`), announced once before the first of them
   * is read, so a store can fetch them together. It never decides a result:
   * the reader still requests every file through `readNullable`, in its own
   * order, and a store that could not prefetch simply serves those reads one
   * by one. When it is set, the table names are listed before the checkpoint
   * is read (and only once).
   */
  readonly prefetch?: (paths: readonly string[]) => Promise<void>
}

type VisibleRowsRead =
  | { readonly kind: "invalid" }
  | { readonly kind: "missing" }
  | { readonly kind: "rows"; readonly rows: VisibleTableSnapshot["rows"] }

export function githubVisibleSnapshotEntries(
  prefix: string,
  snapshot: VisibleDatabaseSnapshot,
  pageSizeBytes: number,
): readonly GitHubTreeEntry[] {
  return visibleSnapshotFiles(snapshot, pageSizeBytes).map((file) => ({
    content: stringifyPlaintext(file.value),
    path: `${prefix}/${file.path}`,
  }))
}

export async function readGitHubVisibleSnapshot(
  input: GitHubVisibleSnapshotInput,
): Promise<VisibleDatabaseSnapshot | null> {
  let names: readonly string[] | undefined
  if (input.prefetch !== undefined) {
    names = await input.readTableNames()
    await input.prefetch([
      `${input.prefix}/snapshot.json`,
      ...names.flatMap((name) => [
        `${input.prefix}/${name}/schema.json`,
        `${input.prefix}/${name}/pages.json`,
      ]),
    ])
  }
  const metadata = await readSnapshotMetadata(input)
  const tables: VisibleTableSnapshot[] = []
  for (const tableName of names ?? (await input.readTableNames())) {
    const schemaPayload = await input.readNullable(`${input.prefix}/${tableName}/schema.json`)
    if (schemaPayload === null) {
      continue
    }
    const rows = await readVisibleRows(input, tableName)
    switch (rows.kind) {
      case "missing":
        continue
      case "invalid":
        return null
      case "rows":
        tables.push({ ...parseVisibleTableSchema(schemaPayload), rows: rows.rows })
        break
      default:
        return assertNever(rows)
    }
  }
  const checkpointField =
    metadata.checkpoint === undefined ? {} : { checkpoint: metadata.checkpoint }
  if (tables.length === 0) {
    return metadata.sequence !== undefined &&
      (input.emptyCheckpoint === true || metadata.checkpoint !== undefined)
      ? { ...checkpointField, sequence: metadata.sequence, tables }
      : null
  }
  return metadata.sequence === undefined
    ? { ...checkpointField, tables }
    : { ...checkpointField, sequence: metadata.sequence, tables }
}

async function readVisibleRows(
  input: GitHubVisibleSnapshotInput,
  tableName: string,
): Promise<VisibleRowsRead> {
  const pageIndexPayload = await input.readNullable(`${input.prefix}/${tableName}/pages.json`)
  if (pageIndexPayload !== null) {
    return await readPagedRows(input, tableName, pageIndexPayload)
  }
  const dataPayload = await input.readNullable(`${input.prefix}/${tableName}/data.json`)
  return dataPayload === null
    ? { kind: "missing" }
    : { kind: "rows", rows: parseVisibleTableRows(dataPayload) }
}

async function readPagedRows(
  input: GitHubVisibleSnapshotInput,
  tableName: string,
  pageIndexPayload: string,
): Promise<VisibleRowsRead> {
  const pageIndex = parseVisibleTablePageIndex(pageIndexPayload)
  const rows: SqlRow[] = []
  for (const page of pageIndex.pages) {
    const payload = await input.readNullable(`${input.prefix}/${tableName}/pages/${page}`)
    if (payload === null) {
      return { kind: "invalid" }
    }
    rows.push(...parseVisibleTableRows(payload))
  }
  if (rows.length < pageIndex.rowCount) {
    return { kind: "invalid" }
  }
  return { kind: "rows", rows: rows.slice(0, pageIndex.rowCount) }
}

async function readSnapshotMetadata(input: GitHubVisibleSnapshotInput): Promise<{
  readonly sequence?: number
  readonly checkpoint?: VisibleSnapshotSqlCheckpoint
}> {
  const payload = await input.readNullable(`${input.prefix}/snapshot.json`)
  if (payload === null) {
    return {}
  }
  return parseVisibleSnapshotMetadata(payload)
}

function assertNever(value: never): never {
  throw new TypeError(`unexpected visible rows result ${JSON.stringify(value)}`)
}
