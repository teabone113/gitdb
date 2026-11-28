export class ConfigError extends Error {
  readonly name = "ConfigError"
}

export class CryptoKeyError extends Error {
  readonly name = "CryptoKeyError"
}

export class GitDbStorageError extends Error {
  readonly name: string = "GitDbStorageError"
}

export class GitDbLockTimeoutError extends GitDbStorageError {
  readonly name = "GitDbLockTimeoutError"
}

export class SqlExecutionError extends Error {
  readonly name = "SqlExecutionError"

  constructor(
    readonly sql: string,
    readonly detail: string,
  ) {
    super(`SQL failed: ${detail}`)
  }
}

export class UnsupportedSqlError extends Error {
  readonly name = "UnsupportedSqlError"

  constructor(readonly sql: string) {
    super(`unsupported SQL statement: ${sql}`)
  }
}

export class ProtocolError extends Error {
  readonly name = "ProtocolError"
}

export class GitDbSchemaError extends Error {
  readonly name = "GitDbSchemaError"
}

/**
 * An explicit cache-only (`freshness: "cached"`) open or refresh found no
 * usable confirmed revision in the local cache, or any revision-aware open or
 * refresh found the confirmed revision unreadable (`unreadable`), which it
 * could not check a remote revision against. No network operation was run and
 * the confirmed revision was left as found.
 */
export class GitDbRevisionCacheMissError extends GitDbStorageError {
  readonly name = "GitDbRevisionCacheMissError"

  constructor(
    message: string,
    /** `none`: no revision was ever confirmed here; `unreadable`: the confirmed revision's objects cannot be read. */
    readonly reason: "none" | "unreadable",
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

/**
 * An observed revision is not an append-only continuation of a revision this
 * handle or cache already verified: the database ref was deleted, or its
 * history (commits, manifest sequence or committed journal) was rewritten.
 * Nothing was installed; the previous visible state is unchanged.
 */
export class GitDbRevisionHistoryError extends GitDbStorageError {
  readonly name = "GitDbRevisionHistoryError"

  constructor(
    message: string,
    readonly kind: "deleted" | "rewritten",
    /** The verified revision the observation was compared with. */
    readonly base: string,
    /** The observed revision; `null` when the ref was absent. */
    readonly observed: string | null,
  ) {
    super(message)
  }
}

/**
 * A conflict-directed refresh target is not in the verified history of the
 * observed revision, so neither it nor a newer revision can be installed.
 */
export class GitDbRevisionTargetError extends GitDbStorageError {
  readonly name = "GitDbRevisionTargetError"

  constructor(
    message: string,
    readonly target: string,
    readonly observed: string | null,
  ) {
    super(message)
  }
}

/**
 * Writes through a revision-aware (pinned revision) database are refused
 * until exact-base publication is available; nothing was staged or published.
 */
export class GitDbRevisionWriteUnavailableError extends GitDbStorageError {
  readonly name = "GitDbRevisionWriteUnavailableError"
}
