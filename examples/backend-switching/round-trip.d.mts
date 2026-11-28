import type {
  defineTable,
  GitDb,
  GitDbStore,
  GitDbTableDefinition,
  SnapshotPolicy,
  SqlRow,
} from "../../src/index.js"

export type Backend = "rest" | "native"

export type BackendSwitchResult = {
  readonly finalState: LogicalState
  readonly phases: readonly { readonly backend: Backend; readonly results: unknown }[]
}

export type LogicalState = {
  readonly countsByTeam: readonly SqlRow[]
  readonly filtered: {
    readonly first: SqlRow | null
    readonly sqlWhere: readonly SqlRow[]
    readonly table: readonly SqlRow[]
  }
  readonly join: readonly SqlRow[]
  readonly joinFiltered: readonly SqlRow[]
  readonly people: readonly SqlRow[]
  readonly teams: readonly SqlRow[]
}

export function runBackendSwitch(input: {
  readonly gitdb: { readonly GitDb: typeof GitDb; readonly defineTable: typeof defineTable }
  readonly openStore: (backend: Backend) => GitDbStore
  readonly snapshotPolicy?: SnapshotPolicy
}): Promise<BackendSwitchResult>

/** Rows, joins and filtered queries that together describe the committed database. */
export function logicalState<Team extends object, Person extends object>(
  db: GitDb,
  team: GitDbTableDefinition<Team>,
  person: GitDbTableDefinition<Person>,
): Promise<LogicalState>

export const EXPECTED_AFTER_REST: LogicalState
export const EXPECTED_AFTER_NATIVE: LogicalState
export const EXPECTED_FINAL: LogicalState
