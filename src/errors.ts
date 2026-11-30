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
  readonly name: string = "GitDbRevisionWriteUnavailableError"
}

/** Why an existing database layout at a revision cannot be opened. */
export type GitDbDatabaseLayoutProblem =
  /** Files exist under the database prefix but there is no manifest. */
  | "manifestMissing"
  /** The manifest cannot be parsed. */
  | "manifestMalformed"
  /** The manifest lists a journal segment the revision does not hold. */
  | "journalIncomplete"
  /** A journal segment the manifest lists cannot be parsed, or the journal is not contiguous. */
  | "journalMalformed"
  /**
   * The journal was compacted (the manifest lists fewer segments than its
   * sequence) and no visible snapshot at the manifest sequence stands in for
   * it, so the state cannot be rebuilt faithfully.
   */
  | "journalCompacted"

/**
 * A revision holds database files that do not form a usable database (partial
 * or malformed layout). Distinct from an uninitialized database, which has no
 * files under the prefix at all: it is never opened as empty and never
 * initialized over. Nothing was installed or written.
 */
export class GitDbDatabaseLayoutError extends GitDbStorageError {
  readonly name = "GitDbDatabaseLayoutError"

  constructor(
    message: string,
    readonly problem: GitDbDatabaseLayoutProblem,
    /** The revision whose layout was inspected. */
    readonly revision: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

/**
 * What was seen of the database ref after a publication was refused. It is a
 * later observation: it does not attest to the revision the ref held at the
 * instant publication was rejected.
 */
export type GitDbObservedRevision =
  /** The ref was fetched after the rejection; `revision` is `null` when it was absent. */
  | { readonly status: "observed"; readonly revision: string | null }
  /** The ref could not be observed; `reason` says why. */
  | { readonly status: "unknown"; readonly reason: string }

/** The remote definitely refused a conditional publication; the ref was not changed by it. */
export class GitDbPublicationRejectedError extends GitDbStorageError {
  readonly name: string = "GitDbPublicationRejectedError"

  constructor(
    message: string,
    /** The database ref, e.g. `refs/heads/main`. */
    readonly ref: string,
    /** The exact revision publication was conditioned on (`null`: the ref had to be absent). */
    readonly expectedRevision: string | null,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

/**
 * A conditional publication was refused because the database ref no longer
 * held its expected revision: another writer published first. Nothing of this
 * publication is visible, nothing was retried, and nothing was written over
 * the other writer. `observed` reports what was seen afterwards; validate it
 * (for example by opening or refreshing) before relying on it.
 */
export class GitDbRevisionConflictError extends GitDbPublicationRejectedError {
  readonly name: string = "GitDbRevisionConflictError"

  constructor(
    message: string,
    ref: string,
    expectedRevision: string | null,
    readonly observed: GitDbObservedRevision,
    options?: ErrorOptions,
  ) {
    super(message, ref, expectedRevision, options)
  }
}

/**
 * A conditional publication has an unknown outcome: the candidate revision may
 * or may not be on the database ref. Nothing was promoted locally (no handle
 * serves it and the cache did not confirm it) and GitDB did not retry it. A
 * later validating open observes which revision the ref actually holds.
 */
export class GitDbPublicationUncertainError extends GitDbStorageError {
  readonly name = "GitDbPublicationUncertainError"

  constructor(
    message: string,
    readonly ref: string,
    readonly expectedRevision: string | null,
    /** The revision that was offered to the remote. */
    readonly candidateRevision: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

/**
 * A conditional publication to this database ref through this local
 * authority (one cache, remote, branch and prefix) was durably recorded and
 * has no terminal outcome yet: its candidate may or may not be on the
 * remote. Writes, conditional initialization and refreshes through that
 * authority are refused until it is resolved explicitly (for the native Git
 * store, `resolvePendingPublication()`); nothing was staged, published or
 * installed by the refused call.
 */
export class GitDbPublicationPendingError extends GitDbStorageError {
  readonly name: string = "GitDbPublicationPendingError"

  constructor(
    message: string,
    readonly ref: string,
    /** The exact revision the pending publication is conditioned on (`null`: create-only). */
    readonly expectedRevision: string | null,
    /**
     * The recorded candidate revision, which may or may not be on the remote.
     * `null` only for a group participant whose ref the group deletes (#39).
     */
    readonly candidateRevision: string | null,
    /** The stable identity of the pending attempt. */
    readonly attemptId: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

/**
 * A write, retry, refresh or group admission touches a database ref that a
 * durably recorded cross-database group publication (#32) on the same local
 * cache has not resolved yet: the group's candidates may or may not be on
 * the remote, so nothing that could race with or overwrite them is pushed,
 * staged or confirmed for that ref (whatever prefix or publication mode the
 * caller uses). Resolve the group as a whole first (`resolveGroupPublication`
 * with `transactionId`); refs outside the group are unaffected.
 *
 * `ref`, `expectedRevision` and `candidateRevision` describe the blocked ref's
 * participant; `attemptId` is the group's `transactionId`.
 */
export class GitDbGroupPublicationPendingError extends GitDbPublicationPendingError {
  readonly name: string = "GitDbGroupPublicationPendingError"

  constructor(
    message: string,
    ref: string,
    expectedRevision: string | null,
    candidateRevision: string | null,
    readonly transactionId: string,
    /** Every participant of the unresolved group, in group order. */
    readonly participants: readonly GitDbGroupParticipantAttempt[],
    options?: ErrorOptions,
  ) {
    super(message, ref, expectedRevision, candidateRevision, transactionId, options)
  }
}

/**
 * A batched open (#28) observed this ref's state change between its
 * pre-network check and its open, so the revision it would install is not
 * the one its phases agreed on (for example a publication attempt pending at
 * the check settled before the open, and the batch fetched nothing for the
 * ref). Nothing was fetched for the ref, installed or changed; open it again.
 */
export class GitDbBatchOpenRetryError extends GitDbStorageError {
  readonly name = "GitDbBatchOpenRetryError"
}

/** Why a cross-database transaction's declared participant set was refused (#30). */
export type GitDbParticipantSetProblem =
  /** No participant, or more than the supported maximum. */
  | "size"
  /** A participant alias is not a usable name. */
  | "alias"
  /** A participant is not a `GitDb` handle. */
  | "handle"
  /** The same handle is declared under two aliases. */
  | "duplicateHandle"
  /**
   * The handle cannot participate: it is not a remote-authoritative,
   * revision-aware database with exact-base publication on a store that
   * supports cross-database staging.
   */
  | "unsupported"
  /** Participants are in different remote repositories (or providers). */
  | "mixedRepository"
  /** Participants stage candidates into different local caches. */
  | "mixedCache"
  /** Two participants address the same database ref (with the same or different prefixes). */
  | "duplicateRef"
  /**
   * Two participants address refs that cannot be told apart or updated
   * together: equal except for letter case, or one nested below the other.
   */
  | "ambiguousRef"

/**
 * A cross-database transaction's participant set was refused before
 * anything was claimed, executed, staged or published (#30).
 */
export class GitDbParticipantSetError extends Error {
  readonly name = "GitDbParticipantSetError"

  constructor(
    message: string,
    readonly problem: GitDbParticipantSetProblem,
    /** The aliases of the participants concerned. */
    readonly participants: readonly string[],
  ) {
    super(message)
  }
}

/**
 * A revision-aware handle is held by a cross-database transaction (#30) and
 * refused this call instead of queueing behind it, so a callback that uses a
 * participant handle directly (rather than its participant transaction)
 * fails at once instead of waiting for its own transaction. Ordinary reads
 * are never refused. Nothing was executed, staged or installed; call again
 * once that transaction has finished.
 */
export class GitDbParticipantBusyError extends GitDbStorageError {
  readonly name = "GitDbParticipantBusyError"
}

/**
 * A cross-database transaction declared participants it only read (#30).
 * Exact-base publication guards only refs it updates: a read-only
 * participant would not be validated by the group publication (no no-op
 * refspec or preflight read protects it), so such a transaction is refused
 * as unsupported instead of publishing writes based on unguarded reads.
 * Write to each declared participant (for example a version row the
 * invariant depends on), or leave read-only databases out of the set.
 * Nothing was published or installed.
 */
export class GitDbReadDependencyUnsupportedError extends GitDbStorageError {
  readonly name = "GitDbReadDependencyUnsupportedError"

  constructor(
    message: string,
    /** Aliases of the participants that were not written. */
    readonly readOnly: readonly string[],
    /** Their database refs, in the same order. */
    readonly refs: readonly string[],
  ) {
    super(message)
  }
}

/**
 * A cross-database transaction was acknowledged by its group publication,
 * but its participants' local states could not all be installed safely, so
 * none was: every participant handle was invalidated as a group (#30). The
 * remote may hold the published candidates. Each handle refuses queries and
 * writes with `GitDbHandleInvalidatedError` until a validating `refresh()`
 * installs the acknowledged candidate or a verified descendant.
 */
export class GitDbGroupPromotionError extends GitDbStorageError {
  readonly name = "GitDbGroupPromotionError"

  constructor(
    message: string,
    readonly transactionId: string,
    /** The refs of the invalidated participants, in group order. */
    readonly refs: readonly string[],
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

/**
 * This handle was invalidated together with the other participants of a
 * cross-database transaction whose acknowledged result could not be
 * installed (see `GitDbGroupPromotionError`). It serves nothing until a
 * validating `refresh()` installs the acknowledged candidate or a verified
 * descendant of it; a refresh that cannot prove that (a `cached` refresh,
 * another `target`, or a result still at the installed base) fails with this
 * error (its `cause` the group's) and changes nothing. `getRevision()` keeps
 * reporting the installed base.
 */
export class GitDbHandleInvalidatedError extends GitDbStorageError {
  readonly name = "GitDbHandleInvalidatedError"
}

/**
 * What a lifecycle participant of a group publication does to its ref (#39).
 * An ordinary write has no `operation`.
 *
 * - `delete`: the ref is deleted under an exact expected-old lease.
 * - `moveFrom`: the source ref of a move, deleted under its exact lease.
 * - `moveTo`: the destination ref of a move, created (create-only lease) at
 *   the source's exact expected revision, or at a staged candidate whose only
 *   parent is that revision when the transaction also wrote the database.
 */
export type GitDbGroupLifecycleOperation = "delete" | "moveFrom" | "moveTo"

/** One participant of a group publication: its ref, lease and candidate (#31). */
export type GitDbGroupParticipantAttempt = {
  readonly ref: string
  readonly prefix: string
  /** The exact expected-old revision of the ref's lease; `null`: the ref had to be absent (create-only). */
  readonly expectedRevision: string | null
  /**
   * The candidate revision offered for the ref, a direct child of
   * `expectedRevision`. `null` only for a lifecycle deletion (`delete`,
   * `moveFrom`, #39): the ref is deleted.
   */
  readonly candidateRevision: string | null
  /** Set only for a lifecycle participant (#39); absent for an ordinary write. */
  readonly operation?: GitDbGroupLifecycleOperation
  /** The source and destination refs of the move this participant belongs to (#39). */
  readonly move?: { readonly from: string; readonly to: string }
}

/**
 * Why a group of database refs cannot be published atomically through this
 * remote (#31). Every reason is detected before the transaction's callback
 * runs (and checked again under the publication guards just before the
 * push); nothing was claimed, executed, staged or pushed.
 */
export type GitDbGroupTransportRequirement =
  /** The remote's repository cannot be verified (several URLs, fetch/push split, unreadable config). */
  | "unverifiedRepository"
  /** Participants do not resolve to one remote endpoint, or the endpoint is rewritten again. */
  | "endpoint"
  /** Not a local repository reached through Git's local (`file://` or path) transport: for example GitHub over HTTPS or SSH. */
  | "provider"
  /** The local endpoint is not a bare Git repository GitDB can inspect. */
  | "repository"
  /** The repository stores refs in the `files` backend, which commits a multi-ref transaction ref by ref. */
  | "refStorage"
  /** `receive.hideRefs`/`transfer.hideRefs` is set: stock receive-pack then applies the other updates of an atomic push. */
  | "hiddenRefs"
  /** `receive.procReceiveRefs` is set: a proc-receive hook updates refs outside the atomic transaction. */
  | "procReceive"
  /** The repository does not advertise atomic pushes (`receive.advertiseAtomic=false`). */
  | "atomicDisabled"
  /** The cache or the repository is shallow: receive-pack may then refuse single updates. */
  | "shallow"
  /** A participant ref is a symbolic ref on the remote, reachable or dangling (aliased updates are refused one by one, or update the undeclared referent). */
  | "symbolicRef"
  /** A nondefault `GIT_NAMESPACE` is set: receive-pack would write the participant refs under `refs/namespaces/` instead of the verified names. */
  | "namespace"
  /**
   * GitHub groups (opted in with `githubAtomicRefPrefix`): the endpoint is
   * not the exact, direct `https://github.com/<owner>/<repo>` URL configured
   * as the store's remote (SSH, credentials or another user part in the URL,
   * a remote name, an `insteadOf`/`pushInsteadOf` rewrite, a port, query or
   * extra path), or TLS verification is disabled for it.
   */
  | "githubEndpoint"
  /** GitHub groups: the participants (move destinations included) do not all share one valid `githubAtomicRefPrefix`. */
  | "githubRefPrefix"
  /**
   * GitHub groups: a participant ref is outside the group's
   * `githubAtomicRefPrefix`, longer than 255 UTF-8 bytes (GitHub's limit), or
   * equal to or nested with another participant ignoring case.
   */
  | "githubRefScope"
  /**
   * GitHub groups: a ref the group creates collides with a ref the server
   * advertises outside the group (one is a directory of the other), checked
   * right before the push; nothing was recorded or pushed.
   */
  | "refCollision"

/**
 * A cross-database transaction cannot be published atomically through this
 * remote, so it was refused before its callback ran: nothing was claimed,
 * executed, staged, recorded or pushed, and no participant is ever
 * published on its own instead. GitDB publishes a group only through a
 * transport whose all-or-nothing behavior it can establish for every update
 * (#31): Git's local transport to the same stock `git receive-pack`, on a
 * bare repository with reftable ref storage and none of the receive-pack
 * settings that apply part of an atomic push. Every other hosted provider is
 * refused, and GitHub too by default (#27 probes: GitHub applied part of an
 * atomic push that touched a hidden ref). GitHub is used only when every
 * store of the group opts in with the same `githubAtomicRefPrefix` (a
 * caller-owned `refs/gitdb-<slug>/` namespace) on the exact direct
 * `https://github.com/<owner>/<repo>` endpoint; its refusals carry the
 * `github*` and `refCollision` requirements.
 */
export class GitDbGroupTransportUnsupportedError extends GitDbRevisionWriteUnavailableError {
  readonly name: string = "GitDbGroupTransportUnsupportedError"

  constructor(
    message: string,
    readonly requirement: GitDbGroupTransportRequirement,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

/**
 * The atomic group publication was definitely refused as a whole for a
 * reason other than a stale lease (for example a server hook declined one
 * update): no participant ref was changed by it, nothing was retried and no
 * handle changed. `reasons` holds the receive-pack report per ref
 * (credential-free); retrying the same group fails the same way.
 */
export class GitDbGroupPublicationRejectedError extends GitDbStorageError {
  readonly name = "GitDbGroupPublicationRejectedError"

  constructor(
    message: string,
    readonly transactionId: string,
    readonly participants: readonly GitDbGroupParticipantAttempt[],
    /** The per-ref report of the refusal, by ref. */
    readonly reasons: Readonly<Record<string, string>>,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

/**
 * The atomic group publication has an unknown outcome: the push may have
 * applied every candidate or none (a certified transport never applies only
 * some), and the report that would tell which was lost, incomplete or
 * mixed. Nothing was installed or confirmed locally, nothing was retried,
 * and no non-commit is inferred from the remote's later tips. Do not run
 * the transaction again. With the native Git store the attempt is recorded
 * durably before the push (#32): its participant refs stay blocked on the
 * cache and `resolveGroupPublication({ transactionId })` settles the whole
 * group from verified evidence, also after a restart. This error carries
 * everything the resolution needs (group identity, repository, and the exact
 * ref, lease and candidate of every participant).
 */
export class GitDbGroupPublicationUncertainError extends GitDbStorageError {
  readonly name = "GitDbGroupPublicationUncertainError"

  constructor(
    message: string,
    readonly transactionId: string,
    /** The verified, credential-free key of the repository the push was sent to. */
    readonly repository: string,
    readonly participants: readonly GitDbGroupParticipantAttempt[],
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

/** Why a lifecycle-aware open or operation found no database (#39). */
export type GitDbDatabaseNotFoundReason =
  /** The database ref does not exist on the remote. */
  | "absent"
  /** The ref exists but holds no GitDB database under the prefix. */
  | "uninitialized"
  /** The cache had verified the database at a revision and the remote ref is now gone. */
  | "deleted"
  /** This handle (or its store) deleted or moved the database itself; it serves and writes nothing more. */
  | "retired"

/**
 * No database exists where a lifecycle-aware open or a lifecycle operation
 * needs one (#39). Nothing was created, initialized, staged or published:
 * a missing or deleted ref is never silently initialized through the
 * lifecycle-aware path. Creating a database there is an explicit operation
 * (`GitDb.create`).
 */
export class GitDbDatabaseNotFoundError extends GitDbStorageError {
  readonly name = "GitDbDatabaseNotFoundError"

  constructor(
    message: string,
    readonly ref: string,
    readonly reason: GitDbDatabaseNotFoundReason,
    /** For a handle retired by a move: the destination ref the database was moved to. */
    readonly movedTo: string | null = null,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

/**
 * An explicit creation (`GitDb.create`, #39) found a database already at
 * the ref. Nothing was written; open it instead.
 */
export class GitDbDatabaseExistsError extends GitDbStorageError {
  readonly name = "GitDbDatabaseExistsError"

  constructor(
    message: string,
    readonly ref: string,
    readonly revision: string | null,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

/**
 * The reader error categories of docs/structured-journal/SPEC.md §12.
 */
export type GitDbStructuredJournalErrorCategory =
  | "malformed"
  | "nonCanonical"
  | "unsupportedVersion"
  | "unknownOperation"
  | "sequence"
  | "integrity"
  | "digest"

/**
 * A database's journal format does not match what the handle was opened for
 * (#35, #36): a structured-journal store found a SQL-journal database
 * (`sqlJournal`: mixed history is unsupported; convert explicitly), stored
 * structured documents it cannot accept as a manifest (`malformed`), a
 * structured journal that structured replay refused (`invalidJournal`, with
 * the SPEC.md §12 `category`), or an operation on a structured database this
 * release does not implement (`structuredReplayUnavailable`). Nothing was
 * installed, initialized or written; a refresh that fails this way keeps the
 * previously installed state.
 */
export class GitDbJournalFormatError extends GitDbStorageError {
  readonly name = "GitDbJournalFormatError"

  constructor(
    message: string,
    readonly reason: "sqlJournal" | "structuredReplayUnavailable" | "malformed" | "invalidJournal",
    options?: ErrorOptions & {
      /** `invalidJournal` only: the SPEC.md §12 category of the rejection. */
      readonly category?: GitDbStructuredJournalErrorCategory
    },
  ) {
    super(message, options)
    this.category = options?.category ?? null
  }

  /** `invalidJournal`: the SPEC.md §12 category; `null` otherwise. */
  readonly category: GitDbStructuredJournalErrorCategory | null
}

/**
 * Why a migration (#37, `migrateSqlToStructured`, `migrateStructuredToSql`)
 * was refused before anything was published:
 *
 * - `unsupportedStore`: a store lacks pinned revisions, conditional
 *   publication or migration publication, or has the wrong journal format;
 * - `sameDatabase`: source and target are the same database (in-place
 *   conversion is never done);
 * - `sourceMissing`: the source revision holds no database;
 * - `unsupportedState`: the source state cannot be migrated exactly
 *   (outside the target format, a compacted SQL journal, a value or schema
 *   the target cannot reproduce);
 * - `verificationFailed`: the staged target did not replay to the source's
 *   logical state, or does not hold exactly the prepared documents.
 */
export type GitDbMigrationRefusal =
  | "unsupportedStore"
  | "sameDatabase"
  | "sourceMissing"
  | "unsupportedState"
  | "verificationFailed"

export class GitDbMigrationError extends GitDbStorageError {
  readonly name = "GitDbMigrationError"

  constructor(
    message: string,
    readonly reason: GitDbMigrationRefusal,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}
