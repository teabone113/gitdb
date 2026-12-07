declare const brand: unique symbol

export type Brand<T, B extends string> = T & { readonly [brand]: B }

export type SegmentId = Brand<string, "SegmentId">
export type OpaquePath = Brand<string, "OpaquePath">

export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue }

export type SqlRow = Readonly<Record<string, JsonPrimitive>>

export type VisibleTableSnapshot = {
  readonly name: string
  readonly columns: readonly string[]
  readonly rows: readonly SqlRow[]
}

export type VisibleTableSchema = {
  readonly name: string
  readonly columns: readonly string[]
}

export type VisibleSnapshotIdentityState = {
  readonly value: number
  readonly step: number
}

/**
 * Faithful SQL checkpoint metadata persisted in `snapshot.json` for compacted
 * remote-authoritative SQL databases (#61) so cold opens, tail replay and
 * writes preserve schema, types, keys, constraints, defaults, identities and
 * indexes without the compacted journal prefix.
 */
export type VisibleSnapshotSqlCheckpoint = {
  readonly version: 1
  readonly schemaStatements: readonly string[]
  readonly counter: number
  readonly identities: Readonly<
    Record<string, Readonly<Record<string, VisibleSnapshotIdentityState>>>
  >
}

export type VisibleDatabaseSnapshot = {
  readonly sequence?: number
  readonly tables: readonly VisibleTableSnapshot[]
  readonly checkpoint?: VisibleSnapshotSqlCheckpoint
}

export type SqlResult = {
  readonly rows: readonly SqlRow[]
  readonly command: string
  readonly rowCount: number
}

export type GitDbDurabilityMode = "local" | "sync" | "background"

export type PersistedMutation = {
  readonly sequence: number
  readonly sql: string
  readonly at: string
}

export const COMPACTED_SQL_MANIFEST_VERSION = 4 as const

export type GitDbManifestVersion = 1 | 2 | typeof COMPACTED_SQL_MANIFEST_VERSION

export type GitDbManifestMetadata = {
  readonly migratedFrom?: 1
  readonly storageEngine: "gitdb"
}

export type GitDbManifest = {
  readonly version: GitDbManifestVersion
  readonly sequence: number
  readonly createdAt: string
  readonly updatedAt: string
  readonly logSegments: readonly SegmentId[]
  readonly metadata?: GitDbManifestMetadata
}

export function segmentId(value: string): SegmentId {
  return value as SegmentId
}

export function opaquePath(value: string): OpaquePath {
  return value as OpaquePath
}
