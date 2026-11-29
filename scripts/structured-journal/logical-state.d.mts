export type EncodedValue = null | boolean | string | number | { readonly $float: string }

export type LogicalColumn = {
  readonly name: string
  readonly type?: string | null
  readonly notNull?: boolean
  readonly default?: EncodedValue
}

export type LogicalTable = {
  readonly name: string
  readonly columns: readonly LogicalColumn[]
  readonly primaryKey?: readonly string[]
  readonly uniques?: readonly (readonly string[])[]
  readonly checks?: readonly string[]
  readonly foreignKeys?: readonly unknown[]
  readonly indexes?: readonly {
    readonly name: string
    readonly columns: readonly string[]
    readonly unique: boolean
  }[]
  readonly identity?: {
    readonly column: string
    readonly seed: number
    readonly step: number
    readonly next: number
  } | null
  readonly rows: readonly (
    | readonly EncodedValue[]
    | Readonly<Record<string, EncodedValue | undefined>>
  )[]
}

export type LogicalState = { readonly tables: readonly LogicalTable[] }

export declare const JOURNAL_FORMAT: "gitdb.structured-journal"
export declare const LOGICAL_STATE_FORMAT: "gitdb.logical-state"
export declare const FORMAT_VERSION: 1
export declare function canonicalJson(value: unknown): string
export declare function sha256Digest(text: string): string
export declare function compareCanonical(left: string, right: string): number
export declare function encodeValue(value: unknown): EncodedValue
export declare function decodeValue(encoded: unknown): unknown
export declare function logicalStateDocument(state: LogicalState): unknown
export declare function stateDigest(state: LogicalState): {
  readonly canonical: string
  readonly digest: string
}
