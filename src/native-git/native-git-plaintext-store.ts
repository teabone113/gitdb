import { randomBytes } from "node:crypto"
import { mkdtemp, open, readdir, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  ConfigError,
  GitDbBatchOpenRetryError,
  GitDbDatabaseLayoutError,
  type GitDbDatabaseLayoutProblem,
  GitDbDatabaseNotFoundError,
  GitDbJournalFormatError,
  type GitDbObservedRevision,
  GitDbPublicationRejectedError,
  GitDbPublicationUncertainError,
  GitDbRevisionCacheMissError,
  GitDbRevisionConflictError,
  GitDbRevisionHistoryError,
  GitDbRevisionTargetError,
  GitDbRevisionWriteUnavailableError,
  GitDbStorageError,
  type GitDbStructuredJournalErrorCategory,
} from "../errors.js"
import {
  githubVisibleSnapshotEntries,
  readGitHubVisibleSnapshot,
} from "../github/github-visible-snapshot.js"
import type { GitDbDatabaseIdentity } from "../multi-ref/conflict.js"
import { GitDbEngine } from "../sql/engine.js"
import {
  assertCheckpointEquivalence,
  markCheckpointProven,
} from "../sql/revision-materialization.js"
import { decodeStoredText } from "../sql/structured/documents.js"
import {
  CHECKPOINT_HEAD_PATH,
  classifyManifest,
  StructuredFormatError,
  type StructuredManifest,
  segmentName,
  segmentPath,
} from "../sql/structured/format.js"
import { journalPosition } from "../sql/structured/journal.js"
import {
  type GitDbGroupParticipantStore,
  type GitDbLifecycleRequest,
  type GitDbLifecycleStage,
  GROUP_PARTICIPANT,
} from "../storage/group-participant.js"
import {
  parsePlaintextManifest,
  parsePlaintextMutation,
  parseRevisionManifest,
  parseVisibleSnapshotMetadata,
  parseVisibleTablePageIndex,
  parseVisibleTableRows,
  parseVisibleTableSchema,
  segmentIdForSequence,
  stringifyPlaintext,
} from "../storage/plaintext-codec.js"
import {
  assertDatabaseHistoryExtends,
  type GitDbRevisionHistoryView,
} from "../storage/revision-history.js"
import {
  type GitDbCommitBatch,
  type GitDbCommitResult,
  type GitDbMigrationProvenance,
  type GitDbPinnedRevision,
  type GitDbPinRevisionInput,
  type GitDbReadFilesOptions,
  type GitDbRevisionCandidate,
  type GitDbRevisionView,
  type GitDbStagedRevision,
  type GitDbStore,
  type GitDbStoreCapabilities,
  type GitDbStoreV2,
  type GitDbStructuredLayout,
  type GitDbStructuredPublication,
  type GitDbStructuredRevisionView,
  storeCapabilities,
} from "../storage/store.js"
import { DEFAULT_VISIBLE_SNAPSHOT_PAGE_SIZE_BYTES } from "../storage/visible-pages.js"
import {
  COMPACTED_SQL_MANIFEST_VERSION,
  type GitDbManifest,
  type PersistedMutation,
  type SegmentId,
  type VisibleDatabaseSnapshot,
} from "../types.js"
import { GitBlobBatchLimitError, readGitBlobs } from "./git-blob-batch.js"
import { runGit, runGitAllowFailure } from "./git-cli.js"
import { GitPlumbingWorker } from "./git-plumbing-worker.js"
import {
  type NativeGitIdentity,
  type NativeGitLockTimeouts,
  type ResolvedNativeGitLockTimeouts,
  redactCredentials,
  remoteIdentityKey,
  resolveCacheDir,
  resolveLockTimeouts,
  validateGitBinary,
  validateIdentity,
  validatePageSize,
  validatePrefix,
  validateRemote,
} from "./native-git-config.js"
import {
  canonicalGitHubEndpoint,
  directGitHubEndpoint,
  gitHubRefProblem,
  reachesGitHubEndpoint,
  validateGitHubAtomicRefPrefix,
} from "./native-git-github-atomic.js"
import {
  NativeGitGitHubTransport,
  type NativeGitGitHubTransportConfig,
  type NativeGitGitHubTransportStats,
  verifyRawCommitConnectivity,
} from "./native-git-github-transport.js"
import {
  acquireGroupFence,
  groupBlockRef,
  groupPendingError,
  NativeGitGroupJournal,
  type NativeGitPendingGroupPublication,
} from "./native-git-group-journal.js"
import { assertLifecycleRefReady, lifecycleFenceRef } from "./native-git-lifecycle-readiness.js"
import {
  advanceLocalRef,
  isAbsentRefDirectoryRace,
  isRefLockContention,
  isRefValueMismatch,
  lockRefAt,
  NativeGitLocalRefConflictError,
  NativeGitLocalStateCorruptError,
  NativeGitLocalStateMissingError,
  type NativeGitLocalStateMissingReason,
  NativeGitModeConflictError,
  NativeGitProviderRefusedError,
  NativeGitPublicationRejectedError,
  NativeGitPublicationUncertainError,
  NativeGitRefConflictError,
  NativeGitRemoteStateInvalidError,
  NativeGitReopenRequiredError,
  type NativeGitTreeEntry,
  pushWithLease,
  type RefLock,
  readCommitRef,
  readCommitRefs,
  updateRefsAtomically,
  writeCandidateCommit,
} from "./native-git-publication.js"
import {
  earliestViolation,
  type NativeGitCommittedEvidence,
  NativeGitExclusionRefusedError,
  type NativeGitExternalPendingPublication,
  type NativeGitExternalPublicationResolution,
  type NativeGitNotCommittedEvidence,
  type NativeGitOutcomeObservation,
  type NativeGitPendingPublication,
  type NativeGitPinnedEndpointBinding,
  type NativeGitPublicationOutcome,
  type NativeGitPublicationResolution,
  type NativeGitRecordedHistoryViolation,
  NativeGitRecoveryJournal,
  NativeGitRecoveryRecordError,
  type NativeGitResolveExternalPendingInput,
  type NativeGitResolvePendingInput,
  type NativeGitRevisionRefs,
  type NativeGitUnknownOutcomeReason,
  nativeGitRecoveryRefs,
  nativeGitRevisionRefs,
  parseExternalPendingPublication,
  pendingError,
  verifyCandidateCommitPayload,
} from "./native-git-recovery.js"
import { type NativeGitDatabaseRef, resolveDatabaseRef } from "./native-git-ref.js"
import {
  type NativeGitPinnedRemoteEndpoint,
  pinRemoteEndpoint,
  reachesRepositoryAt,
  requireRemoteRepository,
  unsupportedPushPolicy,
  verifyPinnedLocalRepository,
  verifyPinnedRemoteEndpoint,
  withPinnedTransport,
} from "./native-git-remote-identity.js"
import {
  type NativeGitSyncRefs,
  NativeGitSyncState,
  type NativeGitSyncStatus,
  nativeGitSyncRefs,
} from "./native-git-sync-state.js"
import {
  type NativeGitAdoption,
  type NativeGitFlushResult,
  type NativeGitSynchronizationPolicy,
  NativeGitSynchronizer,
  type NativeGitSyncResult,
  validateSynchronizationPolicy,
} from "./native-git-synchronizer.js"

export type { NativeGitIdentity, NativeGitLockTimeouts } from "./native-git-config.js"
export type {
  NativeGitGitHubTransportConfig,
  NativeGitGitHubTransportStats,
} from "./native-git-github-transport.js"
export {
  NativeGitLocalRefConflictError,
  NativeGitLocalStateCorruptError,
  NativeGitLocalStateMissingError,
  type NativeGitLocalStateMissingReason,
  NativeGitModeConflictError,
  type NativeGitProviderRefusalReason,
  NativeGitProviderRefusedError,
  NativeGitPublicationRejectedError,
  NativeGitPublicationUncertainError,
  NativeGitRefConflictError,
  NativeGitRemoteStateInvalidError,
  NativeGitReopenRequiredError,
} from "./native-git-publication.js"
export {
  type NativeGitCommittedEvidence,
  type NativeGitExternalPendingPublication,
  type NativeGitExternalPublicationResolution,
  type NativeGitNotCommittedEvidence,
  type NativeGitOutcomeObservation,
  type NativeGitPendingPublication,
  type NativeGitPublicationOutcome,
  type NativeGitPublicationResolution,
  type NativeGitPublicationTarget,
  type NativeGitRecordedHistoryViolation,
  NativeGitRecoveryRecordError,
  type NativeGitResolveExternalPendingInput,
  type NativeGitResolvePendingInput,
  type NativeGitUnknownOutcomeReason,
} from "./native-git-recovery.js"
export { validateDatabaseRef } from "./native-git-ref.js"
export type {
  NativeGitFlushResult,
  NativeGitPublication,
  NativeGitPublicationFailure,
  NativeGitSyncCycleEvent,
  NativeGitSynchronizationPolicy,
  NativeGitSyncResult,
} from "./native-git-synchronizer.js"

const DEFAULT_PREFIX = "gitdb/v1"
/** A page file name the visible snapshot layout writes (`visibleTablePages`). */
const CANONICAL_PAGE_NAME = /^\d{6,}\.json$/
const LOCAL_REF_NAMESPACE = "refs/gitdb/local"
/** Attempts to record a confirmed revision while other handles on the cache record theirs. */
const CONFIRM_ATTEMPTS = 20
/** How long to wait for another process to finish initializing a bare cache. */
const CACHE_INIT_WAIT_MS = 2_000
/** Age after which a bootstrap staging ref is treated as left by an interrupted process. */
const STAGING_REF_STALE_MS = 24 * 60 * 60 * 1000
/**
 * How often one store looks for stale staging refs of one kind (#41). A ref
 * becomes stale only after `STAGING_REF_STALE_MS`, so looking again on every
 * write or open of a long-lived handle only adds a Git process.
 */
const STAGING_REF_PRUNE_INTERVAL_MS = 10 * 60 * 1000
/**
 * The most file bytes `#prefetchFiles` keeps for one tree at any time (#41),
 * counted from the sizes Git declares for the actual blobs and including what
 * is already kept. A batch that would exceed it is refused before the next
 * blob is buffered, and those files are read one by one as before.
 */
const PREFETCH_RETAINED_BYTES = 1024 * 1024
/**
 * Git configuration for every command that writes local-first objects or the
 * local committed ref: loose objects and the ref are fsynced before Git reports
 * success (Git 2.36 or later; older Git ignores these keys).
 */
const DURABLE_WRITE_CONFIG = ["-c", "core.fsync=committed", "-c", "core.fsyncMethod=fsync"]
/**
 * How long a synchronous publication waits for a local-first commit's lock on
 * the local committed ref before it is rejected. Local commits are short ref
 * updates, so a brief wait lets a sync write proceed once they finish.
 */
const REF_LOCK_TIMEOUT_MS = 500
/**
 * A local-first ref update never waits for a lock held by another writer on
 * this cache (another handle's compare-and-swap, or a synchronous publication
 * guarding the ref for the length of its push): it is rejected immediately.
 */
const LOCAL_WRITE_CONFIG = [...DURABLE_WRITE_CONFIG, "-c", "core.filesRefLockTimeout=0"]

/**
 * - `sync` (default, Phase 1): every commit is pushed to the remote with a lease
 *   before it is acknowledged.
 * - `localFirst`: every commit is acknowledged once the local committed ref in
 *   the persistent bare cache has advanced to it. No network operation runs on
 *   the write or query path of an open database. Commits are not published;
 *   the remote-tracking ref keeps recording only the confirmed upstream revision.
 * - `remoteAuthoritative` (Phase 3): the remote is the only authority.
 *   `GitDb.open` pins one verified immutable remote revision and the handle
 *   serves exactly that revision until `refresh()` or one of its own writes
 *   is acknowledged; see `pinRevision`. Conditional initialization of a
 *   missing database (`GitDb.open({ initialize: "ifMissing" })`) and every
 *   SQL, CRUD and transaction write are staged on exactly the installed
 *   revision and published with one leased push (see `GitDbStagedRevision`),
 *   after the attempt is durably recorded for restart-safe recovery (see
 *   `readPendingPublication` and `resolvePendingPublication`). The legacy
 *   store methods (`readManifest`, `commitBatch`, ...) are refused.
 */
export type NativeGitPublicationMode = "sync" | "localFirst" | "remoteAuthoritative"

/**
 * What a `localFirst` open does when the cache has no local committed state
 * for this remote and branch. Whenever local state exists it is opened as is,
 * with no network operation, whatever this is set to.
 *
 * - `none` (default): fail with `NativeGitLocalStateMissingError`; no network.
 * - `remote`: fetch the branch once and start the local committed ref at that
 *   confirmed upstream revision. Fails if the remote is unreachable or has no
 *   such branch.
 * - `initialize`: start a new, empty local database with no network. Its
 *   upstream expectation stays absent (unverified), so a later publication may
 *   only create the remote branch, never replace an existing one.
 */
export type NativeGitLocalBootstrap = "none" | "remote" | "initialize"

/** The two revisions a local-first store keeps distinct. */
export type NativeGitRevisions = {
  /** Authoritative local committed tip (`localCommittedRef`); `null` before the first commit. */
  readonly local: string | null
  /**
   * Last upstream revision this cache confirmed for this remote and branch: by
   * fetch or push in `sync` mode, by the seeding fetch in `localFirst` mode.
   */
  readonly upstream: string | null
}

export type NativeGitPlaintextStoreConfig = {
  /** Persistent bare Git cache for this database ref. No working tree is created. */
  readonly cacheDir: string
  /**
   * Any URL `git fetch`/`git push` accept, such as `https://…`, `ssh://…`,
   * `file://…` or an scp-like address. Remote-helper `<transport>::<address>`
   * syntax and option-like values are rejected. Supply credentials through Git
   * credential helpers or SSH configuration rather than embedding them here.
   */
  readonly remote: string
  /** Database branch, published as `refs/heads/<branch>`. Defaults to `main`. */
  readonly branch?: string
  /**
   * The full Git ref of the database, instead of `branch`: a branch
   * (`refs/heads/<branch>`, exactly the same as configuring `branch`) or a
   * custom ref such as `refs/gitdb-data/<application key>` for one database
   * per workflow, task, project or record. It must be a valid, writable commit
   * ref: short names, Git's own and provider-managed namespaces (`refs/tags/`,
   * `refs/remotes/`, `refs/pull/`, ...), GitDB's `refs/gitdb/` bookkeeping and
   * option-like or pseudo-ref components are refused with `ConfigError` (see
   * `validateDatabaseRef`). A custom ref is fetched and published under its
   * own name and is never mapped to a branch; a provider that refuses to
   * store it fails the publication with `NativeGitProviderRefusedError`.
   * Configuring both `branch` and `ref` is allowed only when `ref` is
   * `refs/heads/<branch>`.
   */
  readonly ref?: string
  readonly gitBinary?: string
  /** Author and committer for published commits. Defaults to Git's own configuration. */
  readonly identity?: NativeGitIdentity
  readonly prefix?: string
  readonly visibleSnapshotPageSizeBytes?: number
  /**
   * Records per-fetch transfer diagnostics, retrieved with `fetchEvidence()`.
   * Off by default: ordinary reads run a single `git fetch` without pack tracing
   * or object counting. When on, Git copies each received pack to a temporary
   * file; only its header is read and its size is taken from the file system.
   */
  readonly transferDiagnostics?: boolean
  /**
   * Publication policy; defaults to `sync`. `localFirst` makes the cache
   * directory authoritative storage for unpublished commits on this ref; see
   * `NativeGitPublicationMode`.
   */
  readonly publication?: NativeGitPublicationMode
  /**
   * `localFirst` only: how to open a cache without local committed state; see
   * `NativeGitLocalBootstrap`. Defaults to `none`. `sync` publication always
   * reads the remote and rejects `remote` or `initialize`.
   */
  readonly bootstrap?: NativeGitLocalBootstrap
  /**
   * `localFirst` only: when local commits are published upstream; see
   * `NativeGitSynchronizationPolicy`. Defaults to `{ mode: "manual" }`, which
   * runs no network operation unless `flush()` or `sync()` is called.
   */
  readonly synchronization?: NativeGitSynchronizationPolicy
  /**
   * Journal format, opt-in (#35): `sql` (default) keeps SQL-text journals and
   * every existing behavior. `structured` makes this store a structured
   * mutation journal store (docs/structured-journal/SPEC.md,
   * `capabilities.structuredJournal`) in every publication mode: `GitDb`
   * records resolved effects, one canonical envelope per logical
   * transaction, published with the version 3 manifest (and any due
   * checkpoint and visible snapshot) in one commit or candidate. It creates
   * a structured database only on a prefix holding no file, opens an
   * existing one only while it is empty (replay is #36), and refuses SQL
   * databases and every SQL-journal method.
   */
  readonly journal?: "sql" | "structured"
  /**
   * Explicit opt-in to atomic cross-database groups (#31/#32/#39) on GitHub,
   * off by default (GitHub groups are then refused with requirement
   * `provider`). A caller-owned ref namespace `refs/gitdb-<slug>/`, optionally
   * scoped deeper (`refs/gitdb-<slug>/<scope>/`), lowercase and ending in `/`
   * (see `validateGitHubAtomicRefPrefix`). The store's `ref` must be under it.
   * A group is sent to GitHub only when the remote is the exact direct
   * `https://github.com/<owner>/<repo>` URL and every store of the group
   * (and every move destination) has exactly the same prefix; every ref the
   * group writes, deletes or creates must be under it, at most 255 bytes long
   * and not nested with another. Nothing else of the store changes, and
   * local transports ignore it. See docs/multi-ref/GITHUB-GROUPS.md.
   */
  readonly githubAtomicRefPrefix?: string
  /**
   * `remoteAuthoritative` only, opt-in (#62): called under the same-cache
   * publication lock, after verifying no local pending attempt or group block
   * exists and resolving the verified repository identity, and before recording
   * locally or pushing a single-ref publication attempt. Persist the versioned,
   * JSON-serializable record durably outside the cache so a fresh cache can
   * resolve the attempt with `resolvePendingPublication({ record })` if this
   * cache is lost mid-push. If this hook throws or rejects, the push is refused
   * with `GitDbStorageError` (preserving the thrown error as `cause`), nothing
   * is recorded locally as pending or settled, and nothing is pushed.
   */
  readonly persistPendingPublication?: (
    record: NativeGitExternalPendingPublication,
  ) => Promise<void> | void
  /**
   * `remoteAuthoritative` only, opt-in (#65): pooled Git smart HTTPS protocol
   * v2 read transport (`GET /info/refs` + `POST /git-upload-pack` `ls-refs`
   * and bounded `command=fetch` verified via `git index-pack --stdin --strict`)
   * for verified direct `https://github.com/<owner>/<repo>[.git]` remotes.
   * Single-ref publication always stays on native `git push --force-with-lease`.
   * Ordinary native and non-GitHub stores are unaffected.
   */
  readonly githubTransport?: NativeGitGitHubTransportConfig
  /**
   * Opt-in long-lived, idle-closing `git cat-file --batch` worker per store
   * (#65) to eliminate repeated `cat-file` subprocess spawns on reads and
   * candidate read-backs. Defaults to `true` when `githubTransport` is
   * configured, and `false` otherwise so ordinary stores preserve one-shot
   * `cat-file` invocation behavior.
   */
  readonly persistentPlumbing?: boolean
  /**
   * Opt-in URL-scoped `http.<url>.proactiveAuth=basic` on native Git network
   * commands (`push`, `fetch`) targeting a verified direct
   * `https://github.com/<owner>/<repo>[.git]` remote (#65). Uses the existing
   * Git credential helper without passing secrets in flags or logs, without
   * broad auth changes, and without relaxing redirect or TLS policies.
   * Defaults to `false`.
   */
  readonly proactiveAuth?: boolean
  /**
   * Shorthand per-lock wait (milliseconds) for every configurable publication
   * guard and fence lock (`authoritativeRefLockMs`, `groupFenceMs`,
   * `recoveryGuardMs`, `lifecycleFenceMs`). Defaults to `60_000`. `0` performs
   * one immediate attempt without waiting. Overridden by individual fields in
   * `lockTimeouts`. Does not change the `sync` mode 500 ms guard or
   * non-waiting `localFirst` commits.
   */
  readonly lockTimeoutMs?: number
  /**
   * Per-lock wait overrides (milliseconds) for publication guards and fences;
   * each set field overrides `lockTimeoutMs`, then the 60,000 ms default.
   * Snapshotted at store construction (and inherited by a lifecycle move's
   * destination store).
   */
  readonly lockTimeouts?: NativeGitLockTimeouts
}

/** Git object transfer observed for one `git fetch` into the persistent bare cache. */
export type NativeGitFetchEvidence = {
  readonly cachedObjectsAfter: number
  readonly cachedObjectsBefore: number
  readonly commit: string | null
  readonly previousCommit: string | null
  /** Objects in the pack received over the transport; zero when the ref was current. */
  readonly receivedObjects: number
  /** Size of that pack as transferred, before thin-pack completion in the cache. */
  readonly receivedPackBytes: number
}

/**
 * One store's part in a batched fetch (#28), prepared by the store itself
 * before any network operation: the private ref the batch fetches the
 * store's own database ref into, and the local state an ordinary open reads
 * before its own fetch (the confirmed history of a remote-authoritative
 * store, the local committed ref of a sync store). `found` is set once the
 * batch fetch completed: `true` when the ref was fetched into `destination`,
 * `false` when the remote verifiably had no such ref.
 */
type BatchPrefetch = {
  readonly destination: string
  readonly confirmed?: PinnedHistoryView | null
  readonly local?: string | null
  found?: boolean
}

/**
 * What a remote-authoritative or sync store needs from a batched fetch (#28).
 * `fetch: false` means the store's open runs no network operation at all (a
 * publication attempt was pending at the check: the open serves the last
 * confirmed view while it stays pending, and fails with
 * `GitDbBatchOpenRetryError` if it settled first, never fetching alone).
 * `pending` describes only the check; what the open installed is reported
 * by `NativeGitBatchAccess.pinnedPending`.
 */
export type NativeGitBatchFetchTarget =
  | {
      readonly fetch: true
      /** The private ref the store will read its fetched revision from. */
      readonly destination: string
      /** `+<database ref>:<destination>`. */
      readonly refspec: string
      /** Where the store's stale staging refs live (cleaned by the batch). */
      readonly stagingNamespace: string
      /** No attempt was pending at the check. */
      readonly pending: false
    }
  | { readonly fetch: false; readonly pending: boolean }

/**
 * Module-internal access for the batch opener (`native-git-multi-ref.ts`).
 * It is not exported from the package entry point. The only revision a store
 * accepts through it is one fetched into a private ref the store named
 * itself, for its own database ref and remote; it never takes a revision
 * identifier from the caller, so no arbitrary revision can be injected, and
 * the fetched revision goes through exactly the object type, history and
 * database checks of an ordinary open.
 */
export type NativeGitBatchAccess = {
  /** Runs the pre-network steps of an open and names the private fetch destination. */
  prepare(store: NativeGitPlaintextStore): Promise<NativeGitBatchFetchTarget>
  /** Records the batch fetch outcome for the prepared destination. */
  fetched(store: NativeGitPlaintextStore, found: boolean): void
  /** Creates or verifies the store's cache, as its first operation would. */
  ensureCache(store: NativeGitPlaintextStore): Promise<void>
  /** Another store of the batch on the same cache is verifying it. */
  cacheReady(store: NativeGitPlaintextStore, ready: Promise<void>): void
  /**
   * `sync` and `localFirst`: pins the revision the open will use (consuming
   * a prepared batch fetch) and returns its manifest; the store's next
   * `readManifest()` returns the same pinned state instead of reading again.
   */
  preload(store: NativeGitPlaintextStore): Promise<GitDbManifest | null>
  /** The commit the opened handle pinned (`sync` and `localFirst`), `null` when absent. */
  pinnedCommit(store: NativeGitPlaintextStore): string | null
  /**
   * Remote-authoritative: whether the store's last installed pin is a
   * pending view (an attempt was pending when it was pinned).
   */
  pinnedPending(store: NativeGitPlaintextStore): boolean
}

let batchAccess: NativeGitBatchAccess | undefined

/** A cross-database participant candidate this store staged (#30), as the group publisher (#31) sees it. */
export type NativeGitGroupCandidate = {
  readonly store: NativeGitPlaintextStore
  readonly transactionId: string
  /** The exact base the candidate was staged on (`null`: the absent ref). */
  readonly base: string | null
  /** The candidate commit. */
  readonly commit: string
  /** Marks the candidate offered to a push; a second offer (or a later `publish()`) is refused. */
  offer(): void
  /**
   * After the group push was acknowledged: the published pin of the
   * candidate (served from the staged view, no network operation), which the
   * staging seam verifies and installs; the candidate stays held until it is
   * confirmed or released.
   */
  acknowledge(): GitDbPinnedRevision
}

const groupCandidates = new WeakMap<GitDbStagedRevision, NativeGitGroupCandidate>()

/**
 * A lifecycle participant this store staged (#39), as the group publisher
 * sees it: the exact lease of the source ref and, for a move, the
 * destination (an internal store of the same cache, remote, prefix and
 * publication on the destination ref, whose publication guard, fence and
 * readiness the publisher takes like any participant's) and the revision it
 * is created at.
 */
export type NativeGitLifecycleEntry = {
  readonly store: NativeGitPlaintextStore
  readonly transactionId: string
  readonly operation: "delete" | "move"
  /** The source ref's exact expected revision (the lease of its deletion). */
  readonly base: string
  readonly destination: {
    readonly store: NativeGitPlaintextStore
    readonly ref: string
    /** `base` itself, or the staged candidate (whose only parent is `base`). */
    readonly revision: string
    /** The staged group candidate published at the destination; `null`: no writes. */
    readonly staged: NativeGitGroupCandidate | null
  } | null
  /** Marks the operation offered to a push; a second offer is refused. */
  offer(): void
  /** After the group push was acknowledged: retires the source store (it serves and writes nothing more). */
  acknowledge(): void
}

const lifecycleEntries = new WeakMap<GitDbLifecycleStage, NativeGitLifecycleEntry>()

/**
 * Module-internal access for the atomic group publisher
 * (`native-git-group-publication.ts`). Not exported from the package entry
 * points. It hands out only what a store already decided: its own target,
 * its own staged group candidates, and its own same-cache publication guard.
 */
export type NativeGitGroupAccess = {
  /** Where and how the store's Git runs: its cache, configured remote and Git binary. */
  target(store: NativeGitPlaintextStore): {
    readonly cacheDir: string
    readonly remote: string
    readonly gitBinary: string
    readonly ref: string
    readonly prefix: string
    /** The credential-free key of the configured remote spelling (the cache bookkeeping key). */
    readonly remoteKey: string
    /** The store's GitHub group namespace (`githubAtomicRefPrefix`); `null` when it did not opt in. */
    readonly githubAtomicRefPrefix: string | null
    /** Validated, snapshotted per-lock wait settings of this store. */
    readonly lockTimeouts: ResolvedNativeGitLockTimeouts
  }
  /** The staged group candidate `staged` of `store`; throws for anything else. */
  candidate(store: NativeGitPlaintextStore, staged: GitDbStagedRevision): NativeGitGroupCandidate
  /** Acquires the store's same-cache publication guard for a push from `base` (see `#whileLocalRefPublished`). */
  guard(store: NativeGitPlaintextStore, base: string | null): Promise<RefLock>
  /** The participant readiness check (#30), run again while the guard is held. */
  assertReady(store: NativeGitPlaintextStore): Promise<void>
  /** The staged lifecycle operation `stage` of `store` (#39); throws for anything else. */
  lifecycle(store: NativeGitPlaintextStore, stage: GitDbLifecycleStage): NativeGitLifecycleEntry
}

let groupAccess: NativeGitGroupAccess | undefined

/** @internal See `NativeGitGroupAccess`. */
export function nativeGitGroupAccess(): NativeGitGroupAccess {
  if (groupAccess === undefined) {
    throw new GitDbStorageError("native Git group access is not initialized")
  }
  return groupAccess
}

/** @internal See `NativeGitBatchAccess`. */
export function nativeGitBatchAccess(): NativeGitBatchAccess {
  if (batchAccess === undefined) {
    throw new GitDbStorageError("native Git batch access is not initialized")
  }
  return batchAccess
}

type PinnedTree = {
  readonly blobs: ReadonlyMap<string, string>
  readonly commit: string
  /** A remote revision being validated before adoption, not local committed state. */
  readonly fetched?: true
}

/**
 * Node-only plaintext GitDB store on a single Git ref, using native Git.
 *
 * It fetches the database ref into a persistent bare cache and reads and writes
 * the same manifest, journal and visible snapshot layout as
 * `GitHubPlaintextStore`. Each publication builds one commit on the exact ref
 * commit this store last read or published, preserves every unrelated tree
 * entry, and pushes it only if the remote ref still points at that commit.
 * Rejected or uncertain pushes are surfaced, never retried or forced.
 *
 * Phase 1 supports one active writer per database ref.
 *
 * With `publication: "localFirst"` the store reads and commits the local
 * committed ref instead. Manifest, journal segments and any due visible
 * snapshot are staged into one candidate commit on the pinned local tip, and
 * the ref is advanced with a compare-and-swap on that tip before the commit is
 * acknowledged. A handle whose pinned tip is stale (another handle on the same
 * cache committed first) is rejected with `NativeGitLocalRefConflictError`.
 * Reopening uses the local committed ref with no network operation; a cache
 * without one is bootstrapped from the remote or initialized empty only when
 * `bootstrap` asks for it.
 */
/**
 * What keeps an authority from installing or confirming a new revision (see
 * `#unresolvedHere`). `expectedRevision` is the base the attempt or group was
 * built on when it is this authority's own verified state, `undefined` when
 * the blocking group belongs to another repository or prefix (never served).
 */
type Unresolved = {
  /** Resolved only when a pending view needs it (a local check, no network). */
  expectedRevision(): Promise<string | null | undefined>
  refusal(detail: string): Error
}

export class NativeGitPlaintextStore implements GitDbStoreV2 {
  readonly capabilities: GitDbStoreCapabilities
  readonly #mode: NativeGitPublicationMode
  readonly #bootstrap: NativeGitLocalBootstrap
  readonly #databaseRef: NativeGitDatabaseRef
  /** How messages name the database ref: the branch name, or the full custom ref. */
  readonly #branch: string
  readonly #cacheDir: string
  readonly #commitEnv: NodeJS.ProcessEnv
  readonly #gitBinary: string
  readonly #pageSizeBytes: number
  readonly #prefix: string
  readonly #remote: string
  readonly #remoteKey: string
  /** The GitHub group namespace this store opted in to (`null`: GitHub groups are refused). */
  readonly #githubAtomicRefPrefix: string | null
  readonly #fetches: NativeGitFetchEvidence[] | null
  readonly #syncRefs: NativeGitSyncRefs
  readonly #revisionRefs: NativeGitRevisionRefs
  readonly #recovery: NativeGitRecoveryJournal
  /** The cache's cross-database group journal (#32) and this ref's block in it. */
  readonly #groups: NativeGitGroupJournal
  readonly #groupBlock: string
  readonly #syncState: NativeGitSyncState
  readonly #synchronizer: NativeGitSynchronizer | null
  /** Set once `sync()` adopted a remote revision through this store; it then refuses reads and writes. */
  #retired: { readonly from: string | null; readonly to: string } | undefined
  #cacheReady: Promise<void> | undefined
  #pinned: PinnedTree | null | undefined
  #publications: Promise<unknown> = Promise.resolve()
  #modeChecked = false
  /** A batched fetch prepared for this store's open (#28); consumed by its first fetch. */
  #batchPrefetch: BatchPrefetch | undefined
  /** Set by a batched open's `preload`: the next `readManifest` serves the pinned state. */
  #preloaded = false
  /**
   * A batched open's pre-network check saw a pending attempt and fetched
   * nothing for this store; consumed by its first pin (#28).
   */
  #batchPendingAtCheck = false
  /** Whether the last pin served a pending view (remote-authoritative). */
  #pinnedPending = false
  /**
   * Set once a lifecycle operation of this store (#39) was acknowledged: its
   * database ref was deleted or moved away. Every pin, stage, publication
   * guard and lifecycle request is refused from then on, so a stale store
   * never writes or recreates the ref.
   */
  #lifecycleRetired: GitDbDatabaseNotFoundError | undefined
  /** What a lifecycle move's destination store is built from (#39). */
  readonly #siblingConfig: NativeGitPlaintextStoreConfig
  /** Validated, snapshotted per-lock wait settings (#67). */
  readonly #lockTimeouts: ResolvedNativeGitLockTimeouts
  /** Opted in to structured journals (`journal: "structured"`, #35). */
  readonly #structuredJournal: boolean
  /** Opt-in external pending-publication persistence hook (`remoteAuthoritative`, #62). */
  readonly #persistPendingPublication:
    | ((record: NativeGitExternalPendingPublication) => Promise<void> | void)
    | null
  /** Files `#prefetchFiles` read for a tree, each taken once by `#readNullable` (#41). */
  readonly #treeFiles = new WeakMap<PinnedTree, Map<string, Buffer>>()
  readonly #prefetchingTrees = new WeakSet<PinnedTree>()
  /** When this store last pruned each staging namespace (#41). */
  readonly #stagingPrunedAt = new Map<string, number>()
  /** Opt-in pooled Git smart HTTPS v2 read transport (`remoteAuthoritative`, #65). */
  readonly #githubTransport: NativeGitGitHubTransport | null
  /** Long-lived lazy `git cat-file --batch` worker for this bare cache (#65), when opted in. */
  readonly #plumbing: GitPlumbingWorker | null
  /** Opt-in URL-scoped `http.<url>.proactiveAuth=basic` for verified direct GitHub remotes (#65). */
  readonly #proactiveAuth: boolean

  static {
    groupAccess = {
      assertReady: async (store) => await store.#assertGroupReady(),
      candidate: (store, staged) => {
        const entry = groupCandidates.get(staged)
        if (entry === undefined || entry.store !== store) {
          throw new GitDbStorageError(
            `native Git group publication was offered a candidate that ${store.#branch} did not stage as a cross-database participant; nothing was published`,
          )
        }
        return entry
      },
      guard: async (store, base) => {
        store.#requireAuthoritative("a cross-database group publication")
        store.#assertNotLifecycleRetired()
        return await store.#acquirePublicationGuard(base)
      },
      lifecycle: (store, stage) => {
        const entry = lifecycleEntries.get(stage)
        if (entry === undefined || entry.store !== store) {
          throw new GitDbStorageError(
            `native Git group publication was offered a lifecycle operation that ${store.#branch} did not stage; nothing was published`,
          )
        }
        return entry
      },
      target: (store) => ({
        cacheDir: store.#cacheDir,
        gitBinary: store.#gitBinary,
        githubAtomicRefPrefix: store.#githubAtomicRefPrefix,
        lockTimeouts: store.#lockTimeouts,
        prefix: store.#prefix,
        ref: store.#databaseRef.ref,
        remote: store.#remote,
        remoteKey: store.#remoteKey,
      }),
    }
    batchAccess = {
      cacheReady: (store, ready) => {
        store.#cacheReady ??= ready
      },
      ensureCache: async (store) => await store.#ensureCache(),
      fetched: (store, found) => {
        if (store.#batchPrefetch === undefined) {
          throw new GitDbStorageError("native Git batch fetch outcome for an unprepared store")
        }
        store.#batchPrefetch.found = found
      },
      pinnedCommit: (store) => store.#pinned?.commit ?? null,
      pinnedPending: (store) => store.#pinnedPending,
      preload: async (store) => {
        store.#refuseSqlJournal("a batched open")
        const manifest = await store.#manifestAt(await store.#load())
        store.#preloaded = true
        return manifest
      },
      prepare: async (store) => await store.#prepareBatchFetch(),
    }
  }

  constructor(config: NativeGitPlaintextStoreConfig) {
    this.#databaseRef = resolveDatabaseRef({ branch: config.branch, ref: config.ref })
    this.#lockTimeouts = resolveLockTimeouts({
      lockTimeoutMs: config.lockTimeoutMs,
      lockTimeouts: config.lockTimeouts,
    })
    this.#siblingConfig = Object.freeze({
      cacheDir: config.cacheDir,
      ...(config.gitBinary === undefined ? {} : { gitBinary: config.gitBinary }),
      ...(config.githubAtomicRefPrefix === undefined
        ? {}
        : { githubAtomicRefPrefix: config.githubAtomicRefPrefix }),
      ...(config.identity === undefined ? {} : { identity: { ...config.identity } }),
      lockTimeouts: this.#lockTimeouts,
      ...(config.prefix === undefined ? {} : { prefix: config.prefix }),
      ...(config.visibleSnapshotPageSizeBytes === undefined
        ? {}
        : { visibleSnapshotPageSizeBytes: config.visibleSnapshotPageSizeBytes }),
      publication: "remoteAuthoritative",
      remote: config.remote,
    })
    this.#branch = this.#databaseRef.label
    this.#cacheDir = resolveCacheDir(config.cacheDir)
    this.#gitBinary = validateGitBinary(config.gitBinary ?? "git")
    this.#prefix = validatePrefix(config.prefix ?? DEFAULT_PREFIX)
    this.#remote = validateRemote(config.remote)
    this.#remoteKey = remoteIdentityKey(this.#remote)
    this.#githubAtomicRefPrefix =
      config.githubAtomicRefPrefix === undefined
        ? null
        : validateGitHubAtomicRefPrefix(config.githubAtomicRefPrefix)
    if (this.#githubAtomicRefPrefix !== null) {
      const problem = gitHubRefProblem(this.#githubAtomicRefPrefix, this.#databaseRef.ref)
      if (problem !== null) {
        throw new ConfigError(
          `native Git ref ${JSON.stringify(this.#databaseRef.ref)} cannot be used with githubAtomicRefPrefix ${JSON.stringify(this.#githubAtomicRefPrefix)}: ${problem}`,
        )
      }
    }
    this.#syncRefs = nativeGitSyncRefs(this.#remoteKey, this.#databaseRef)
    this.#syncState = new NativeGitSyncState({
      cacheDir: this.#cacheDir,
      databaseRef: this.#databaseRef,
      gitBinary: this.#gitBinary,
      ready: () => this.#ensureCache(),
      remoteKey: this.#remoteKey,
    })
    this.#pageSizeBytes = validatePageSize(
      config.visibleSnapshotPageSizeBytes ?? DEFAULT_VISIBLE_SNAPSHOT_PAGE_SIZE_BYTES,
    )
    this.#commitEnv = identityEnv(config.identity)
    this.#fetches = config.transferDiagnostics === true ? [] : null
    this.#mode = validatePublicationMode(config.publication ?? "sync")
    this.#structuredJournal = validateJournal(config.journal ?? "sql") === "structured"
    this.#bootstrap = validateBootstrap(config.bootstrap ?? "none", this.#mode)
    if (config.synchronization !== undefined && this.#mode !== "localFirst") {
      throw new ConfigError(
        'native Git synchronization applies only to publication "localFirst"; sync publication pushes every commit',
      )
    }
    if (config.persistPendingPublication !== undefined) {
      if (this.#mode !== "remoteAuthoritative") {
        throw new ConfigError(
          'native Git persistPendingPublication applies only to publication "remoteAuthoritative"',
        )
      }
      if (typeof config.persistPendingPublication !== "function") {
        throw new ConfigError("native Git persistPendingPublication must be a function")
      }
    }
    this.#persistPendingPublication = config.persistPendingPublication ?? null
    if (config.githubTransport !== undefined) {
      if (this.#mode !== "remoteAuthoritative") {
        throw new ConfigError(
          'native Git githubTransport applies only to publication "remoteAuthoritative"',
        )
      }
      this.#githubTransport = new NativeGitGitHubTransport({
        cacheDir: this.#cacheDir,
        config: config.githubTransport,
        gitBinary: this.#gitBinary,
        ref: this.#databaseRef.ref,
        remote: this.#remote,
      })
    } else {
      this.#githubTransport = null
    }
    const usePlumbing = config.persistentPlumbing ?? this.#githubTransport !== null
    this.#plumbing = usePlumbing
      ? new GitPlumbingWorker({
          gitBinary: this.#gitBinary,
          gitDir: this.#cacheDir,
        })
      : null
    this.#proactiveAuth = config.proactiveAuth ?? false
    this.#synchronizer =
      this.#mode === "localFirst"
        ? new NativeGitSynchronizer(
            this.#synchronizerHost(),
            validateSynchronizationPolicy(config.synchronization ?? { mode: "manual" }),
          )
        : null
    this.#revisionRefs = nativeGitRevisionRefs(this.#remoteKey, this.#prefix, this.#databaseRef)
    this.#groups = new NativeGitGroupJournal({
      cacheDir: this.#cacheDir,
      gitBinary: this.#gitBinary,
    })
    this.#groupBlock = groupBlockRef(this.#databaseRef.ref)
    this.#recovery = new NativeGitRecoveryJournal({
      blockedBy: [this.#groupBlock],
      cacheDir: this.#cacheDir,
      gitBinary: this.#gitBinary,
      refs: nativeGitRecoveryRefs(this.#revisionRefs.root, this.#databaseRef),
      target: {
        branch: this.#databaseRef.label,
        prefix: this.#prefix,
        ref: this.#databaseRef.ref,
        remoteKey: this.#remoteKey,
      },
    })
    const structured = this.#structuredJournal ? { structuredJournal: true } : {}
    this.capabilities =
      this.#mode === "localFirst"
        ? storeCapabilities({
            ...structured,
            atomicLocal: true,
            atomicVisibleSnapshots: true,
            remote: true,
            treeCommits: true,
            visibleSnapshots: true,
          })
        : this.#mode === "remoteAuthoritative"
          ? storeCapabilities({
              ...structured,
              atomicVisibleSnapshots: true,
              compaction: !this.#structuredJournal,
              conditionalPublication: true,
              migrationPublication: true,
              pinnedRevisions: true,
              remote: true,
              treeCommits: true,
              visibleSnapshots: true,
            })
          : storeCapabilities({
              ...structured,
              remote: true,
              treeCommits: true,
              visibleSnapshots: true,
            })
  }

  get publication(): NativeGitPublicationMode {
    return this.#mode
  }

  /** The full remote ref this store reads and publishes, such as `refs/heads/main`. */
  get ref(): string {
    return this.#databaseRef.ref
  }

  /**
   * The exact database this store serves: the credential-free key of the one
   * repository its cache's Git fetches from and pushes to for its remote
   * (after named-remote resolution and `insteadOf`/`pushInsteadOf`
   * rewriting), its full ref and its prefix. Resolved again on every call from
   * the cache's current Git configuration, locally and without any network
   * operation; a `ConfigError` when that repository cannot be verified
   * (several URLs, a fetch/push split, unreadable configuration).
   *
   * This key is not the cache bookkeeping key (which stays the key of the
   * configured remote spelling): two caches using the same remote alias for
   * different repositories get different identities.
   */
  async resolveDatabaseIdentity(): Promise<GitDbDatabaseIdentity> {
    await this.#ensureCache()
    const repository = await requireRemoteRepository(
      { cacheDir: this.#cacheDir, gitBinary: this.#gitBinary, remote: this.#remote },
      `native Git database ${this.#branch} (prefix ${this.#prefix})`,
    )
    return { prefix: this.#prefix, ref: this.#databaseRef.ref, repository }
  }

  /** The database prefix inside the ref's tree. */
  get prefix(): string {
    return this.#prefix
  }

  /**
   * Diagnostics for the opt-in pooled GitHub smart HTTPS reader (#65), or `null`
   * when `githubTransport` was not configured.
   */
  githubTransportStats(): NativeGitGitHubTransportStats | null {
    return this.#githubTransport?.stats() ?? null
  }

  /**
   * Releases long-lived local Git plumbing helper processes held by this store.
   * Safe to call multiple times; any subsequent operation lazily respawns as needed.
   */
  close(): void {
    this.#plumbing?.close()
  }

  /**
   * Cross-database transactions (#30): this store's identity as a possible
   * participant (see `GitDbGroupParticipantStore`). Module-internal.
   */
  [GROUP_PARTICIPANT](): GitDbGroupParticipantStore {
    return {
      assertReady: async () => await this.#assertGroupReady(),
      cache: this.#cacheDir,
      prefix: this.#prefix,
      publication: this.#mode,
      ref: this.#databaseRef.ref,
      repository: this.#remoteKey,
      stageLifecycle: async (request) => await this.#stageLifecycle(request),
    }
  }

  /**
   * Stages a lifecycle participant (#39) for the group publication of
   * `request.transactionId`: the leased deletion of this ref at exactly
   * `request.base`, or its move to a validated destination ref of the same
   * cache, remote and prefix, created there at `base` itself or at this
   * store's own staged group candidate of the same transaction (whose only
   * parent is `base`, checked again by the publisher). Local only: nothing
   * is fetched, written or published here; the destination's readiness and
   * guards are checked by the publisher under every participant's guard.
   */
  async #stageLifecycle(request: GitDbLifecycleRequest): Promise<GitDbLifecycleStage> {
    this.#requireAuthoritative("a lifecycle operation")
    this.#assertNotLifecycleRetired()
    const refuse = (reason: string) =>
      new GitDbStorageError(
        `native Git cannot stage the ${request.operation} of ${this.#branch}: ${reason}; nothing was staged or published`,
      )
    if (
      typeof request.transactionId !== "string" ||
      !/^[0-9a-f]{32}$/.test(request.transactionId)
    ) {
      throw refuse("its transaction id must be 32 lowercase hexadecimal characters")
    }
    if (typeof request.base !== "string" || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(request.base)) {
      throw refuse("it needs the exact revision the ref holds")
    }
    let destination: NativeGitLifecycleEntry["destination"] = null
    const cache = { cacheDir: this.#cacheDir, gitBinary: this.#gitBinary }
    const notStaged =
      "a lifecycle operation cannot delete or move a ref with such work; nothing was staged or published"
    if (request.operation === "move") {
      const target = resolveDatabaseRef({ ref: request.destination })
      if (target.ref === this.#databaseRef.ref) {
        throw new ConfigError(
          `a move of ${this.#databaseRef.ref} needs a different destination ref; nothing was staged or published`,
        )
      }
      // Early refusal; checked again under every guard and fence by the publisher.
      await assertLifecycleRefReady(cache, this.#databaseRef.ref, notStaged)
      await assertLifecycleRefReady(
        cache,
        target.ref,
        "a lifecycle move cannot create a destination ref with such work; nothing was staged or published",
      )
      let staged: NativeGitGroupCandidate | null = null
      if (request.staged !== null) {
        staged = groupCandidates.get(request.staged) ?? null
        if (
          staged === null ||
          staged.store !== this ||
          staged.transactionId !== request.transactionId ||
          staged.base !== request.base
        ) {
          throw refuse(
            "its staged writes are not this store's group candidate of this transaction on that base",
          )
        }
      }
      destination = {
        ref: target.ref,
        revision: staged?.commit ?? request.base,
        staged,
        store: new NativeGitPlaintextStore({ ...this.#siblingConfig, ref: target.ref }),
      }
    } else if ((request as { staged?: unknown }).staged !== undefined) {
      throw refuse("a deleted database is not written")
    } else {
      await assertLifecycleRefReady(cache, this.#databaseRef.ref, notStaged)
    }
    let offered = false
    const operation = request.operation
    const entry: NativeGitLifecycleEntry = {
      acknowledge: () => {
        this.#lifecycleRetired = new GitDbDatabaseNotFoundError(
          operation === "delete"
            ? `native Git database ${this.#databaseRef.ref} (prefix ${this.#prefix}) was deleted by cross-database transaction ${request.transactionId}; this store is retired and pins, writes and synchronizes nothing more`
            : `native Git database ${this.#databaseRef.ref} (prefix ${this.#prefix}) was moved to ${destination?.ref} by cross-database transaction ${request.transactionId}; this store is retired and pins, writes and synchronizes nothing more`,
          this.#databaseRef.ref,
          "retired",
          destination?.ref ?? null,
        )
      },
      base: request.base,
      destination,
      offer: () => {
        if (offered) {
          throw new GitDbStorageError(
            `native Git ${operation} of ${this.#branch} in cross-database transaction ${request.transactionId} was already offered for publication; it is never retried`,
          )
        }
        offered = true
        destination?.staged?.offer()
      },
      operation,
      store: this,
      transactionId: request.transactionId,
    }
    const stage: GitDbLifecycleStage = Object.freeze({
      destination: destination?.ref ?? null,
      destinationRevision: destination?.revision ?? null,
      operation,
    })
    lifecycleEntries.set(stage, entry)
    return stage
  }

  /** Refuses any use of a store whose own lifecycle operation was acknowledged (#39). */
  #assertNotLifecycleRetired(): void {
    if (this.#lifecycleRetired !== undefined) throw this.#lifecycleRetired
  }

  /**
   * A group participant must not have unpublished or unresolved local-first
   * work, nor an unresolved remote-authoritative publication attempt, on its
   * authority. Durable local state only; no network operation.
   */
  async #assertGroupReady(): Promise<void> {
    this.#requireAuthoritative("a cross-database transaction")
    this.#assertNotLifecycleRetired()
    await this.#ensureCache()
    // One subprocess in the common case: no local-first state and no
    // pending attempt for this authority at all.
    const listed = (
      await this.#git([
        "for-each-ref",
        "--format=%(refname)",
        this.#syncRefs.local,
        this.#syncRefs.inFlight,
        this.#recovery.refs.pending,
        this.#groupBlock,
      ])
    ).stdout
      .toString("utf8")
      .trim()
    if (listed === "") return
    await this.#assertNoGroupBlock(
      "a cross-database transaction cannot stage a participant whose ref belongs to an unresolved group; nothing was staged or published",
    )
    await this.#assertNoUnpublishedLocalFirstWork()
    const pending = await this.#recovery.readPending()
    if (pending !== null) {
      throw pendingError(
        pending,
        "a cross-database transaction cannot stage a participant with an unresolved attempt; nothing was staged or published",
      )
    }
  }

  /**
   * The cache ref holding the authoritative local committed state for this
   * remote and branch: `refs/gitdb/local/<remote key>/heads/<branch>`. The key
   * is a hash of the remote with any URL credentials removed, so caches shared
   * by several remotes keep each remote's unpublished commits apart and no
   * credential is stored in the cache.
   */
  get localCommittedRef(): string {
    return this.#syncRefs.local
  }

  /**
   * Durable synchronization state of this local-first remote and branch: the
   * publication attempt primitives the synchronization layer builds on. Runs
   * no network operation. Only available with `publication: "localFirst"`.
   */
  get syncState(): NativeGitSyncState {
    if (this.#mode !== "localFirst") {
      throw new ConfigError('native Git synchronization state requires publication "localFirst"')
    }
    return this.#syncState
  }

  /**
   * Local revision, last confirmed published revision, pending and in-flight
   * work and the last synchronization error, read from durable local state
   * only. Never uses the network. Only available with `publication: "localFirst"`.
   */
  async readSyncStatus(): Promise<NativeGitSyncStatus> {
    return await this.syncState.readStatus()
  }

  /**
   * Publishes local commits until the local committed tip read at invocation
   * is in the confirmed upstream history, and resolves once the remote has
   * acknowledged it and the confirmation is recorded. Never throws for a
   * publication outcome: a failed, rejected or indeterminate publication is
   * returned with its retained attempt. Commits made after invocation are not
   * covered; they may be published by the same push or stay pending. Only
   * available with `publication: "localFirst"`.
   */
  async flush(): Promise<NativeGitFlushResult> {
    return await this.#requireSynchronizer().flush()
  }

  /**
   * Publishes pending work as `flush()` does; when nothing is pending, fetches
   * the remote ref into a private staging ref and adopts it if it is an
   * append-only advance of the confirmed upstream and the inspected clean
   * local state is still current. After an adoption this store refuses
   * further reads and writes (`NativeGitReopenRequiredError`): open a new
   * store and database. Divergence is reported, never resolved. Only
   * available with `publication: "localFirst"`.
   */
  async sync(): Promise<NativeGitSyncResult> {
    return await this.#requireSynchronizer().sync()
  }

  /**
   * Stops automatic background publication of this store and waits for a
   * cycle in flight to finish. Pending commits and any unresolved attempt
   * stay recorded; `flush()` and `sync()` keep working. A no-op in manual mode.
   */
  async stopSynchronization(): Promise<void> {
    await this.#requireSynchronizer().stop()
  }

  #requireSynchronizer(): NativeGitSynchronizer {
    if (this.#synchronizer === null) {
      throw new ConfigError('native Git synchronization requires publication "localFirst"')
    }
    return this.#synchronizer
  }

  /** Reads the local committed ref and the confirmed upstream revision. Never uses the network. */
  async readRevisions(): Promise<NativeGitRevisions> {
    await this.#ensureCache()
    return {
      local: await this.#readLocalStateRef(this.#localRef()),
      upstream:
        this.#mode === "sync"
          ? await this.#resolveRef(this.#upstreamRef())
          : await this.#readLocalStateRef(this.#upstreamRef()),
    }
  }

  /**
   * Transfer evidence for each fetch this store instance ran, oldest first.
   * Always empty unless the store was created with `transferDiagnostics: true`.
   */
  fetchEvidence(): readonly NativeGitFetchEvidence[] {
    return this.#fetches === null ? [] : [...this.#fetches]
  }

  /**
   * The cache ref recording the last revision a remote-authoritative handle
   * verified and installed for this remote, branch and prefix:
   * `refs/gitdb/revisions/<remote key>/<prefix key>/confirmed/<branch>`. It
   * only ever moves to a descendant (compare-and-swap), so every revision an
   * open handle has installed stays reachable in a shared cache, and other
   * remotes, prefixes and publication modes on the cache never touch it.
   */
  get confirmedRevisionRef(): string {
    return this.#revisionRefs.confirmed
  }

  /**
   * Group pending discovery (#32): the durably recorded cross-database group
   * publication on this cache that includes this store's ref and is not
   * resolved yet, or `null`. While one is, every write, retry, refresh and
   * group admission of the ref through this cache is refused with
   * `GitDbGroupPublicationPendingError`, whatever the prefix or publication
   * mode, and remote-authoritative opens serve the last confirmed view.
   * Resolve it with `resolveGroupPublication`. Reads durable local state
   * only: no network operation, no change.
   */
  async readPendingGroupPublication(): Promise<NativeGitPendingGroupPublication | null> {
    await this.#ensureCache()
    return await this.#groups.readBlocking(this.#databaseRef.ref)
  }

  /** Refuses with `GitDbGroupPublicationPendingError` while an unresolved group blocks this ref. */
  async #assertNoGroupBlock(detail: string): Promise<void> {
    const group = await this.#groups.readBlocking(this.#databaseRef.ref)
    if (group !== null) throw groupPendingError(group, this.#databaseRef.ref, detail)
  }

  /**
   * Pending discovery (#12): the remote-authoritative publication attempt of
   * this cache, remote, branch and prefix that has no terminal outcome yet,
   * or `null`. Reads durable local state only: no network, no change. While
   * one is pending, its candidate and expected base stay pinned in the cache
   * (also across `cleanNativeGitCache`), writes, initialization and
   * refreshes through this authority fail with
   * `GitDbPublicationPendingError`, and opens serve the last confirmed view.
   * Only available with `publication: "remoteAuthoritative"`.
   */
  async readPendingPublication(): Promise<NativeGitPendingPublication | null> {
    this.#requireAuthoritative("readPendingPublication")
    await this.#ensureCache()
    return await this.#recovery.readPending()
  }

  /**
   * Explicit resolution (#12) of the pending publication attempt (or the
   * attempt named by `attemptId`). It fetches the remote ref into a private
   * staging ref and settles the attempt only on verified evidence:
   *
   * - `committed` when the exact candidate is the remote tip or in its
   *   history; the confirmed revision advances to the candidate (never to a
   *   later remote revision) and the logical writes are never applied again;
   * - `notCommitted` (`excluded`) when the ref has advanced append-only past
   *   the expected base (or was created, for a create-only attempt) without
   *   the candidate, a complete verified walk: the original lease can never
   *   succeed again;
   * - otherwise the attempt stays pending: `unknown` (the remote is still at
   *   the expected base, unreachable, or its history is incomplete) or
   *   `historyViolation` (deleted or rewritten).
   *
   * The first history violation observed is recorded durably for the
   * attempt (`historyViolation` of the pending attempt) and is never
   * forgotten: after it, a tip without the candidate is reported as a
   * violation, never settled as an exclusion, and only positive evidence
   * settles the attempt. An exclusion is decided under the same-cache
   * publication lock (so never ahead of a publisher whose push is in
   * flight), on a second fetch made while holding it, and recorded in the
   * same ref transaction that checks that no violation was recorded
   * meanwhile.
   *
   * With `retry: true` and the remote verified at the expected base, exactly
   * the recorded candidate is pushed once more with exactly the original
   * lease (create-only for an absent ref), under the same-cache publication
   * lock; an acknowledgement settles it `committed`, a stale lease is
   * observed and classified again, anything else leaves it `unknown`. The
   * callback and the logical mutations are never replayed.
   *
   * A terminal outcome is recorded durably before the pending record is
   * cleared and is kept indefinitely; repeating the call (also from another
   * process sharing the cache, or after a crash in the middle of settling)
   * returns the same outcome. Concurrent resolutions are safe: every step is
   * a compare-and-swap on the attempt's record. Only available with
   * `publication: "remoteAuthoritative"`.
   */
  async resolvePendingPublication(
    input: NativeGitResolveExternalPendingInput,
  ): Promise<NativeGitExternalPublicationResolution>
  async resolvePendingPublication(
    input?: NativeGitResolvePendingInput,
  ): Promise<NativeGitPublicationResolution>
  async resolvePendingPublication(
    input: NativeGitResolvePendingInput | NativeGitResolveExternalPendingInput = {},
  ): Promise<NativeGitPublicationResolution | NativeGitExternalPublicationResolution> {
    this.#requireAuthoritative("resolvePendingPublication")
    // The property's presence alone selects the observation-only path: a
    // receipt that failed to load (`record: undefined`) must never fall
    // through to settling or retrying whatever this cache has pending.
    if ("record" in input) {
      if (input.attemptId !== undefined) {
        throw new ConfigError(
          "native Git resolvePendingPublication cannot combine record with attemptId",
        )
      }
      const retry = (input as { readonly retry?: unknown }).retry
      if (retry !== undefined && retry !== false) {
        throw new ConfigError(
          "native Git resolvePendingPublication with an external record is observation-only and does not support retry",
        )
      }
      return await this.#resolveExternalPending(input.record)
    }
    await this.#ensureCache()
    const pending = await this.#recovery.readPending()
    if (input.attemptId !== undefined && pending?.attemptId !== input.attemptId) {
      const outcome = await this.#recovery.readOutcome(input.attemptId)
      return outcome ?? { attemptId: input.attemptId, status: "notFound" }
    }
    if (pending === null) {
      return { status: "none" }
    }
    if (pending.outcome !== null) {
      await this.#recovery.finish(pending, pending.outcome, this.#ancestryFor(pending))
      return pending.outcome
    }
    const found = await this.#observeAttempt(pending)
    if (input.retry === true && found.kind === "unknown" && found.reason === "remoteAtExpected") {
      return await this.#retryAttempt(pending)
    }
    if (found.kind === "excluded") {
      // A negative outcome is decided only under the same-cache publication
      // lock, on evidence observed while holding it (see `#decideLocked`).
      return await this.#underPublicationLock(
        pending,
        async (current) =>
          await this.#decideLocked(current, await this.#observeAttempt(current), false),
      )
    }
    return await this.#resolution(pending, found, false)
  }

  /**
   * Observation-only resolution of an externally persisted publication attempt
   * record (#62). Validates the record and binds it to this store's verified
   * repository identity, full ref, and prefix. When this cache already holds
   * the same attempt as pending or settled, delegates to the same-cache
   * journal (without retry) so same-cache locks and recorded history
   * violations are respected; otherwise observes the remote privately without
   * mutating local recovery or confirmation refs. Every result passes through
   * `#reconcileExternal` last.
   */
  async #resolveExternalPending(
    rawRecord: NativeGitExternalPendingPublication,
  ): Promise<NativeGitExternalPublicationResolution> {
    await this.#ensureCache()
    const identity = await this.resolveDatabaseIdentity()
    // Validate record structure, receipt integrity (candidateCommit hash, parents,
    // attempt trailer), and (repository, ref, prefix) binding before touching the remote.
    const { candidateCommitBytes, record } = parseExternalPendingPublication(rawRecord, identity)
    const result = await this.#observeExternalPending(record, candidateCommitBytes)
    return await this.#reconcileExternal(record, result)
  }

  /**
   * The only exit of external receipt resolution, after all remote work and
   * private cleanup: `result` with the earliest violation known from the
   * receipt, the result itself or this cache's journal as it is now (another
   * process may have recorded one meanwhile, and the caller may lose the cache
   * next). A known violation turns an exclusion into `historyViolation`; a
   * commit and a definite refusal of the first push stand and carry it. Reads
   * only: no ref is written.
   */
  async #reconcileExternal(
    receipt: NativeGitExternalPendingPublication,
    result: NativeGitExternalPublicationResolution,
  ): Promise<NativeGitExternalPublicationResolution> {
    const record = await this.#withKnownViolation(
      receipt,
      "record" in result ? result.record.historyViolation : result.historyViolation,
    )
    const { historyViolation } = record
    if (historyViolation === null) {
      return result
    }
    switch (result.status) {
      case "unknown":
        return { ...result, record }
      case "historyViolation":
        return { ...result, historyViolation, kind: historyViolation.kind, record }
      case "committed":
        return { ...result, historyViolation }
      case "notCommitted": {
        if (result.evidence !== "excluded") {
          return { ...result, historyViolation }
        }
        const observedRevision = result.observedRevision ?? null
        return {
          detail: `the remote held ${observedRevision ?? "(absent)"} without the candidate, but a history violation (${historyViolation.kind}, ${historyViolation.observedRevision ?? "(absent)"}) was recorded for this attempt at ${historyViolation.detectedAt}; it cannot be settled by exclusion`,
          historyViolation,
          kind: historyViolation.kind,
          observedRevision,
          record,
          status: "historyViolation",
        }
      }
    }
  }

  /** What this cache's journal or the remote says about a validated receipt, before `#reconcileExternal`. */
  async #observeExternalPending(
    receipt: NativeGitExternalPendingPublication,
    candidateCommitBytes: Buffer,
  ): Promise<NativeGitExternalPublicationResolution> {
    let record = await this.#withKnownViolation(receipt)
    let pinned: NativeGitPinnedRemoteEndpoint
    try {
      pinned = await this.#pinEndpoint(
        `native Git database ${this.#branch} (prefix ${this.#prefix})`,
      )
    } catch (error: unknown) {
      if (error instanceof ConfigError) {
        throw error
      }
      const reason = error instanceof Error ? error.message : String(error)
      return {
        detail: `the remote could not be reached: ${reason}`,
        observed: { reason, status: "unknown" },
        reason: "remoteUnavailable",
        record,
        retried: false,
        status: "unknown",
      }
    }
    const mismatch = this.#matchPinnedBinding(pinned, {
      ...(record.localRepository === undefined ? {} : { local: record.localRepository }),
      repository: record.repository,
    })
    if (mismatch !== null) {
      throw new NativeGitRecoveryRecordError(
        `native Git external pending-publication record ${record.attemptId} does not match the pinned repository endpoint of this store: ${mismatch}`,
      )
    }
    // An exclusion this cache settled before it knew of the violation the
    // receipt carries proves nothing: the candidate may have landed and been
    // rewritten away. Only the candidate's presence settles it then.
    const stands = (outcome: NativeGitPublicationOutcome) =>
      record.historyViolation === null || outcome.evidence !== "excluded"
    const pending = await this.#recovery.readPending()
    if (pending !== null && pending.attemptId === record.attemptId) {
      if (
        pending.candidateRevision !== record.candidateRevision ||
        pending.expectedRevision !== record.expectedRevision ||
        pending.operation !== record.operation ||
        pending.pinnedEndpoint === undefined ||
        this.#matchPinnedBinding(pinned, pending.pinnedEndpoint) !== null
      ) {
        throw new NativeGitRecoveryRecordError(
          `native Git external pending-publication record ${record.attemptId} does not match the pending attempt recorded in this cache`,
        )
      }
      record = await this.#withKnownViolation(record, pending.historyViolation)
      if (pending.outcome === null || stands(pending.outcome)) {
        if (record.historyViolation !== null && pending.historyViolation === null) {
          await this.#recovery.recordViolation(pending, {
            detail: record.historyViolation.detail,
            detectedAt: record.historyViolation.detectedAt,
            kind: record.historyViolation.kind,
            observed: record.historyViolation.observedRevision,
          })
        }
        const settled = await this.resolvePendingPublication({
          attemptId: record.attemptId,
          retry: false,
        })
        record = await this.#withKnownViolation(
          record,
          "attempt" in settled ? settled.attempt.historyViolation : null,
        )
        switch (settled.status) {
          case "unknown":
            return {
              detail: settled.detail,
              observed: settled.observed,
              reason: settled.reason as Extract<
                NativeGitUnknownOutcomeReason,
                "remoteAtExpected" | "remoteUnavailable" | "historyIncomplete"
              >,
              record,
              retried: false,
              status: "unknown",
            }
          case "historyViolation": {
            const historyViolation: NativeGitRecordedHistoryViolation =
              record.historyViolation ??
              Object.freeze({
                detail: settled.detail,
                detectedAt: new Date().toISOString(),
                kind: settled.kind,
                observedRevision: settled.observedRevision,
              })
            return {
              detail: settled.detail,
              historyViolation,
              kind: settled.kind,
              observedRevision: settled.observedRevision,
              record: Object.freeze({ ...record, historyViolation }),
              status: "historyViolation",
            }
          }
          default:
          // Settled, here or by another process: judged as a recorded outcome below.
        }
      }
    }
    const outcome = await this.#recovery.readOutcome(record.attemptId)
    if (outcome !== null) {
      if (
        outcome.candidateRevision !== record.candidateRevision ||
        outcome.expectedRevision !== record.expectedRevision
      ) {
        throw new NativeGitRecoveryRecordError(
          `native Git external pending-publication record ${record.attemptId} does not match the settled outcome recorded in this cache`,
        )
      }
      if (stands(outcome)) {
        return outcome
      }
    }
    // Use an isolated per-call pin without scanning or pruning other refs in the cache.
    const pin = `${this.#revisionRefs.root}/external-observe/${Date.now()}-${randomBytes(8).toString("hex")}/${this.#databaseRef.stagingSuffix}`
    try {
      let remote: string | null
      try {
        remote = await this.#fetchPinnedForObservation(pinned, pin)
      } catch (error: unknown) {
        const reason = error instanceof Error ? error.message : String(error)
        return {
          detail: `the remote could not be fetched: ${reason}`,
          observed: { reason, status: "unknown" },
          reason: "remoteUnavailable",
          record,
          retried: false,
          status: "unknown",
        }
      }
      return await this.#classifyExternalAttempt(record, candidateCommitBytes, remote)
    } finally {
      await this.#dropRef(pin)
    }
  }

  /**
   * `record` carrying the earliest violation known for its attempt: its own,
   * `observed`, or the one in this cache's journal, read again now because
   * another process may have recorded it during this resolution.
   */
  async #withKnownViolation(
    record: NativeGitExternalPendingPublication,
    observed: NativeGitRecordedHistoryViolation | null = null,
  ): Promise<NativeGitExternalPendingPublication> {
    const historyViolation = earliestViolation(
      record.historyViolation,
      observed,
      await this.#recovery.readViolation(record.attemptId),
    )
    return historyViolation === record.historyViolation
      ? record
      : Object.freeze({ ...record, historyViolation })
  }

  /**
   * Classifies a verified remote revision against an externally supplied
   * attempt record (#62). Uses the same evidence rules as `#classifyAttempt`
   * with replacements and grafts disabled, handling the case where
   * `candidateRevision` or `expectedRevision` is absent from a fresh cache's
   * object store after cache loss. Once a history violation is recorded on
   * `record`, a later sibling tip without the candidate never authorizes
   * exclusion.
   */
  async #classifyExternalAttempt(
    record: NativeGitExternalPendingPublication,
    candidateCommitBytes: Buffer,
    remote: string | null,
  ): Promise<NativeGitExternalPublicationResolution> {
    const candidate = record.candidateRevision
    const expected = record.expectedRevision
    const observed: GitDbObservedRevision = { revision: remote, status: "observed" }
    const incomplete = (detail: string): NativeGitExternalPublicationResolution => ({
      detail,
      observed,
      reason: "historyIncomplete",
      record,
      retried: false,
      status: "unknown",
    })
    const violation = (
      kind: "deleted" | "rewritten",
      observedRevision: string | null,
      detail: string,
    ): NativeGitExternalPublicationResolution => {
      if (record.historyViolation !== null) {
        const recorded = record.historyViolation
        return {
          detail,
          historyViolation: recorded,
          kind: recorded.kind,
          observedRevision,
          record,
          status: "historyViolation",
        }
      }
      const recorded: NativeGitRecordedHistoryViolation = Object.freeze({
        detail,
        detectedAt: new Date().toISOString(),
        kind,
        observedRevision,
      })
      const updatedRecord: NativeGitExternalPendingPublication = Object.freeze({
        ...record,
        historyViolation: recorded,
      })
      return {
        detail,
        historyViolation: recorded,
        kind,
        observedRevision,
        record: updatedRecord,
        status: "historyViolation",
      }
    }
    try {
      const history = await this.#completeHistory(remote)
      if (remote !== null) {
        if (history.has(candidate)) {
          await this.#assertExternalCandidateCommit(record, candidateCommitBytes)
          return {
            attemptId: record.attemptId,
            candidateRevision: candidate,
            evidence: remote === candidate ? "remoteTip" : "remoteAncestry",
            expectedRevision: expected,
            historyViolation: record.historyViolation,
            observation: { revision: remote, status: "observed" },
            observedRevision: remote,
            settledAt: new Date().toISOString(),
            status: "committed",
            target: this.#recovery.target,
          }
        }
      }
      const confirmed = await this.#readLocalStateRef(this.#revisionRefs.confirmed)
      if (remote === null) {
        if (expected === null && confirmed === null) {
          return {
            detail: "the ref is still absent",
            observed,
            reason: "remoteAtExpected",
            record,
            retried: false,
            status: "unknown",
          }
        }
        return violation(
          "deleted",
          null,
          `the ref was deleted after ${expected ?? confirmed ?? "the attempt"} was verified`,
        )
      }
      for (const base of [expected, confirmed]) {
        if (base !== null && !history.has(base)) {
          return violation(
            "rewritten",
            remote,
            `the remote holds ${remote}, which does not descend from verified revision ${base} and does not contain the candidate`,
          )
        }
      }
      if (remote === expected) {
        return {
          detail: `the ref still holds the expected base ${expected}`,
          observed,
          reason: "remoteAtExpected",
          record,
          retried: false,
          status: "unknown",
        }
      }
      if (record.historyViolation !== null) {
        const recorded = record.historyViolation
        return violation(
          recorded.kind,
          remote,
          `the remote holds ${remote} without the candidate, but a history violation (${recorded.kind}, ${recorded.observedRevision ?? "(absent)"}) was previously recorded for this attempt at ${recorded.detectedAt}; it cannot be settled by exclusion`,
        )
      }
      return {
        attemptId: record.attemptId,
        candidateRevision: candidate,
        evidence: "excluded",
        expectedRevision: expected,
        historyViolation: null,
        observation: { revision: remote, status: "observed" },
        observedRevision: remote,
        settledAt: new Date().toISOString(),
        status: "notCommitted",
        target: this.#recovery.target,
      }
    } catch (error: unknown) {
      if (error instanceof NativeGitRecoveryRecordError) {
        throw error
      }
      return incomplete(error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * Verifies that the fetched candidate is byte for byte the receipt's
   * `candidateCommitBytes`. A read that fails proves neither and throws
   * `GitDbStorageError` (reported as `historyIncomplete`).
   */
  async #assertExternalCandidateCommit(
    record: NativeGitExternalPendingPublication,
    candidateCommitBytes: Buffer,
  ): Promise<void> {
    const raw = await this.#checkedHistoryGit(["cat-file", "commit", record.candidateRevision])
    if (!raw.equals(candidateCommitBytes)) {
      throw new NativeGitRecoveryRecordError(
        `native Git external pending-publication record ${record.attemptId} candidate ${record.candidateRevision} does not match the fetched commit object in the cache`,
      )
    }
  }

  /**
   * Every commit of the history of `remote` (empty for an absent ref), from
   * one walk that Git completed. Membership in it is the only evidence of
   * presence or absence: a shallow cache, a missing object, or a Git process
   * that failed or was killed throws `GitDbStorageError`, and never reads as
   * "not an ancestor".
   */
  async #completeHistory(remote: string | null): Promise<ReadonlySet<string>> {
    const shallow = await this.#checkedHistoryGit(["rev-parse", "--is-shallow-repository"])
    if (shallow.toString("utf8").trim() !== "false") {
      throw new GitDbStorageError("the cache holds shallow (truncated) history")
    }
    if (remote === null) {
      return new Set()
    }
    const walked = await this.#checkedHistoryGit(["rev-list", remote, "--"])
    const history = new Set(walked.toString("utf8").trimEnd().split("\n"))
    if (!history.has(remote)) {
      throw new GitDbStorageError(`the history walk of ${remote} did not return its tip`)
    }
    return history
  }

  /** `#rawHistoryGit` whose output is used only if Git itself reported success. */
  async #checkedHistoryGit(args: readonly string[]): Promise<Buffer> {
    const result = await this.#rawHistoryGit(args)
    if (result.signal !== null || result.exitCode !== 0) {
      throw new GitDbStorageError(
        `git ${args.join(" ")} did not complete (${result.signal ?? `exit code ${result.exitCode}`}): ${result.stderr.trim()}`,
      )
    }
    return result.stdout
  }

  /**
   * Runs a local Git history/object inspection with replacements and grafts
   * disabled, matching the group recovery guards (#32), reading commits from
   * the object store itself: no commit-graph, no lazy fetch of missing objects.
   */
  async #rawHistoryGit(args: readonly string[]) {
    return await runGitAllowFailure(
      [
        "--no-replace-objects",
        "-c",
        "core.commitGraph=false",
        "--git-dir",
        this.#cacheDir,
        ...args,
      ],
      {
        env: {
          GIT_GRAFT_FILE: join(this.#cacheDir, "gitdb-no-grafts"),
          GIT_NO_LAZY_FETCH: "1",
          GIT_NO_REPLACE_OBJECTS: "1",
          GIT_REPLACE_REF_BASE: undefined,
        },
        gitBinary: this.#gitBinary,
      },
    )
  }

  async #pinEndpoint(context: string): Promise<NativeGitPinnedRemoteEndpoint> {
    return await pinRemoteEndpoint(
      { cacheDir: this.#cacheDir, gitBinary: this.#gitBinary, remote: this.#remote },
      context,
    )
  }

  async #unsupportedPushPolicy(): Promise<string | null> {
    return await unsupportedPushPolicy({
      cacheDir: this.#cacheDir,
      gitBinary: this.#gitBinary,
      remote: this.#remote,
    })
  }

  #matchPinnedBinding(
    pinned: NativeGitPinnedRemoteEndpoint,
    binding: NativeGitPinnedEndpointBinding,
  ): string | null {
    if (pinned.repository !== binding.repository) {
      return `the remote now resolves to repository ${pinned.repository}, not the recorded repository ${binding.repository}`
    }
    if (binding.local !== undefined || pinned.kind === "local") {
      if (
        binding.local === undefined ||
        pinned.kind !== "local" ||
        pinned.local.path !== binding.local.path ||
        pinned.local.device !== binding.local.device ||
        pinned.local.inode !== binding.local.inode
      ) {
        return "the remote no longer reaches the recorded physical local repository"
      }
    }
    return null
  }

  /**
   * Fetches the database ref from exactly the pinned endpoint (see
   * `withPinnedTransport`) and pins the commit in `destination`, the only ref
   * of the cache this touches. `null` only when the remote itself answered
   * that it has no such ref.
   */
  async #fetchPinnedForObservation(
    pinned: NativeGitPinnedRemoteEndpoint,
    destination: string,
  ): Promise<string | null> {
    const fetchedRef = "refs/gitdb/observed"
    const fetched = await withPinnedTransport(
      {
        cacheDir: this.#cacheDir,
        gitBinary: this.#gitBinary,
        known: await this.#readLocalStateRef(this.#revisionRefs.confirmed),
        pinned,
      },
      async (git, server) => {
        const result = await git([
          "fetch",
          "--refmap=",
          "--no-prune",
          "--no-prune-tags",
          "--no-tags",
          "--no-write-fetch-head",
          "--no-auto-maintenance",
          "--quiet",
          ...server("upload-pack"),
          "--",
          pinned.endpoint,
          `+${this.#databaseRef.ref}:${fetchedRef}`,
        ])
        const drift = await verifyPinnedLocalRepository(pinned)
        if (drift !== null) {
          throw new GitDbStorageError(
            `native Git observation fetch of ${this.#branch} failed endpoint stability verification: ${drift}`,
          )
        }
        if (result.signal !== null || result.exitCode !== 0) {
          if (
            result.signal === null &&
            result.stderr.split("\n").includes(`fatal: couldn't find remote ref ${this.ref}`)
          ) {
            return null
          }
          throw new GitDbStorageError(
            `native Git fetch of ${this.#branch} failed (${result.signal ?? `exit code ${result.exitCode}`}): ${redactCredentials(result.stderr.trim())}`,
          )
        }
        const resolved = await git(["rev-parse", "--verify", "--quiet", fetchedRef])
        if (resolved.signal !== null || resolved.exitCode !== 0) {
          throw new GitDbStorageError(
            `native Git fetched ${this.#branch}, but the fetched revision cannot be read: ${resolved.stderr.trim()}`,
          )
        }
        return resolved.stdout.toString("utf8").trim()
      },
    )
    if (fetched === null) {
      return null
    }
    await this.#git(["update-ref", destination, fetched])
    return await this.#resolveFetched(destination)
  }

  /**
   * One leased push of `commit` from `expected`: to the store's remote as
   * Git resolves it, or, for an opt-in attempt (#62), to exactly `pinned`.
   */
  async #pushExact(
    commit: string,
    expected: string | null,
    pinned: NativeGitPinnedRemoteEndpoint | undefined,
  ): Promise<void> {
    const push = { ...this.#pushTarget(), commit, expected, requireUpdate: true }
    const proactiveConfig = await this.#proactiveAuthConfig(pinned)
    if (pinned === undefined) {
      await pushWithLease(this.#gitRunner(proactiveConfig), { ...push, remote: this.#remote })
      return
    }
    try {
      await withPinnedTransport(
        { cacheDir: this.#cacheDir, gitBinary: this.#gitBinary, pinned },
        async (git, server) =>
          await pushWithLease(
            async ([command = "push", ...args]) =>
              await git([...proactiveConfig, command, ...server("receive-pack"), ...args]),
            { ...push, remote: pinned.endpoint },
          ),
      )
      const drift = await verifyPinnedLocalRepository(pinned)
      if (drift !== null) {
        throw new GitDbStorageError(`the push was acknowledged, but ${drift}`)
      }
    } catch (error: unknown) {
      if (
        error instanceof NativeGitPublicationRejectedError ||
        error instanceof NativeGitPublicationUncertainError
      ) {
        throw error
      }
      // The attempt is already recorded: whatever else failed leaves it pending.
      throw new NativeGitPublicationUncertainError(
        `native Git publication to ${this.#branch} has no verified outcome: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
    }
  }

  /**
   * Ancestry for settling `pending`. For an opt-in attempt (#62) it reads raw
   * history, and only Git's explicit answers (exit 0 or 1) count.
   */
  #ancestryFor(pending: NativeGitPendingPublication) {
    if (pending.pinnedEndpoint === undefined) {
      return async (commit: string, descendant: string) =>
        await this.#isAncestor(commit, descendant)
    }
    return async (commit: string, descendant: string) => {
      const result = await this.#rawHistoryGit(["merge-base", "--is-ancestor", commit, descendant])
      if (result.signal !== null || result.exitCode > 1) {
        throw new GitDbStorageError(
          `native Git could not compare ${commit} with ${descendant} (${result.signal ?? `exit code ${result.exitCode}`}): ${result.stderr.trim()}`,
        )
      }
      return result.exitCode === 0
    }
  }

  #requireAuthoritative(operation: string): void {
    if (this.#mode !== "remoteAuthoritative") {
      throw new ConfigError(`native Git ${operation} requires publication "remoteAuthoritative"`)
    }
  }

  /**
   * Runs `decide` under the same-cache publication lock, held by every
   * publisher of this authority from its durable record through its push to
   * its settlement. `decide` sees the attempt as re-read under the lock (with
   * any history violation recorded meanwhile); when another publisher or
   * resolver settled it first, its recorded outcome is returned instead.
   */
  async #underPublicationLock(
    pending: NativeGitPendingPublication,
    decide: (current: NativeGitPendingPublication) => Promise<NativeGitPublicationResolution>,
  ): Promise<NativeGitPublicationResolution> {
    let decided: NativeGitPublicationResolution | undefined
    await this.#whileLocalRefPublished(pending.expectedRevision, async () => {
      const current = await this.#recovery.readPending()
      if (current?.recordId === pending.recordId && current.outcome === null) {
        decided = await decide(current)
      }
    })
    return decided ?? (await this.resolvePendingPublication({ attemptId: pending.attemptId }))
  }

  /** Fetches the remote ref privately and classifies it against the attempt, while it is pinned. */
  async #observeAttempt(pending: NativeGitPendingPublication): Promise<AttemptEvidence> {
    if (pending.pinnedEndpoint !== undefined) {
      let pinned: NativeGitPinnedRemoteEndpoint
      try {
        pinned = await this.#pinEndpoint(
          `native Git database ${this.#branch} (prefix ${this.#prefix})`,
        )
      } catch (error: unknown) {
        const reason = error instanceof Error ? error.message : String(error)
        return {
          detail: `the remote endpoint could not be pinned: ${reason}`,
          kind: "unknown",
          observed: { reason, status: "unknown" },
          reason: "remoteUnavailable",
        }
      }
      const mismatch = this.#matchPinnedBinding(pinned, pending.pinnedEndpoint)
      if (mismatch !== null) {
        return {
          detail: `the remote endpoint no longer matches the recorded publication target: ${mismatch}`,
          kind: "unknown",
          observed: { reason: mismatch, status: "unknown" },
          reason: "remoteUnavailable",
        }
      }
      const pin = `${this.#revisionRefs.root}/external-observe/${Date.now()}-${randomBytes(8).toString("hex")}/${this.#databaseRef.stagingSuffix}`
      try {
        let remote: string | null
        try {
          remote = await this.#fetchPinnedForObservation(pinned, pin)
        } catch (error: unknown) {
          const reason = error instanceof Error ? error.message : String(error)
          return {
            detail: `the remote could not be fetched: ${reason}`,
            kind: "unknown",
            observed: { reason, status: "unknown" },
            reason: "remoteUnavailable",
          }
        }
        return await this.#classifyAttempt(pending, remote)
      } finally {
        await this.#dropRef(pin)
      }
    }
    const staging = await this.#stagingRef("fetch", this.#revisionRefs.root)
    try {
      let remote: string | null
      try {
        remote = await this.#fetch(staging)
      } catch (error: unknown) {
        const reason = error instanceof Error ? error.message : String(error)
        return {
          detail: `the remote could not be fetched: ${reason}`,
          kind: "unknown",
          observed: { reason, status: "unknown" },
          reason: "remoteUnavailable",
        }
      }
      return await this.#classifyAttempt(pending, remote)
    } finally {
      await this.#dropRef(staging)
    }
  }

  /**
   * Classifies a verified remote revision against the attempt. Any check
   * that cannot complete (a shallow cache, missing objects) is `unknown`,
   * never a terminal outcome. After a recorded history violation, a tip
   * without the candidate is a violation, never an exclusion. An opt-in
   * attempt (#62) is decided only by membership in one complete history walk.
   */
  async #classifyAttempt(
    pending: NativeGitPendingPublication,
    remote: string | null,
  ): Promise<AttemptEvidence> {
    const candidate = pending.candidateRevision
    const expected = pending.expectedRevision
    const observed: GitDbObservedRevision = { revision: remote, status: "observed" }
    const incomplete = (detail: string): AttemptEvidence => ({
      detail,
      kind: "unknown",
      observed,
      reason: "historyIncomplete",
    })
    try {
      const history =
        pending.pinnedEndpoint === undefined ? null : await this.#completeHistory(remote)
      const contains = async (commit: string, tip: string) =>
        history === null ? await this.#isAncestor(commit, tip) : history.has(commit)
      if (history === null) {
        const shallow = await this.#git(["rev-parse", "--is-shallow-repository"])
        if (shallow.stdout.toString("utf8").trim() !== "false") {
          return incomplete("the cache holds shallow (truncated) history")
        }
      }
      if (remote !== null && (remote === candidate || (await contains(candidate, remote)))) {
        return {
          evidence: remote === candidate ? "remoteTip" : "remoteAncestry",
          kind: "committed",
          observed: remote,
        }
      }
      const known = await this.#readLocalStateRef(this.#revisionRefs.confirmed)
      const confirmed = known === pending.replacesConfirmed ? null : known
      if (remote === null) {
        if (expected === null && confirmed === null) {
          return {
            detail: "the ref is still absent",
            kind: "unknown",
            observed,
            reason: "remoteAtExpected",
          }
        }
        return {
          detail: `the ref was deleted after ${expected ?? confirmed ?? "the attempt"} was verified`,
          kind: "violation",
          observed: null,
          violation: "deleted",
        }
      }
      for (const base of [expected, confirmed]) {
        if (base !== null && base !== remote && !(await contains(base, remote))) {
          return {
            detail: `the remote holds ${remote}, which does not descend from verified revision ${base} and does not contain the candidate`,
            kind: "violation",
            observed: remote,
            violation: "rewritten",
          }
        }
      }
      if (remote === expected) {
        return {
          detail: `the ref still holds the expected base ${expected}`,
          kind: "unknown",
          observed,
          reason: "remoteAtExpected",
        }
      }
      if (history === null) {
        // Append-only past the lease's value without the candidate: the commit
        // walk down to the expected base must be complete in the cache.
        const walk = await this.#gitRunner()([
          "rev-list",
          "--count",
          remote,
          ...(expected === null ? [] : [`^${expected}`]),
          "--",
        ])
        if (walk.exitCode !== 0) {
          return incomplete(`the history of ${remote} cannot be walked: ${walk.stderr.trim()}`)
        }
      }
      const recorded = pending.historyViolation
      if (recorded !== null) {
        // After a known discontinuity the candidate may have landed and been
        // rewritten away: a compatible-looking tip excludes nothing.
        return {
          detail: `the remote holds ${remote} without the candidate, but a history violation (${recorded.kind}, ${recorded.observedRevision ?? "(absent)"}) was recorded for this attempt at ${recorded.detectedAt}; it cannot be settled by exclusion`,
          kind: "violation",
          observed: remote,
          recorded: true,
          violation: recorded.kind,
        }
      }
      return { kind: "excluded", observed: remote }
    } catch (error: unknown) {
      return incomplete(error instanceof Error ? error.message : String(error))
    }
  }

  /** Pushes exactly the recorded candidate with exactly the original lease, once. */
  async #retryAttempt(
    pending: NativeGitPendingPublication,
  ): Promise<NativeGitPublicationResolution> {
    return await this.#underPublicationLock(pending, async (current) => {
      let pinned: NativeGitPinnedRemoteEndpoint | undefined
      if (current.pinnedEndpoint !== undefined) {
        try {
          pinned = await this.#pinEndpoint(
            `native Git database ${this.#branch} (prefix ${this.#prefix})`,
          )
        } catch (error: unknown) {
          const reason = error instanceof Error ? error.message : String(error)
          return {
            attempt: current,
            detail: `the remote endpoint could not be pinned before retrying ${current.candidateRevision}: ${reason}`,
            observed: { reason, status: "unknown" },
            reason: "remoteUnavailable",
            retried: false,
            status: "unknown",
          }
        }
        const mismatch = this.#matchPinnedBinding(pinned, current.pinnedEndpoint)
        if (mismatch !== null) {
          return {
            attempt: current,
            detail: `the remote endpoint no longer matches the recorded publication target before retrying ${current.candidateRevision}: ${mismatch}`,
            observed: { reason: mismatch, status: "unknown" },
            reason: "remoteUnavailable",
            retried: false,
            status: "unknown",
          }
        }
        const policy = await this.#unsupportedPushPolicy()
        if (policy !== null) {
          return {
            attempt: current,
            detail: `the retry of ${current.candidateRevision} was refused before anything was sent: ${policy}; an earlier push may still land, so the attempt stays pending`,
            observed: { reason: policy, status: "unknown" },
            reason: "retryRejected",
            retried: false,
            status: "unknown",
          }
        }
      }
      try {
        await this.#pushExact(current.candidateRevision, current.expectedRevision, pinned)
      } catch (error: unknown) {
        if (isLeaseConflict(error)) {
          // A stale lease (or a remote already at the candidate) settles
          // nothing by itself: observe and classify again, still under the
          // lock, without another push.
          return await this.#decideLocked(current, await this.#observeAttempt(current), true)
        }
        const failure = error instanceof Error ? error : new Error(String(error))
        const rejected = error instanceof NativeGitPublicationRejectedError
        return {
          attempt: current,
          detail: `the retried push of ${current.candidateRevision} ${rejected ? "was refused" : "has no definite outcome"}; an earlier push may still land, so the attempt stays pending: ${failure.message}`,
          observed: { reason: failure.message, status: "unknown" },
          reason: rejected ? "retryRejected" : "retryUncertain",
          retried: true,
          status: "unknown",
        }
      }
      return await this.#recovery.settle(
        current,
        {
          evidence: "acknowledgement",
          observation: { revision: current.candidateRevision, status: "observed" },
        },
        this.#ancestryFor(current),
      )
    })
  }

  /**
   * The evidence decision under the publication lock: no publisher of this
   * cache is between its record and its settlement, so `found` was observed
   * after any acknowledgement it received was recorded. An exclusion is
   * recorded only if no history violation was recorded for the attempt
   * meanwhile (checked in the outcome's ref transaction).
   */
  async #decideLocked(
    pending: NativeGitPendingPublication,
    found: AttemptEvidence,
    retried: boolean,
  ): Promise<NativeGitPublicationResolution> {
    if (found.kind !== "excluded") {
      return await this.#resolution(pending, found, retried)
    }
    try {
      return await this.#recovery.settle(
        pending,
        {
          evidence: "excluded",
          observation: { revision: found.observed, status: "observed" },
        },
        this.#ancestryFor(pending),
      )
    } catch (error: unknown) {
      if (!(error instanceof NativeGitExclusionRefusedError)) throw error
      return {
        attempt: { ...pending, historyViolation: error.violation },
        detail: `the remote holds ${found.observed} without the candidate, but a history violation (${error.violation.kind}) was recorded for this attempt meanwhile; it cannot be settled by exclusion`,
        kind: error.violation.kind,
        observedRevision: found.observed,
        status: "historyViolation",
      }
    }
  }

  async #resolution(
    pending: NativeGitPendingPublication,
    found: AttemptEvidence,
    retried: boolean,
  ): Promise<NativeGitPublicationResolution> {
    switch (found.kind) {
      case "committed":
        return await this.#recovery.settle(
          pending,
          {
            evidence: found.evidence,
            observation: { revision: found.observed, status: "observed" },
          },
          this.#ancestryFor(pending),
        )
      case "excluded":
        // Only `#decideLocked` settles an exclusion.
        throw new GitDbStorageError(
          `native Git publication attempt ${pending.attemptId} was not settled by exclusion outside the publication lock`,
        )
      case "unknown":
        return {
          attempt: pending,
          detail: found.detail,
          observed: found.observed,
          reason: found.reason,
          retried,
          status: "unknown",
        }
      case "violation": {
        // The first violation observed for the attempt is recorded durably,
        // so a later compatible-looking tip can never exclude it.
        const recorded =
          found.recorded === true
            ? pending.historyViolation
            : await this.#recovery.recordViolation(pending, {
                detail: found.detail,
                kind: found.violation,
                observed: found.observed,
              })
        return {
          attempt: { ...pending, historyViolation: recorded ?? pending.historyViolation },
          detail: found.detail,
          kind: found.violation,
          observedRevision: found.observed,
          status: "historyViolation",
        }
      }
    }
  }

  /**
   * Remote-authoritative reads. Resolves one immutable commit and returns a
   * view whose manifest, journal and visible snapshot are all read from that
   * commit's tree by object ID, so a later movement of the remote ref can
   * never change what the view reads.
   *
   * - `validate` fetches the branch into a staging ref private to this call;
   *   the fetched commit stays reachable through it until `confirm()` or
   *   `release()`.
   * - `cached` uses `confirmedRevisionRef` and runs no network operation; it
   *   fails with `GitDbRevisionCacheMissError` when there is none or its
   *   objects cannot be read.
   *
   * The observed revision must be an append-only continuation of the cache's
   * confirmed revision and of `installed`: a vanished ref or a commit that
   * does not descend from them fails with `GitDbRevisionHistoryError`, and so
   * does a descendant whose database does not extend the confirmed one (its
   * manifest removed, its sequence behind, or a retained journal segment
   * rewritten; see `assertDatabaseHistoryExtends`). An unreadable confirmed
   * revision fails with `GitDbRevisionCacheMissError` (`unreadable`) in both
   * freshness modes, before any network operation. A
   * `target` must be the observed revision or one of its ancestors, otherwise
   * `GitDbRevisionTargetError`. `confirm()` advances the confirmed ref to the
   * revision (never backwards, never across a rewrite); `release()` only drops
   * the staging ref. Neither changes any other ref.
   * Explicit recreation can pin a verified absence for initialization only.
   * Its create-only publication replaces the previous confirmation on commit.
   */
  async pinRevision(input: GitDbPinRevisionInput): Promise<GitDbPinnedRevision> {
    if (this.#mode !== "remoteAuthoritative") {
      throw new ConfigError('native Git pinRevision requires publication "remoteAuthoritative"')
    }
    this.#assertNotLifecycleRetired()
    await this.#ensureCache()
    // A batched fetch serves only the open it was prepared for: a validating
    // first pin of this handle. Anything else ignores it (the batch removes
    // its private ref).
    const taken = this.#takeBatchPrefetch()
    const prefetch =
      input.installed === undefined && input.freshness === "validate" ? taken : undefined
    const pendingAtCheck = this.#batchPendingAtCheck
    this.#batchPendingAtCheck = false
    if (input.installed === undefined && prefetch === undefined) {
      // A batched open ran this check in `#prepareBatchFetch`, before its fetch.
      await this.#assertNoUnpublishedLocalFirstWork()
    }
    // While a publication of this authority (or a group including its ref,
    // #32) has no terminal outcome, its candidate is neither installed nor
    // confirmed by a read: an open serves the last confirmed view, a refresh
    // is refused (the handle keeps its own). One local process when neither.
    const unresolved = await this.#unresolvedHere()
    if (unresolved !== null) {
      if (input.installed !== undefined) {
        throw unresolved.refusal("the refresh installed nothing and the handle is unchanged")
      }
      if (input.requireVerified === true) {
        // A migration (#37) reads and writes only freshly verified revisions:
        // the last confirmed view may lack a write that already landed.
        throw unresolved.refusal(
          "a verified pin never serves the last confirmed view; nothing was fetched, installed or changed",
        )
      }
      const view = await this.#pendingView(unresolved)
      this.#pinnedPending = true
      return view
    }
    if (pendingAtCheck && input.installed === undefined && input.freshness === "validate") {
      // A batched open fetched nothing for this store because an attempt was
      // pending at its check; it settled since. A validating open needs a
      // fetch, and a batch never falls back to one per ref.
      throw new GitDbBatchOpenRetryError(
        `native Git publication attempt on ${this.#branch} was pending when the batched open checked it and settled before the open, so the batch fetched nothing for it; nothing was installed or changed: open it again`,
      )
    }
    // The confirmed revision and its database are read before any network
    // operation: an unreadable cache fails here, offline, and the confirmed
    // ref is never replaced by a revision that could not be checked against it.
    // A batched open read it before the batch fetch, as an ordinary open
    // reads it before its own fetch.
    const base =
      prefetch?.confirmed !== undefined ? prefetch.confirmed : await this.#confirmedHistory(null)
    const confirmed = base?.revision ?? null
    let staging: string | null = null
    let revision: string | null
    if (prefetch !== undefined) {
      // The batch fetched this store's own ref, from its own remote, into the
      // private ref this store named; it is read and checked exactly like the
      // store's own fetch.
      staging = prefetch.destination
      try {
        revision = prefetch.found === true ? await this.#resolveFetched(staging) : null
      } catch (error: unknown) {
        await this.#dropRef(staging)
        throw error
      }
    } else if (input.freshness === "cached") {
      if (confirmed === null) {
        throw new GitDbRevisionCacheMissError(
          `native Git cache ${this.#cacheDir} has no confirmed revision of ${this.#branch} (prefix ${this.#prefix}) for this remote; open it with freshness "validate" first`,
          "none",
        )
      }
      revision = confirmed
    } else {
      const pooledPin = await this.#tryGitHubRefreshPin(confirmed, input)
      if (pooledPin !== null) {
        revision = pooledPin.revision
        staging = pooledPin.staging
      } else {
        staging = await this.#stagingRef("fetch", this.#revisionRefs.root)
        try {
          revision = await this.#fetch(staging)
          // Git can skip transfer when another local ref already names the
          // incomplete tip. Verify the objects before confirming a fallback.
          if (
            this.#githubTransport !== null &&
            revision !== null &&
            revision !== confirmed &&
            !(await verifyRawCommitConnectivity({
              afterNativeFetch: true,
              cacheDir: this.#cacheDir,
              gitBinary: this.#gitBinary,
              tipOid: revision,
              trustedStopOid: confirmed,
            }))
          ) {
            throw new GitDbStorageError(
              `could not verify object connectivity for fetched revision ${revision}`,
            )
          }
        } catch (error: unknown) {
          await this.#dropRef(staging)
          throw error
        }
      }
    }
    const release = async () => {
      if (staging !== null) {
        await this.#dropRef(staging)
        staging = null
      }
    }
    try {
      const replacesConfirmed =
        revision === null &&
        input.recreateIfDeleted === true &&
        input.freshness === "validate" &&
        input.installed === undefined &&
        input.target === undefined
          ? (confirmed ?? undefined)
          : undefined
      if (replacesConfirmed === undefined) {
        await this.#assertRevisionHistory(revision, confirmed, input)
      }
      const view =
        base !== null && base.revision === revision
          ? base
          : await this.#historyView(revision === null ? null : await this.#listTree(revision))
      // Commit ancestry alone accepts an ordinary descendant that deletes or
      // rewrites the database; the confirmed database must be extended too.
      if (base !== null && replacesConfirmed === undefined) {
        assertDatabaseHistoryExtends(base, view, "confirmed")
      }
      const { tree } = view
      this.#pinnedPending = false
      return {
        confirm: async () => {
          await this.#confirmRevision(view, base)
          await release()
        },
        manifest: view.manifest,
        readMutations: async (segments) => await this.#mutationsAt(tree, segments),
        readVisibleSnapshot: async () => await this.#visibleSnapshotAt(tree),
        release,
        revision: view.revision,
        segmentIdentity: view.segmentIdentity,
        visibleSnapshotIdentity: () => visibleSnapshotIdentity(tree, this.#prefix),
        stage: async (candidate) => await this.#stage(view, base, candidate, replacesConfirmed),
        ...this.#structuredReads(view),
        ...(this.#structuredJournal
          ? {
              stageStructured: async (publication: GitDbStructuredPublication) =>
                await this.#stage(view, base, { structured: publication }, replacesConfirmed),
            }
          : {}),
      }
    } catch (error: unknown) {
      await release().catch(() => undefined)
      throw error
    }
  }

  /**
   * The view served while `pending` has no terminal outcome: the cache's last
   * confirmed revision, or, when the cache has confirmed none, the verified
   * revision the attempt was built on (pinned by its record). No network
   * operation runs and no ref changes: `confirm()` and `release()` do
   * nothing. `stage()` checks the authority again each time: while any
   * attempt is pending it is refused with `GitDbPublicationPendingError`;
   * once none is, it stages on exactly this view's revision like any pinned
   * revision (the durable record before the push checks once more, under the
   * publication lock), so a handle opened while an attempt was pending keeps
   * its exact installed revision and writes again after resolution, getting
   * the ordinary typed conflict if the remote moved on. Nothing is replayed
   * or promoted implicitly.
   */
  async #pendingView(unresolved: Unresolved): Promise<GitDbPinnedRevision> {
    const confirmed = await this.#confirmedHistory(null)
    const expected = confirmed === null ? await unresolved.expectedRevision() : undefined
    if (confirmed === null && expected === undefined) {
      // A group recorded through another authority (another repository's
      // remote spelling or another prefix sharing this cache and ref name):
      // its base is that authority's verified state, never this one's, so it
      // is never served here. Fail closed, with no network operation.
      throw unresolved.refusal(
        `this cache has no confirmed revision of ${this.#branch} (prefix ${this.#prefix}) for this remote, and the group's recorded base belongs to another repository or prefix; nothing was served, fetched or installed`,
      )
    }
    const expectedRevision = expected ?? null
    const view =
      confirmed ??
      (await this.#historyView(
        expectedRevision === null ? null : await this.#listTree(expectedRevision),
      ))
    const { tree } = view
    return {
      confirm: async () => undefined,
      manifest: view.manifest,
      readMutations: async (segments) => await this.#mutationsAt(tree, segments),
      readVisibleSnapshot: async () => await this.#visibleSnapshotAt(tree),
      release: async () => undefined,
      revision: view.revision,
      segmentIdentity: view.segmentIdentity,
      visibleSnapshotIdentity: () => visibleSnapshotIdentity(tree, this.#prefix),
      stage: async (candidate) => {
        const current = await this.#unresolvedHere()
        if (current !== null) {
          throw current.refusal("nothing was staged or published")
        }
        return await this.#stage(view, confirmed, candidate)
      },
      ...this.#structuredReads(view),
      ...(this.#structuredJournal
        ? {
            stageStructured: async (publication: GitDbStructuredPublication) => {
              const current = await this.#unresolvedHere()
              if (current !== null) {
                throw current.refusal("nothing was staged or published")
              }
              return await this.#stage(view, confirmed, { structured: publication })
            },
          }
        : {}),
    }
  }

  /**
   * What keeps this authority from installing or confirming a new revision:
   * its own pending single-ref attempt (#12), or an unresolved group that
   * includes its ref (#32), with the revision the attempt or group was built
   * on and the typed refusal. `null` when neither; one local process then.
   */
  async #unresolvedHere(): Promise<Unresolved | null> {
    const listed = (
      await this.#git([
        "for-each-ref",
        "--format=%(refname) %(objectname)",
        this.#recovery.refs.pending,
        this.#groupBlock,
      ])
    ).stdout
      .toString("utf8")
      .split("\n")
      .map((line) => line.split(" "))
    const block = listed.find(([name]) => name === this.#groupBlock)?.[1]
    if (block !== undefined) {
      const group = await this.#groups.blockingRecord(this.#databaseRef.ref, block)
      const own = group.participants.find((entry) => entry.ref === this.#databaseRef.ref)
      return {
        // The group's base is served only for the same prefix of the very
        // repository the group recorded. Every spelling, including the
        // publishing remote name, must still resolve locally to the
        // recorded physical repository (real path, device, inode). A
        // group of another repository sharing the cache and the ref name
        // blocks this ref too, but its base is never served here.
        expectedRevision: async () => {
          if (own === undefined || own.prefix !== this.#prefix) return undefined
          const target = {
            cacheDir: this.#cacheDir,
            gitBinary: this.#gitBinary,
            remote: this.#remote,
          }
          const endpoint = group.endpoint
          // A GitHub group: this store's remote must be the exact recorded
          // canonical endpoint, unrewritten, in the same opted-in namespace.
          const same =
            "kind" in endpoint
              ? endpoint.refPrefix === this.#githubAtomicRefPrefix &&
                (await reachesGitHubEndpoint(target, endpoint.url))
              : await reachesRepositoryAt(target, endpoint)
          return same ? own.expectedRevision : undefined
        },
        refusal: (detail) => groupPendingError(group, this.#databaseRef.ref, detail),
      }
    }
    if (!listed.some(([name]) => name === this.#recovery.refs.pending)) return null
    const pending = await this.#recovery.readPending()
    if (pending === null) return null
    return {
      expectedRevision: async () => pending.expectedRevision,
      refusal: (detail) => pendingError(pending, detail),
    }
  }

  /**
   * Conditional publication, step 1: writes a candidate commit whose parent
   * is exactly the pinned revision (a root commit for an absent ref), with
   * the candidate's database files added and every other path of the pinned
   * tree preserved, and keeps it reachable through a private staging ref.
   *
   * The candidate must be the next batch of the base's database exactly (see
   * `#assertNextBatch`): an initialization of a revision without a database,
   * or journal segments that continue the base journal with a manifest that
   * lists them. Every candidate carries a random attempt identity, so two
   * attempts with identical inputs are distinct commits.
   *
   * A due visible snapshot (#11) must be at the candidate manifest's sequence.
   * It is written in the same candidate commit with the existing plaintext
   * snapshot layout and page sizing, and the candidate's snapshot area is
   * exactly that snapshot: files of table directories the snapshot no longer
   * writes (a dropped table, pages past its new page count) are removed, so
   * a reader never restores a table the state does not hold.
   */
  async #stage(
    base: PinnedHistoryView,
    confirmed: PinnedHistoryView | null,
    request: GitDbRevisionCandidate | { readonly structured: GitDbStructuredPublication },
    replacesConfirmed?: string,
  ): Promise<GitDbStagedRevision> {
    this.#assertNotLifecycleRetired()
    const structured = "structured" in request ? request.structured : null
    if ((structured !== null) !== this.#structuredJournal) {
      throw new ConfigError(
        structured === null
          ? `native Git store for ${this.#branch} was opened with journal "structured"; it never stages a SQL-journal candidate; nothing was staged or published`
          : `native Git store for ${this.#branch} writes SQL-text journals; open it with journal "structured" to stage a structured candidate; nothing was staged or published`,
      )
    }
    const candidate: GitDbRevisionCandidate | null =
      structured === null ? (request as GitDbRevisionCandidate) : null
    if (candidate !== null) {
      this.#assertNextBatch(base, candidate)
    } else {
      this.#assertNextStructured(base, structured as GitDbStructuredPublication)
    }
    const transaction = candidate?.transaction ?? structured?.transaction
    const migration = candidate?.migration ?? structured?.migration
    if (migration !== undefined) {
      this.#assertMigrationCreation(base, migration, transaction, replacesConfirmed)
    }
    if (transaction !== undefined) {
      if (typeof transaction.id !== "string" || !/^[0-9a-f]{32}$/.test(transaction.id)) {
        throw new GitDbStorageError(
          `native Git cannot stage a cross-database participant on ${this.#branch}: its transaction id must be 32 lowercase hexadecimal characters; nothing was staged or published`,
        )
      }
      // Readiness (no pending attempt, no unpublished local-first work) was
      // checked when the participant was claimed (`#assertGroupReady`); the
      // candidate cannot be published individually, and the group
      // publication (#31) must check it again under the publication lock.
    }
    // A pending publication of this authority is refused by the create-only
    // durable record in `publish()`, under the same-cache publication lock, so
    // a writer waiting behind a live publication still gets its typed outcome.
    const attemptId = randomBytes(16).toString("hex")
    const operation =
      candidate !== null
        ? candidate.compaction !== undefined
          ? "write"
          : candidate.mutations.length === 0
            ? "initialize"
            : "write"
        : (structured as GitDbStructuredPublication).files.length === 0
          ? "initialize"
          : "write"
    if (
      replacesConfirmed !== undefined &&
      (operation !== "initialize" || transaction !== undefined)
    ) {
      throw new ConfigError("recreating a deleted database requires explicit initialization")
    }
    const git = this.#gitRunner(DURABLE_WRITE_CONFIG)
    // Recovery must distinguish independent attempts even when their base, files,
    // author and commit timestamp are identical.
    let summary: string
    let entries: readonly NativeGitTreeEntry[]
    let removals: readonly string[] | undefined
    let segments: readonly SegmentId[] = []
    let checkpointed: GitDbRevisionCandidate | null = null
    const snapshot = (candidate ?? structured)?.visibleSnapshot !== undefined
    if (candidate !== null) {
      segments = candidate.mutations.map((mutation) => segmentIdForSequence(mutation.sequence))
      summary =
        candidate.compaction !== undefined
          ? `gitdb remote plaintext compact ${candidate.manifest.sequence}`
          : candidate.mutations.length === 0
            ? "gitdb remote plaintext initialize"
            : `gitdb remote plaintext batch ${candidate.manifest.sequence}`
      entries = this.#batchEntries({ ...candidate }, segments)
      // The proof follows the staged bytes, even if the caller reuses its
      // request object while Git writes the commit.
      if (snapshot) {
        const metadata = entries.find((entry) => entry.path === `${this.#prefix}/snapshot.json`)
        if (
          candidate.manifest.version === COMPACTED_SQL_MANIFEST_VERSION ||
          (metadata !== undefined &&
            parseVisibleSnapshotMetadata(metadata.content).checkpoint !== undefined)
        ) {
          checkpointed = candidate
        }
      }
      const obsoleteLogSegments =
        candidate.compaction === undefined || base.tree === null
          ? []
          : candidate.compaction.obsoleteSegments
              .map((segment) => `${this.#prefix}/log/${segment}.json`)
              .filter((path) => base.tree?.blobs.has(path) === true)
      const staleSnapshot = snapshot ? await this.#staleSnapshotPaths(base.tree, entries) : []
      const combined = [...new Set([...staleSnapshot, ...obsoleteLogSegments])]
      removals = combined.length === 0 ? undefined : combined
    } else {
      const publication = structured as GitDbStructuredPublication
      summary =
        operation === "initialize"
          ? "gitdb remote structured initialize"
          : `gitdb remote structured batch ${this.#structuredManifest(publication.manifest).sequence}`
      entries = this.#structuredEntries(publication)
      removals = await this.#structuredRemovals(base.tree, publication, entries)
    }
    const commit = await writeCandidateCommit(git, {
      base: base.revision,
      entries,
      env: this.#commitEnv,
      message: `${migration === undefined ? summary : `${summary} (migration)`}\n\nGitDB-Attempt: ${attemptId}${transaction === undefined ? "" : `\nGitDB-Transaction: ${transaction.id}`}${migration === undefined ? "" : `\n${migrationTrailers(migration)}`}`,
      ...(removals === undefined || removals.length === 0 ? {} : { removals }),
    })
    let staging: string | null = await this.#stagingRef("candidate", this.#revisionRefs.root)
    const held = await updateRefsAtomically(git, [`create ${staging} ${commit}`])
    if (held.exitCode !== 0) {
      throw new GitDbStorageError(
        `native Git could not stage candidate ${commit} of ${this.#branch}: ${held.stderr.trim()}`,
      )
    }
    const drop = async () => {
      if (staging !== null) {
        const ref = staging
        staging = null
        await this.#dropRef(ref)
      }
    }
    let view: PinnedHistoryView
    try {
      const tree = await this.#listTree(commit)
      // The candidate's read-back in one pass (#41): the manifest now; the
      // journal (SQL segments, or the structured files the engine compares)
      // and the snapshot metadata and pages when they are checked. Files the
      // candidate wrote beyond a small byte budget are read as before.
      const compared = new Set(structured?.files.map((file) => file.path) ?? [])
      const written = budgetedPaths(
        this.#prefix,
        entries,
        (path) => (snapshot && SNAPSHOT_PAGE.test(path)) || compared.has(path),
      )
      await this.#prefetchFiles(tree, [
        `${this.#prefix}/manifest.json`,
        ...segments.map((segment) => `${this.#prefix}/log/${segment}.json`),
        ...(snapshot ? this.#snapshotMetadataPaths(tree) : []),
        ...written,
      ])
      view = await this.#historyView(tree)
      // The candidate as written must extend its base like any later revision.
      assertDatabaseHistoryExtends(base, view, "base")
      // Every way to publish goes through a staged candidate, so a checkpoint
      // is proven here, whoever built it (#61). Ordinary candidates skip this.
      if (checkpointed !== null) {
        await assertCheckpointEquivalence(checkpointed, this.#sqlView(base), this.#sqlView(view))
      }
    } catch (error: unknown) {
      await drop()
      throw error
    }
    let attempted = false
    let published = false
    const reads = {
      manifest: view.manifest,
      readMutations: async (segments: readonly SegmentId[]) =>
        await this.#mutationsAt(view.tree, segments),
      readVisibleSnapshot: async () => await this.#visibleSnapshotAt(view.tree),
      segmentIdentity: view.segmentIdentity,
      visibleSnapshotIdentity: () => visibleSnapshotIdentity(view.tree, this.#prefix),
      ...this.#structuredReads(view),
    }
    const offer = () => {
      if (attempted) {
        throw new GitDbStorageError(
          `native Git candidate ${commit} of ${this.#branch} was already offered for publication; it is never retried`,
        )
      }
      attempted = true
    }
    const acknowledged = (): GitDbPinnedRevision => {
      published = true
      return {
        ...reads,
        confirm: async () => {
          await this.#confirmRevision(view, confirmed)
          await drop()
        },
        release: drop,
        revision: commit,
        // The next write on this handle is built on exactly this revision.
        stage: async (next) => await this.#stage(view, confirmed, next),
        ...(this.#structuredJournal
          ? {
              stageStructured: async (next: GitDbStructuredPublication) =>
                await this.#stage(view, confirmed, { structured: next }),
            }
          : {}),
      }
    }
    const staged: GitDbStagedRevision = {
      ...reads,
      // A staged candidate reads back an empty checkpoint too (see `GitDbStagedRevision`).
      readVisibleSnapshot: async () =>
        await this.#visibleSnapshotAt(view.tree, { emptyCheckpoint: true }),
      base: base.revision,
      discard: async () => {
        // A published candidate stays held until its pin is confirmed or released.
        if (!published) await drop()
      },
      publish: async () => {
        this.#assertNotLifecycleRetired()
        if (transaction !== undefined) {
          // A participant of a cross-database transaction is published only
          // by its group publication, never on its own.
          throw new GitDbRevisionWriteUnavailableError(
            `native Git candidate ${commit} of ${this.#branch} is a participant of cross-database transaction ${transaction.id} and is published only together with its group, never individually; nothing was published`,
          )
        }
        offer()
        await this.#publishExact(base.revision, commit, attemptId, operation, replacesConfirmed)
        return acknowledged()
      },
      revision: commit,
    }
    if (checkpointed !== null) {
      markCheckpointProven(staged)
    }
    if (transaction !== undefined) {
      // Only the group publisher (#31) reaches this, through
      // `nativeGitGroupAccess().candidate`, for exactly this store.
      groupCandidates.set(staged, {
        acknowledge: acknowledged,
        base: base.revision,
        commit,
        offer,
        store: this,
        transactionId: transaction.id,
      })
    }
    return staged
  }

  /** The SQL reads of a verified history view, for materializing it. */
  #sqlView(view: PinnedHistoryView): GitDbRevisionView {
    return {
      manifest: view.manifest,
      readMutations: async (segments) => await this.#mutationsAt(view.tree, segments),
      readVisibleSnapshot: async () => await this.#visibleSnapshotAt(view.tree),
      revision: view.revision,
      segmentIdentity: view.segmentIdentity,
    }
  }

  /**
   * Refuses a candidate that is not exactly the next batch of `base`'s
   * database: an initialization (no mutations, sequence 0, empty journal) of
   * a revision without one, or mutations numbered on from the base sequence
   * whose segments the candidate manifest appends to the base journal.
   */
  #assertNextBatch(base: PinnedHistoryView, candidate: GitDbRevisionCandidate): void {
    const refuse = (reason: string) =>
      new GitDbStorageError(
        `native Git cannot stage a candidate on ${base.revision ?? "(absent)"} of ${this.#branch}: ${reason}; nothing was staged or published`,
      )
    const manifest = candidate.manifest
    const snapshot = candidate.visibleSnapshot
    if (candidate.compaction !== undefined) {
      if (base.manifest === null) {
        throw refuse("cannot compact an uninitialized database")
      }
      if (candidate.transaction !== undefined || candidate.migration !== undefined) {
        throw refuse("compaction cannot be combined with a group transaction or migration")
      }
      if (candidate.mutations.length !== 0) {
        throw refuse("a compaction candidate cannot add journal segments")
      }
      if (snapshot === undefined || snapshot.sequence !== base.manifest.sequence) {
        throw refuse(
          `a compaction candidate must carry a visible snapshot at base sequence ${base.manifest.sequence}`,
        )
      }
      if (snapshot.checkpoint === undefined) {
        throw refuse("a compaction candidate must carry a faithful SQL checkpoint")
      }
      if (manifest.version !== COMPACTED_SQL_MANIFEST_VERSION) {
        throw refuse(
          `a compaction candidate must write manifest version ${COMPACTED_SQL_MANIFEST_VERSION}, got ${manifest.version}`,
        )
      }
      if (manifest.sequence !== base.manifest.sequence) {
        throw refuse(
          `a compaction candidate must keep base sequence ${base.manifest.sequence}, got ${manifest.sequence}`,
        )
      }
      if (manifest.logSegments.length !== 0) {
        throw refuse("a compaction candidate must empty manifest.logSegments")
      }
      const obsolete = candidate.compaction.obsoleteSegments
      if (
        base.manifest.logSegments.length === 0 ||
        obsolete.length !== base.manifest.logSegments.length ||
        obsolete.some((segment, index) => segment !== base.manifest?.logSegments[index])
      ) {
        throw refuse(
          "a compaction candidate must retire exactly the base manifest's listed segments",
        )
      }
      return
    }
    if (base.manifest?.version === COMPACTED_SQL_MANIFEST_VERSION) {
      if (manifest.version !== COMPACTED_SQL_MANIFEST_VERSION) {
        throw refuse(
          `writes on a compacted SQL database must keep manifest version ${COMPACTED_SQL_MANIFEST_VERSION}, got ${manifest.version}`,
        )
      }
      if (snapshot !== undefined && snapshot.checkpoint === undefined) {
        throw refuse(
          "a visible snapshot written to a compacted SQL database must carry a faithful SQL checkpoint",
        )
      }
    } else if (manifest.version === COMPACTED_SQL_MANIFEST_VERSION) {
      throw refuse(
        `manifest version ${COMPACTED_SQL_MANIFEST_VERSION} is reserved for compacted SQL databases`,
      )
    }
    if (snapshot !== undefined) {
      if (candidate.mutations.length === 0) {
        throw refuse("an initialization holds no visible snapshot")
      }
      if (snapshot.sequence !== manifest.sequence) {
        throw refuse(
          `its visible snapshot is at sequence ${snapshot.sequence ?? "(none)"}, not at its manifest sequence ${manifest.sequence}`,
        )
      }
    }
    if (candidate.mutations.length === 0) {
      if (base.manifest !== null) {
        throw refuse("it adds no journal segment to an existing database")
      }
      if (manifest.sequence !== 0 || manifest.logSegments.length > 0) {
        throw refuse("an initialization holds an empty journal at sequence 0")
      }
      return
    }
    const previous = base.manifest?.sequence ?? 0
    const journal = [
      ...(base.manifest?.logSegments ?? []),
      ...candidate.mutations.map((mutation) => segmentIdForSequence(mutation.sequence)),
    ]
    const numbered = candidate.mutations.every(
      (mutation, index) => mutation.sequence === previous + index + 1,
    )
    if (!numbered || manifest.sequence !== previous + candidate.mutations.length) {
      throw refuse(
        `its mutations and manifest sequence ${manifest.sequence} do not continue base sequence ${previous}`,
      )
    }
    if (
      manifest.logSegments.length !== journal.length ||
      manifest.logSegments.some((segment, index) => segment !== journal[index])
    ) {
      throw refuse("its manifest does not list the base journal followed by its new segments")
    }
  }

  /**
   * Conditional publication, step 2: one leased push that moves the database
   * ref from exactly the base revision to `commit` (create-if-absent for an
   * absent base). It runs under the same-cache Phase 2 boundary as
   * synchronous publication (`#whileLocalRefPublished`): unpublished
   * local-first commits or an unresolved local-first attempt on this remote
   * and branch refuse it before anything is pushed, and local-first commits
   * are locked out while it runs.
   *
   * Recovery (#12): under that lock, and before the push, the attempt (its
   * stable id, target, expected base and exact candidate) is durably recorded
   * as this authority's pending publication, create-only, which pins both
   * revisions. The outcome is settled under the same lock, so the next
   * publisher through the cache finds it settled: an acknowledged push is
   * committed (and the confirmed revision advances to the candidate); a
   * refusal of this first push is a definite non-commit (nothing earlier
   * could have landed); an unknown outcome stays pending for explicit
   * resolution (`resolvePendingPublication`). A failure of that local
   * bookkeeping never turns an acknowledged push into a failed write: the
   * attempt stays pending and resolution settles it from the remote.
   *
   * Outcomes are typed: a moved ref is a `GitDbRevisionConflictError` (with
   * what was observed afterwards), another refusal a
   * `GitDbPublicationRejectedError`, an unknown outcome a
   * `GitDbPublicationUncertainError`, another pending attempt a
   * `GitDbPublicationPendingError`. Nothing is forced or retried.
   */
  async #publishExact(
    expected: string | null,
    commit: string,
    attemptId: string,
    operation: "initialize" | "write",
    replacesConfirmed?: string,
  ): Promise<void> {
    const ref = this.#databaseRef.ref
    let afterRejection: GitDbObservedRevision | undefined
    let pinned: NativeGitPinnedRemoteEndpoint | undefined
    try {
      await this.#whileLocalRefPublished(expected, async () => {
        const recordedAt = new Date().toISOString()
        let pinnedBinding: NativeGitPinnedEndpointBinding | undefined
        if (this.#persistPendingPublication !== null) {
          await this.#recovery.assertCanRecord({
            attemptId,
            ...(replacesConfirmed === undefined ? {} : { replacesConfirmed }),
          })
          pinned = await this.#pinEndpoint(
            `native Git database ${this.#branch} (prefix ${this.#prefix})`,
          )
          const refused = await this.#unsupportedPushPolicy()
          if (refused !== null) {
            throw new ConfigError(
              `native Git persistPendingPublication cannot publish ${ref} (prefix ${this.#prefix}): ${refused}; nothing was recorded or pushed`,
            )
          }
          const candidateCommit = await this.#checkedHistoryGit(["cat-file", "commit", commit])
          verifyCandidateCommitPayload(candidateCommit, {
            attemptId,
            candidateRevision: commit,
            expectedRevision: expected,
          })
          pinnedBinding = {
            ...(pinned.kind === "local" ? { local: pinned.local } : {}),
            repository: pinned.repository,
          }
          const externalRecord: NativeGitExternalPendingPublication = Object.freeze({
            attemptId,
            candidateCommit: candidateCommit.toString("base64"),
            candidateRevision: commit,
            expectedRevision: expected,
            historyViolation: null,
            kind: "gitdb.externalRemotePublicationAttempt",
            ...(pinned.kind === "local"
              ? { localRepository: Object.freeze({ ...pinned.local }) }
              : {}),
            operation,
            prefix: this.#prefix,
            recordedAt,
            ref,
            repository: pinned.repository,
            version: 1,
          })
          try {
            await this.#persistPendingPublication(externalRecord)
          } catch (error: unknown) {
            throw new GitDbStorageError(
              `native Git external pending-publication persistence failed for attempt ${attemptId} of ${commit} to ${ref} (prefix ${this.#prefix}); nothing was recorded locally or pushed: ${error instanceof Error ? error.message : String(error)}`,
              { cause: error },
            )
          }
          const drift = await verifyPinnedRemoteEndpoint(
            { cacheDir: this.#cacheDir, gitBinary: this.#gitBinary },
            pinned,
          )
          if (drift !== null) {
            throw new GitDbStorageError(
              `native Git pinned remote endpoint changed during external pending-publication persistence for attempt ${attemptId}: ${drift}; nothing was recorded locally or pushed`,
            )
          }
          const policy = await this.#unsupportedPushPolicy()
          if (policy !== null) {
            throw new GitDbStorageError(
              `native Git client push policy changed during external pending-publication persistence for attempt ${attemptId}: ${policy}; nothing was recorded locally or pushed`,
            )
          }
        }
        const attempt = await this.#recovery.record({
          attemptId,
          candidate: commit,
          expected,
          operation,
          ...(pinnedBinding === undefined ? {} : { pinnedEndpoint: pinnedBinding }),
          recordedAt,
          ...(replacesConfirmed === undefined ? {} : { replacesConfirmed }),
        })
        try {
          await this.#pushExact(commit, expected, pinned)
        } catch (error: unknown) {
          const evidence =
            error instanceof NativeGitPublicationUncertainError || holdsCandidate(error)
              ? null
              : isLeaseConflict(error)
                ? "conflict"
                : error instanceof NativeGitPublicationRejectedError
                  ? "rejected"
                  : null
          if (evidence !== null) {
            // A stale lease is observed once (the existing post-rejection
            // fetch, reused for the error) and recorded with the outcome; a
            // hook or other refusal is not observed. The publication is
            // refused either way, whether or not the tip could be observed; a
            // failure to record that leaves the attempt pending for
            // resolution, never cleared.
            if (evidence === "conflict") {
              afterRejection = await this.#observeAfterRejection(pinned)
            }
            await this.#settleQuietly(attempt, evidence, outcomeObservation(afterRejection))
          }
          throw error
        }
        await this.#settleQuietly(attempt, "acknowledgement", {
          revision: commit,
          status: "observed",
        })
      })
    } catch (error: unknown) {
      if (error instanceof NativeGitPublicationUncertainError) {
        throw new GitDbPublicationUncertainError(
          `native Git publication ${attemptId} of ${commit} to ${ref} (prefix ${this.#prefix}) from ${expected ?? "(absent)"} has an unknown outcome; nothing was promoted and it was not retried; it stays recorded as pending until resolvePendingPublication() settles it: ${error.message}`,
          ref,
          expected,
          commit,
          { cause: error },
        )
      }
      // The lease is checked twice: by the client against the advertised ref
      // (`stale info`) and by the remote's locked compare-and-swap when two
      // pushes pass that check together (`incorrect old value provided`).
      if (isLeaseConflict(error)) {
        const observed = afterRejection ?? (await this.#observeAfterRejection(pinned))
        throw new GitDbRevisionConflictError(
          `native Git publication to ${ref} (prefix ${this.#prefix}) was rejected because the ref no longer holds ${expected ?? "(absent)"}; ${observed.status === "observed" ? `afterwards it held ${observed.revision ?? "(absent)"}` : `afterwards it could not be observed (${observed.reason})`}; nothing was published or retried`,
          ref,
          expected,
          observed,
          { cause: error },
        )
      }
      if (error instanceof NativeGitPublicationRejectedError) {
        throw new GitDbPublicationRejectedError(
          `native Git publication of ${commit} to ${ref} (prefix ${this.#prefix}) was rejected; nothing was published: ${error.message}`,
          ref,
          expected,
          { cause: error },
        )
      }
      throw error
    }
  }

  /** Settles an attempt whose outcome this process knows; bookkeeping failures leave it pending. */
  async #settleQuietly(
    attempt: NativeGitPendingPublication,
    evidence: NativeGitCommittedEvidence | NativeGitNotCommittedEvidence,
    observation: NativeGitOutcomeObservation,
  ): Promise<void> {
    await this.#recovery
      .settle(attempt, { evidence, observation }, this.#ancestryFor(attempt))
      .catch(() => undefined)
  }

  /**
   * Opt-in pooled Git smart HTTPS protocol v2 refresh fast-path (#65):
   * - Runs exact `ls-refs` directly against Git's `git-upload-pack` service
   *   (no REST ETag eventual-consistency gap, never reuses observed tips).
   * - On unchanged tip (`observedOid === confirmed`), returns immediately with
   *   zero network Git processes ONLY when `input.target` (if any) is already
   *   satisfied by `confirmed`.
   * - On an advance, uses already-cached commits or bounded `command=fetch`
   *   validated by `git index-pack --stdin --strict --fix-thin` into a private
   *   staging ref.
   * - Falls back to validated native `git fetch` on ineligibility, changed
   *   bindings, custom Git HTTP transport settings, absent ref, target needing
   *   validation, budget limits, malformed frames, or any error.
   */
  async #tryGitHubRefreshPin(
    confirmed: string | null,
    input: GitDbPinRevisionInput,
  ): Promise<{ readonly revision: string; readonly staging: string | null } | null> {
    const transport = this.#githubTransport
    if (transport === null) return null
    const check = await transport.checkRef()
    if (check.status === "fallback") return null
    const observedOid = check.oid
    if (confirmed !== null && observedOid === confirmed) {
      if (
        input.target === undefined ||
        input.target === confirmed ||
        ((await this.#hasLocalCommit(input.target)) &&
          (await this.#isAncestor(input.target, confirmed)))
      ) {
        return { revision: confirmed, staging: null }
      }
      // `target` needs authoritative native validation: fall back to `git fetch`.
      return null
    }
    let ready = false
    if (await this.#hasLocalCommit(observedOid)) {
      ready = await verifyRawCommitConnectivity({
        cacheDir: this.#cacheDir,
        gitBinary: this.#gitBinary,
        tipOid: observedOid,
        trustedStopOid: confirmed,
      })
      if (!ready) {
        // Incomplete or unverifiable locally present commit: fall back safely
        // to native `git fetch` rather than promoting an incomplete tip.
        return null
      }
    } else if (confirmed !== null && transport.packFetchEnabled) {
      const imported = await transport.fetchPack({
        durableConfig: DURABLE_WRITE_CONFIG,
        haveOid: confirmed,
        wantOid: observedOid,
      })
      ready = imported.status === "imported"
    }
    if (!ready) return null
    if (input.target !== undefined && input.target !== observedOid) {
      const targetOk =
        (await this.#hasLocalCommit(input.target)) &&
        (await this.#isAncestor(input.target, observedOid))
      if (!targetOk) return null
    }
    const staging = await this.#stagingRef("fetch", this.#revisionRefs.root)
    const held = await updateRefsAtomically(this.#gitRunner(), [`create ${staging} ${observedOid}`])
    if (held.exitCode !== 0) {
      await this.#dropRef(staging).catch(() => undefined)
      return null
    }
    return { revision: observedOid, staging }
  }

  /**
   * Returns URL-scoped `-c http.<url>.proactiveAuth=basic` only when
   * `proactiveAuth` is opted in and the remote resolves to a verified direct
   * GitHub HTTPS endpoint (matching `pinned`, when present).
   */
  async #proactiveAuthConfig(pinned?: NativeGitPinnedRemoteEndpoint): Promise<readonly string[]> {
    if (!this.#proactiveAuth) return []
    const direct = await directGitHubEndpoint({
      cacheDir: this.#cacheDir,
      gitBinary: this.#gitBinary,
      remote: this.#remote,
    })
    if ("problem" in direct) return []
    if (pinned !== undefined && canonicalGitHubEndpoint(pinned.endpoint) !== direct.canonical) {
      return []
    }
    const targetUrl = pinned !== undefined ? pinned.endpoint : this.#remote
    return ["-c", `http.${targetUrl}.proactiveAuth=basic`]
  }

  async #hasLocalCommit(oid: string): Promise<boolean> {
    if (this.#plumbing !== null) {
      try {
        const obj = await this.#plumbing.readObject(oid)
        if (obj !== null) return obj.type === "commit"
        return false
      } catch {
        // Fall through to rev-parse below.
      }
    }
    const res = await runGitAllowFailure(
      ["--git-dir", this.#cacheDir, "rev-parse", "--verify", "--quiet", `${oid}^{commit}`],
      { gitBinary: this.#gitBinary },
    )
    return res.exitCode === 0 && res.stdout.toString("utf8").trim() === oid
  }

  /** Fetches the ref once after a rejection, into a private staging ref, to report what it holds. */
  async #observeAfterRejection(
    pinned?: NativeGitPinnedRemoteEndpoint,
  ): Promise<GitDbObservedRevision> {
    if (pinned !== undefined) {
      const pin = `${this.#revisionRefs.root}/external-observe/${Date.now()}-${randomBytes(8).toString("hex")}/${this.#databaseRef.stagingSuffix}`
      try {
        return { revision: await this.#fetchPinnedForObservation(pinned, pin), status: "observed" }
      } catch (error: unknown) {
        return {
          reason: error instanceof Error ? error.message : String(error),
          status: "unknown",
        }
      } finally {
        await this.#dropRef(pin)
      }
    }
    const staging = await this.#stagingRef("fetch", this.#revisionRefs.root)
    try {
      return { revision: await this.#fetch(staging), status: "observed" }
    } catch (error: unknown) {
      return { reason: error instanceof Error ? error.message : String(error), status: "unknown" }
    } finally {
      await this.#dropRef(staging)
    }
  }

  /**
   * The database-level view of a commit's tree (`null`: the absent ref). A
   * tree with no files under the prefix holds no database (`manifest: null`);
   * one whose files do not form a database fails with
   * `GitDbDatabaseLayoutError`, so it is never opened as empty or
   * initialized over.
   */
  async #historyView(tree: PinnedTree | null): Promise<PinnedHistoryView> {
    if (this.#structuredJournal) {
      const { bytes, manifest } = await this.#structuredManifestAt(tree)
      return {
        manifest: manifest === null ? null : journalPosition(manifest),
        revision: tree?.commit ?? null,
        segmentIdentity: (segment) => tree?.blobs.get(`${this.#prefix}/${segmentPath(segment)}`),
        structuredManifest: bytes,
        tree,
      }
    }
    const manifest = await this.#databaseManifestAt(tree)
    return {
      manifest,
      revision: tree?.commit ?? null,
      segmentIdentity: (segment) => tree?.blobs.get(`${this.#prefix}/log/${segment}.json`),
      tree,
    }
  }

  /**
   * Structured mode: the version 3 manifest of a commit's tree and its bytes
   * (`null` for a tree without any file under the prefix). A SQL-journal
   * database is refused (`GitDbJournalFormatError`, mixed history).
   * The manifest and its required documents use SPEC.md §12 categories;
   * prefix and mixed-format layout errors keep their own diagnostics.
   */
  async #structuredManifestAt(
    tree: PinnedTree | null,
  ): Promise<{ readonly bytes: string | null; readonly manifest: StructuredManifest | null }> {
    if (tree === null) return { bytes: null, manifest: null }
    const path = `${this.#prefix}/manifest.json`
    const invalidJournal = (
      category: GitDbStructuredJournalErrorCategory,
      detail: string,
      cause?: unknown,
    ) =>
      new GitDbJournalFormatError(
        `native Git revision ${tree.commit} of ${this.#branch} (prefix ${this.#prefix}) has an invalid structured journal (${category}: ${detail}); nothing was installed or written`,
        "invalidJournal",
        { category, cause },
      )
    let bytes: string | null
    try {
      bytes = (await this.#readStructuredFiles(tree, ["manifest.json"]))[0] ?? null
    } catch (error: unknown) {
      if (error instanceof StructuredFormatError) {
        throw invalidJournal(error.category, error.message, error)
      }
      if (
        error instanceof GitDbDatabaseLayoutError ||
        error instanceof NativeGitLocalStateCorruptError
      ) {
        throw error
      }
      throw this.#layout(tree.commit, "manifestMalformed", `its ${path} is malformed`, error)
    }
    if (bytes === null) {
      if (tree.blobs.size > 0) {
        throw this.#layout(
          tree.commit,
          "manifestMissing",
          `it has ${tree.blobs.size} file(s) under ${this.#prefix}/ but no manifest.json`,
        )
      }
      return { bytes: null, manifest: null }
    }
    let classified: ReturnType<typeof classifyManifest>
    try {
      classified = classifyManifest(bytes)
    } catch (error: unknown) {
      if (error instanceof StructuredFormatError) {
        throw invalidJournal(error.category, error.message, error)
      }
      throw this.#layout(tree.commit, "manifestMalformed", `its ${path} is malformed`, error)
    }
    const logFiles = this.#logFiles(tree)
    if (classified.kind === "sql") {
      // M5: a SQL manifest beside structured artifacts is corrupt, never a
      // SQL database (nor an empty structured one).
      const structured = logFiles.filter((path) => STRUCTURED_ARTIFACT.test(path))
      if (structured.length > 0) {
        throw this.#layout(
          tree.commit,
          "journalMalformed",
          `its manifest version ${classified.version} is a SQL-journal manifest beside structured journal artifacts (${describePaths(structured)}); mixed history is unsupported`,
        )
      }
      throw new GitDbJournalFormatError(
        `native Git revision ${tree.commit} of ${this.#branch} (prefix ${this.#prefix}) holds a SQL-journal database (manifest version ${classified.version}); this store was opened with journal "structured" and never reads or extends it; nothing was installed or written`,
        "sqlJournal",
      )
    }
    const manifest = classified.manifest
    for (const segment of manifest.logSegments) {
      if (!tree.blobs.has(`${this.#prefix}/${segmentPath(segment)}`)) {
        throw invalidJournal(
          "sequence",
          `its manifest lists structured journal segment ${segment}, which it does not hold`,
        )
      }
    }
    if (
      manifest.journal.checkpoint !== null &&
      !tree.blobs.has(`${this.#prefix}/${CHECKPOINT_HEAD_PATH}`)
    ) {
      throw invalidJournal("sequence", "its manifest names a checkpoint it does not hold")
    }
    this.#assertStructuredLogFiles(tree.commit, manifest, logFiles)
    return { bytes, manifest }
  }

  /** Paths under the prefix's `log/` directory of a tree, relative to the prefix. */
  #logFiles(tree: PinnedTree): readonly string[] {
    const root = `${this.#prefix}/`
    const files: string[] = []
    for (const path of tree.blobs.keys()) {
      if (path.startsWith(`${root}log/`)) files.push(path.slice(root.length))
    }
    return files
  }

  /**
   * M1–M5: every document under `log/` belongs to the manifest's journal. A
   * SQL-journal segment is mixed history; a structured envelope the manifest
   * neither lists nor retains at or before its checkpoint, checkpoint
   * documents without a checkpoint (an empty database has neither, M3) and
   * any other file are refused, so the database is never opened as one that
   * omits them.
   */
  #assertStructuredLogFiles(
    commit: string,
    manifest: StructuredManifest,
    logFiles: readonly string[],
  ): void {
    const listed = new Set(manifest.logSegments)
    const checkpoint = manifest.journal.checkpoint
    const retainedThrough = checkpoint === null ? null : segmentName(checkpoint.sequence)
    const sql: string[] = []
    const orphans: string[] = []
    for (const path of logFiles) {
      const envelope = /^log\/([0-9]{20})\.structured\.json$/.exec(path)?.[1]
      if (envelope !== undefined) {
        // Zero-padded 20-digit names compare in sequence order.
        const retained = retainedThrough !== null && envelope <= retainedThrough
        if (!listed.has(envelope) && !retained) orphans.push(path)
      } else if (path === CHECKPOINT_HEAD_PATH || CHECKPOINT_PAGE.test(path)) {
        if (checkpoint === null) orphans.push(path)
      } else if (/^log\/[0-9]{20}\.json$/.test(path)) {
        sql.push(path)
      } else {
        orphans.push(path)
      }
    }
    if (sql.length > 0) {
      throw this.#layout(
        commit,
        "journalMalformed",
        `its version 3 manifest sits beside SQL-journal segments (${describePaths(sql)}); mixed history is unsupported`,
      )
    }
    if (orphans.length > 0) {
      throw this.#layout(
        commit,
        "journalMalformed",
        `it holds journal files its version 3 manifest (sequence ${manifest.sequence}) does not account for (${describePaths(orphans)})`,
      )
    }
  }

  /** Structured mode: the structured documents of a pinned view (see `GitDbRevisionView.structured`). */
  #structuredReads(view: PinnedHistoryView): {
    readonly structured?: GitDbStructuredRevisionView
  } {
    if (!this.#structuredJournal) return {}
    const tree = view.tree
    return {
      structured: {
        manifest: view.structuredManifest ?? null,
        readFile: async (path: string) =>
          (await this.#readStructuredFiles(tree, [path]))[0] ?? null,
        readFiles: async (paths: readonly string[], options?: GitDbReadFilesOptions) =>
          await this.#readStructuredFiles(tree, paths, options),
        fileIdentity: (path: string) => {
          assertDatabaseRelativePath(path)
          return tree?.blobs.get(`${this.#prefix}/${path}`)
        },
      },
    }
  }

  /**
   * Structured mode: stored bytes of database files of one tree (paths
   * relative to the prefix), in request order, `null` for an absent file,
   * read in one `cat-file --batch` pass. Text is strict UTF-8 (SPEC.md §3):
   * invalid bytes are refused and a byte-order mark is kept. In `localFirst`
   * mode a listed object missing from the cache is corrupt local state.
   * With `options.maxBytes`, files that together hold more stored bytes are
   * refused with `GitBlobBatchLimitError` before the next one is buffered.
   */
  async #readStructuredFiles(
    tree: PinnedTree | null,
    paths: readonly string[],
    options: GitDbReadFilesOptions = {},
  ): Promise<readonly (string | null)[]> {
    const blobs: string[] = []
    const slots = paths.map((path) => {
      assertDatabaseRelativePath(path)
      const blob = tree?.blobs.get(`${this.#prefix}/${path}`)
      if (blob !== undefined) blobs.push(blob)
      return blob
    })
    // Files a structured candidate's read-back already fetched (#41) are
    // decoded from those bytes, in order, exactly as below.
    const kept = tree === null ? undefined : this.#treeFiles.get(tree)
    if (kept !== undefined && blobs.length > 0) {
      const listed = paths
        .map((path) => `${this.#prefix}/${path}`)
        .filter((path) => tree?.blobs.has(path) === true)
      const cached = listed.map((path) => kept.get(path))
      if (cached.every((content) => content !== undefined)) {
        const bytes = cached.reduce((sum, content) => sum + (content as Buffer).length, 0)
        if (options.maxBytes !== undefined && bytes > options.maxBytes) {
          throw new GitBlobBatchLimitError(
            `the requested files hold ${bytes} bytes, above the read budget of ${options.maxBytes} bytes`,
          )
        }
        for (const path of listed) kept.delete(path)
        const decoded = cached.map((content, index) =>
          decodeStoredText(content as Buffer, `object ${blobs[index]}`),
        )
        let at = 0
        return slots.map((blob) => (blob === undefined ? null : (decoded[at++] as string)))
      }
    }
    let contents: string[]
    try {
      contents = await readGitBlobs(
        blobs,
        (content, id) => decodeStoredText(content, `object ${id}`),
        {
          gitBinary: this.#gitBinary,
          gitDir: this.#cacheDir,
          ...(options.maxBytes === undefined ? {} : { maxTotalBytes: options.maxBytes }),
        },
      )
    } catch (error: unknown) {
      if (this.#mode === "localFirst" && isMissingObject(error)) {
        throw this.#corrupt(tree, "a structured journal object is missing from the cache", error)
      }
      throw error
    }
    let next = 0
    return slots.map((blob) => (blob === undefined ? null : (contents[next++] as string)))
  }

  #structuredManifest(bytes: string): StructuredManifest {
    const classified = classifyManifest(bytes)
    if (classified.kind !== "structured") {
      throw new GitDbStorageError("a structured publication carries a SQL manifest")
    }
    return classified.manifest
  }

  /**
   * Refuses a structured publication that is not exactly the next
   * transaction of `base`'s structured database (or its creation): the
   * manifest continues the base sequence, the publication adds exactly one
   * envelope, named by the new sequence and new to the tree, the manifest
   * lists the base journal followed by it (or, with a checkpoint at the new
   * sequence, nothing), and the visible snapshot is at the new sequence.
   */
  #assertNextStructured(base: PinnedHistoryView, publication: GitDbStructuredPublication): void {
    const refuse = (reason: string) =>
      new GitDbStorageError(
        `native Git cannot stage a structured candidate on ${base.revision ?? "(absent)"} of ${this.#branch}: ${reason}; nothing was staged or published`,
      )
    let manifest: StructuredManifest
    try {
      manifest = this.#structuredManifest(publication.manifest)
    } catch (error: unknown) {
      throw refuse(`its manifest is not a canonical version 3 manifest (${String(error)})`)
    }
    const { files, segment } = classifyStructuredFiles(
      publication,
      refuse,
      publication.migration !== undefined,
    )
    if (publication.migration !== undefined) {
      this.#assertMigratedStructured(base, publication, manifest, segment, refuse)
      return
    }
    if (publication.expectedSequence === null) {
      if (base.manifest !== null) throw refuse("it creates a database where one exists")
    } else if (base.manifest?.sequence !== publication.expectedSequence) {
      throw refuse(
        `it is built on sequence ${publication.expectedSequence}, not on the base sequence ${base.manifest?.sequence ?? "(none)"}`,
      )
    }
    const previous = base.manifest?.sequence ?? 0
    if (segment === null) {
      if (publication.expectedSequence !== null || manifest.sequence !== 0 || files.length > 0) {
        throw refuse("only an initialization adds no envelope, at sequence 0 with no files")
      }
      if (publication.visibleSnapshot !== undefined || (publication.removals ?? []).length > 0) {
        throw refuse("an initialization holds no visible snapshot and removes nothing")
      }
      return
    }
    if (segment !== segmentName(manifest.sequence) || manifest.sequence <= previous) {
      throw refuse(
        `its envelope ${segment} does not end at its manifest sequence ${manifest.sequence}`,
      )
    }
    if (base.tree?.blobs.has(`${this.#prefix}/${segmentPath(segment)}`) === true) {
      throw refuse(`segment ${segment} already exists`)
    }
    const checkpoint = manifest.journal.checkpoint
    const listed = manifest.logSegments.join(",")
    if (checkpoint !== null && checkpoint.sequence === manifest.sequence) {
      if (listed !== "" || !files.some((file) => file.path === CHECKPOINT_HEAD_PATH)) {
        throw refuse("a checkpoint at the new sequence lists no segment and is written with it")
      }
    } else {
      const expected = [...(base.manifest?.logSegments ?? []), segment].join(",")
      if (listed !== expected) {
        throw refuse("its manifest does not list the base journal followed by its envelope")
      }
      if (files.some((file) => file.path !== segmentPath(segment))) {
        throw refuse("it writes checkpoint documents without a new checkpoint")
      }
    }
    if (
      publication.visibleSnapshot !== undefined &&
      publication.visibleSnapshot.sequence !== manifest.sequence
    ) {
      throw refuse("its visible snapshot is not at its manifest sequence")
    }
  }

  /**
   * A structured migration creation (#37, SPEC.md §18): on an absent ref,
   * a version 3 manifest with a migrated origin and no
   * envelope, holding either nothing at sequence 0 or exactly a checkpoint at
   * the manifest sequence (head and pages, no listed segment) and, at that
   * sequence, an optional visible snapshot.
   */
  #assertMigratedStructured(
    base: PinnedHistoryView,
    publication: GitDbStructuredPublication,
    manifest: StructuredManifest,
    segment: string | null,
    refuse: (reason: string) => Error,
  ): void {
    if (publication.expectedSequence !== null || base.revision !== null) {
      throw refuse("a migration creates a database only on an absent ref")
    }
    if (manifest.journal.origin.kind !== "migrated") {
      throw refuse("a migration creation carries a migrated manifest origin")
    }
    if (segment !== null || manifest.logSegments.length > 0) {
      throw refuse("a migration creation holds no transaction envelope")
    }
    if ((publication.removals ?? []).length > 0)
      throw refuse("a migration creation removes nothing")
    const checkpoint = manifest.journal.checkpoint
    if (manifest.sequence === 0) {
      if (checkpoint !== null || publication.files.length > 0) {
        throw refuse("a migration at sequence 0 holds no checkpoint")
      }
      if (publication.visibleSnapshot !== undefined) {
        throw refuse("a migration at sequence 0 holds no visible snapshot")
      }
      return
    }
    if (
      checkpoint?.sequence !== manifest.sequence ||
      !publication.files.some((file) => file.path === CHECKPOINT_HEAD_PATH)
    ) {
      throw refuse("a migration creation writes a checkpoint at its manifest sequence")
    }
    if (
      publication.visibleSnapshot !== undefined &&
      publication.visibleSnapshot.sequence !== manifest.sequence
    ) {
      throw refuse("its visible snapshot is not at its manifest sequence")
    }
  }

  /**
   * A migration candidate (#37) creates a database on an absent ref (so its
   * publication is create-if-absent): never on an existing revision, even one
   * with no file under the prefix, never as a cross-database participant, never as the
   * recreation of a deleted database, and its provenance must be well formed.
   */
  #assertMigrationCreation(
    base: PinnedHistoryView,
    migration: GitDbMigrationProvenance,
    transaction: { readonly id: string } | undefined,
    replacesConfirmed: string | undefined,
  ): void {
    const refuse = (reason: string) =>
      new GitDbStorageError(
        `native Git cannot stage a migration candidate on ${base.revision ?? "(absent)"} of ${this.#branch}: ${reason}; nothing was staged or published`,
      )
    // Create-if-absent only (SPEC.md §18): an existing ref is a conflict even
    // with no file under this prefix (it may be another database's ref).
    if (base.revision !== null) throw refuse("a migration creates its ref, and the ref exists")
    if (transaction !== undefined) throw refuse("a migration is never a cross-database participant")
    if (replacesConfirmed !== undefined)
      throw refuse("a migration never recreates a deleted database")
    const problem = migrationProvenanceProblem(migration)
    if (problem !== null) throw refuse(problem)
  }

  #structuredEntries(publication: GitDbStructuredPublication): readonly NativeGitTreeEntry[] {
    return [
      ...publication.files.map((file) => {
        assertDatabaseRelativePath(file.path)
        return { content: file.content, path: `${this.#prefix}/${file.path}` }
      }),
      { content: publication.manifest, path: `${this.#prefix}/manifest.json` },
      ...(publication.visibleSnapshot === undefined
        ? []
        : githubVisibleSnapshotEntries(
            this.#prefix,
            publication.visibleSnapshot,
            this.#pageSizeBytes,
          )),
    ]
  }

  async #structuredRemovals(
    tree: PinnedTree | null,
    publication: GitDbStructuredPublication,
    entries: readonly NativeGitTreeEntry[],
  ): Promise<readonly string[]> {
    const removals = (publication.removals ?? []).map((path) => {
      if (!/^log\/checkpoint\/[0-9a-f]{64}\.json$/.test(path)) {
        throw new GitDbStorageError(
          `a structured publication removes only superseded checkpoint pages, not ${path}`,
        )
      }
      return `${this.#prefix}/${path}`
    })
    const present = removals.filter((path) => tree?.blobs.has(path) === true)
    return publication.visibleSnapshot === undefined
      ? present
      : [...present, ...(await this.#staleSnapshotPaths(tree, entries))]
  }

  #refuseSqlJournal(operation: string): void {
    if (this.#structuredJournal) {
      throw new ConfigError(
        `native Git store for ${this.#branch} was opened with journal "structured": ${operation} reads or writes SQL-text journals and is refused; nothing was read or written`,
      )
    }
  }

  async readStructuredLayout(): Promise<GitDbStructuredLayout> {
    if (!this.#structuredJournal) {
      throw new ConfigError(
        `native Git store for ${this.#branch} writes SQL-text journals; open it with journal "structured" to read a structured layout`,
      )
    }
    if (this.#mode === "remoteAuthoritative") {
      throw new ConfigError(
        'native Git publication "remoteAuthoritative" reads only pinned revisions: open it with GitDb.open, or call pinRevision',
      )
    }
    const tree = await this.#load()
    try {
      const { bytes } = await this.#structuredManifestAt(tree)
      return {
        manifest: bytes,
        readFiles: async (paths: readonly string[]) => await this.#readStructuredFiles(tree, paths),
      }
    } catch (error: unknown) {
      if (this.#mode === "localFirst" && error instanceof GitDbDatabaseLayoutError) {
        throw this.#corrupt(tree, error.message, error)
      }
      throw error
    }
  }

  /**
   * Structured mode, `sync` and `localFirst`: one commit holding the
   * publication's manifest, journal documents and due visible snapshot,
   * conditioned on the base manifest sequence at the commit it is built on.
   */
  async commitStructured(publication: GitDbStructuredPublication): Promise<void> {
    if (!this.#structuredJournal) {
      throw new ConfigError(
        `native Git store for ${this.#branch} writes SQL-text journals; open it with journal "structured" to commit a structured publication`,
      )
    }
    if (publication.transaction !== undefined) {
      throw new GitDbStorageError(
        "a cross-database participant is staged on a pinned revision, never committed directly",
      )
    }
    if (publication.migration !== undefined) {
      throw new GitDbStorageError(
        `a migration creation (#37) of ${this.#branch} is published only through a pinned revision of a "remoteAuthoritative" store, never committed directly; nothing was written`,
      )
    }
    await this.#publish(async (base) => {
      const view = await this.#historyView(base)
      this.#assertNextStructured(view, publication)
      const entries = this.#structuredEntries(publication)
      const sequence = this.#structuredManifest(publication.manifest).sequence
      return {
        entries,
        message: `gitdb ${this.#messageMode()} structured ${publication.files.length === 0 ? "initialize" : `batch ${sequence}`}`,
        removals: await this.#structuredRemovals(base, publication, entries),
      }
    })
  }

  async #databaseManifestAt(tree: PinnedTree | null): Promise<GitDbManifest | null> {
    if (tree === null) {
      return null
    }
    const path = `${this.#prefix}/manifest.json`
    const payload = await this.#readNullable(tree, path)
    if (payload === null) {
      if (tree.blobs.size > 0) {
        throw this.#layout(
          tree.commit,
          "manifestMissing",
          `it has ${tree.blobs.size} file(s) under ${this.#prefix}/ but no manifest.json`,
        )
      }
      return null
    }
    let manifest: GitDbManifest
    try {
      manifest = parseRevisionManifest(payload)
    } catch (error: unknown) {
      throw this.#layout(tree.commit, "manifestMalformed", `its ${path} is malformed`, error)
    }
    for (const segment of manifest.logSegments) {
      if (!tree.blobs.has(`${this.#prefix}/log/${segment}.json`)) {
        throw this.#layout(
          tree.commit,
          "journalIncomplete",
          `its manifest lists journal segment ${segment}, which it does not hold`,
        )
      }
    }
    return manifest
  }

  #layout(
    revision: string,
    problem: GitDbDatabaseLayoutProblem,
    detail: string,
    cause?: unknown,
  ): GitDbDatabaseLayoutError {
    return new GitDbDatabaseLayoutError(
      `native Git revision ${revision} of ${this.#branch} does not hold a usable database (prefix ${this.#prefix}): ${detail}; nothing was installed or written`,
      problem,
      revision,
      cause === undefined ? undefined : { cause },
    )
  }

  /**
   * The confirmed revision of this cache with its database, or `null` when
   * none was confirmed. A confirmed revision whose ref, commit, tree or
   * manifest cannot be read fails with `GitDbRevisionCacheMissError`
   * (`unreadable`) without any network operation; the ref is left as found.
   * `known` and `also` reuse a view already read for the same commit (trees
   * are immutable, so the view of a commit never changes).
   */
  async #confirmedHistory(
    known: PinnedHistoryView | null,
    also?: PinnedHistoryView,
  ): Promise<PinnedHistoryView | null> {
    const ref = this.#revisionRefs.confirmed
    const unreadable = (detail: string, cause: unknown) =>
      new GitDbRevisionCacheMissError(
        `native Git cache ${this.#cacheDir} confirmed revision${detail} of ${this.#branch} (prefix ${this.#prefix}) cannot be read: ${cause instanceof Error ? cause.message : String(cause)}; ${ref} was left unchanged`,
        "unreadable",
        { cause },
      )
    let commit: string | null
    try {
      commit = await this.#readLocalStateRef(ref)
    } catch (error: unknown) {
      throw unreadable("", error)
    }
    if (commit === null) {
      return null
    }
    if (known !== null && known.revision === commit) {
      return known
    }
    if (also !== undefined && also.revision === commit) {
      return also
    }
    try {
      const tree = await this.#listTree(commit)
      await this.#prefetchOpen(tree)
      return await this.#historyView(tree)
    } catch (error: unknown) {
      throw unreadable(` ${commit}`, error)
    }
  }

  /** Refuses an observed revision that is not an append-only continuation of verified history. */
  async #assertRevisionHistory(
    observed: string | null,
    confirmed: string | null,
    input: GitDbPinRevisionInput,
  ): Promise<void> {
    const bases = new Set<string>()
    if (confirmed !== null) bases.add(confirmed)
    if (input.installed !== undefined && input.installed !== null) bases.add(input.installed)
    for (const base of bases) {
      if (observed === null) {
        throw new GitDbRevisionHistoryError(
          `native Git observed that ${this.#branch} was deleted from the remote after revision ${base} was verified; the installed state is unchanged`,
          "deleted",
          base,
          null,
        )
      }
      if (base !== observed && !(await this.#isKnownAncestor(base, observed))) {
        throw new GitDbRevisionHistoryError(
          `native Git observed revision ${observed} of ${this.#branch}, which does not descend from verified revision ${base} (the remote history was rewritten); the installed state is unchanged`,
          "rewritten",
          base,
          observed,
        )
      }
    }
    const target = input.target
    if (target !== undefined && target !== observed) {
      const valid = /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(target)
      if (!valid || observed === null || !(await this.#isKnownAncestor(target, observed))) {
        throw new GitDbRevisionTargetError(
          `native Git refresh target ${target} is not in the verified history of ${this.#branch} at ${observed ?? "(absent)"}; nothing was installed`,
          target,
          observed,
        )
      }
    }
  }

  /** `merge-base --is-ancestor`, treating a commit absent from the cache as not an ancestor. */
  async #isKnownAncestor(commit: string, descendant: string): Promise<boolean> {
    if ((await this.#resolveRef(commit)) !== commit) {
      return false
    }
    return await this.#isAncestor(commit, descendant)
  }

  /**
   * Advances the confirmed-revision ref to `revision` by compare-and-swap. A
   * confirmed revision that already contains it is kept; one that `revision`
   * does not descend from (a rewrite observed by another handle) refuses it,
   * and so does a newer confirmed revision (`checked` is the one the pin was
   * validated against) whose database `revision` does not extend.
   */
  async #confirmRevision(
    pinned: PinnedHistoryView,
    checked: PinnedHistoryView | null,
  ): Promise<void> {
    const revision = pinned.revision
    const ref = this.#revisionRefs.confirmed
    const git = this.#gitRunner(DURABLE_WRITE_CONFIG)
    let checkedBase = checked
    for (let attempt = 0; attempt < CONFIRM_ATTEMPTS; attempt += 1) {
      // A settled publication already advanced the confirmed ref to exactly
      // the pinned revision: its view is the one just read, not read again.
      const known = await this.#confirmedHistory(checkedBase, pinned)
      const current = known?.revision ?? null
      if (revision === null) {
        if (current === null) return
        throw new GitDbRevisionHistoryError(
          `native Git could not confirm the absent ${this.#branch}: revision ${current} was confirmed meanwhile`,
          "deleted",
          current,
          null,
        )
      }
      if (current === revision) return
      if (current !== null) {
        // Commit history is acyclic: a proper ancestor of `revision` never
        // contains it, so the common advance needs one ancestry check (#41).
        const advances = await this.#isAncestor(current, revision)
        if (!advances && (await this.#isAncestor(revision, current))) return
        if (!advances) {
          throw new GitDbRevisionHistoryError(
            `native Git could not confirm revision ${revision} of ${this.#branch}: it does not descend from confirmed revision ${current}`,
            "rewritten",
            current,
            revision,
          )
        }
        // Another handle confirmed a newer base meanwhile: the pinned
        // database must extend that one as well before it replaces it.
        if (known !== null && known !== checkedBase) {
          assertDatabaseHistoryExtends(known, pinned, "confirmed")
          checkedBase = known
        }
      }
      // A read never promotes past a pending publication of this authority:
      // the confirmation is conditioned on there being none (verified under
      // the same ref transaction, so it is race-safe with a new record).
      const result = await updateRefsAtomically(git, [
        `update ${ref} ${revision} ${current ?? "0".repeat(revision.length)}`,
        `verify ${this.#recovery.refs.pending} ${"0".repeat(revision.length)}`,
        // Nor past an unresolved group that includes this ref (#32).
        `verify ${this.#groupBlock} ${"0".repeat(revision.length)}`,
      ])
      if (result.exitCode === 0) return
      const pending = await this.#recovery.readPending()
      if (pending !== null) {
        throw pendingError(pending, `revision ${revision} was not recorded as confirmed`)
      }
      await this.#assertNoGroupBlock(`revision ${revision} was not recorded as confirmed`)
      // Verifying an absent group block creates a lock under the shared
      // blocks directory. A concurrent confirmation can remove that empty
      // directory while Git prepares this transaction. Retry the entire CAS.
      if (
        !isRefValueMismatch(result.stderr) &&
        !isRefLockContention(result.stderr) &&
        !isAbsentRefDirectoryRace(result.stderr, this.#groupBlock)
      ) {
        throw new GitDbStorageError(
          `native Git could not record confirmed revision ${revision} in ${ref}: ${result.stderr.trim()}`,
        )
      }
      await new Promise((resolve) => setTimeout(resolve, 5 + attempt * 5))
    }
    throw new GitDbStorageError(
      `native Git could not record confirmed revision ${revision} in ${ref}: other handles kept updating it`,
    )
  }

  async #dropRef(ref: string): Promise<void> {
    await runGitAllowFailure(["--git-dir", this.#cacheDir, "update-ref", "-d", ref], {
      gitBinary: this.#gitBinary,
    }).catch(() => undefined)
  }

  /**
   * Pins the commit later reads use and returns its manifest. In `sync` mode
   * this fetches the database ref. In `localFirst` mode it pins the local
   * committed ref without network access; a cache with no local ref yet is
   * bootstrapped or initialized only as `bootstrap` requests.
   */
  async readManifest(): Promise<GitDbManifest | null> {
    let tree: PinnedTree | null
    if (this.#preloaded) {
      this.#preloaded = false
      tree = this.#pinned ?? null
    } else {
      tree = await this.#load()
    }
    await this.#prefetchOpen(tree)
    return await this.#manifestAt(tree)
  }

  /**
   * An open reads a tree's manifest and then, usually, its visible snapshot:
   * their metadata is fetched in the manifest's pass (#41). SQL journals only;
   * structured reads are batched by the engine.
   */
  async #prefetchOpen(tree: PinnedTree | null): Promise<void> {
    if (tree === null || this.#structuredJournal) return
    await this.#prefetchFiles(tree, [
      `${this.#prefix}/manifest.json`,
      ...this.#snapshotMetadataPaths(tree),
    ])
  }

  async #manifestAt(tree: PinnedTree | null): Promise<GitDbManifest | null> {
    this.#refuseSqlJournal("reading a SQL manifest")
    const payload = await this.#readNullable(tree, `${this.#prefix}/manifest.json`)
    if (this.#mode !== "localFirst") {
      return payload === null ? null : parsePlaintextManifest(payload)
    }
    if (payload === null) {
      // A local tip with database files but no manifest cannot be opened as an
      // empty database: that would write a new manifest over its journal.
      if (tree !== null && tree.blobs.size > 0) {
        throw this.#corrupt(tree, `it has files under ${this.#prefix}/ but no manifest.json`)
      }
      return null
    }
    try {
      return parsePlaintextManifest(payload)
    } catch (error: unknown) {
      throw this.#corrupt(tree, "its manifest.json is malformed", error)
    }
  }

  async readMutations(segments: readonly SegmentId[]): Promise<readonly PersistedMutation[]> {
    this.#refuseSqlJournal("readMutations")
    return await this.#mutationsAt(await this.#pinnedTree(), segments)
  }

  async #mutationsAt(
    tree: PinnedTree | null,
    segments: readonly SegmentId[],
  ): Promise<readonly PersistedMutation[]> {
    this.#refuseSqlJournal("reading SQL journal segments")
    // Segments resolve to blob IDs in the pinned tree, so a concurrent ref update
    // cannot change which objects replay reads. As in the per-segment reader, the
    // first failure in request order wins: the available prefix up to the first
    // missing entry is read and decoded, and the missing segment is reported only
    // if that prefix succeeded. A missing first segment starts no Git process.
    const blobs: string[] = []
    let missing: SegmentId | undefined
    for (const segment of segments) {
      const blob = tree?.blobs.get(`${this.#prefix}/log/${segment}.json`)
      if (blob === undefined) {
        missing = segment
        break
      }
      blobs.push(blob)
    }
    const localFirst = this.#mode === "localFirst"
    const decode = (text: string, id: string): PersistedMutation => {
      try {
        return parsePlaintextMutation(text)
      } catch (error: unknown) {
        if (localFirst) {
          throw this.#corrupt(tree, `its journal blob ${id} is malformed`, error)
        }
        if (this.#mode === "remoteAuthoritative" && tree !== null) {
          throw this.#layout(
            tree.commit,
            "journalMalformed",
            `its journal blob ${id} is malformed`,
            error,
          )
        }
        throw error
      }
    }
    // Segments a candidate's read-back already fetched with its manifest
    // (#41) are decoded from that text, in order, exactly as below.
    const kept = tree === null || missing !== undefined ? undefined : this.#treeFiles.get(tree)
    if (kept !== undefined && blobs.length > 0) {
      const paths = segments.map((segment) => `${this.#prefix}/log/${segment}.json`)
      const contents = paths.map((path) => kept.get(path))
      if (contents.every((content) => content !== undefined)) {
        for (const path of paths) kept.delete(path)
        return contents.map((content, index) =>
          decode((content as Buffer).toString("utf8"), blobs[index] as string),
        )
      }
    }
    let mutations: PersistedMutation[]
    try {
      mutations = await readGitBlobs(blobs, (content, id) => decode(content.toString("utf8"), id), {
        gitBinary: this.#gitBinary,
        gitDir: this.#cacheDir,
      })
    } catch (error: unknown) {
      if (localFirst && isMissingObject(error)) {
        throw this.#corrupt(tree, "a journal object is missing from the cache", error)
      }
      throw error
    }
    if (missing !== undefined) {
      if (localFirst) {
        throw this.#corrupt(tree, `its manifest lists missing journal segment ${missing}`)
      }
      throw new GitDbStorageError(`missing native Git plaintext mutation segment ${missing}`)
    }
    return mutations
  }

  async readVisibleSnapshot(): Promise<VisibleDatabaseSnapshot | null> {
    return await this.#visibleSnapshotAt(await this.#pinnedTree())
  }

  async #visibleSnapshotAt(
    tree: PinnedTree | null,
    options: { readonly emptyCheckpoint?: boolean } = {},
  ): Promise<VisibleDatabaseSnapshot | null> {
    return await readGitHubVisibleSnapshot({
      ...options,
      prefetch: async (paths) => await this.#prefetchFiles(tree, paths),
      prefix: this.#prefix,
      readNullable: async (path) => await this.#readNullable(tree, path),
      readTableNames: async () => tableNames(tree, this.#prefix),
    })
  }

  /**
   * Reads the listed files that immutable pinned `tree` holds in one bounded
   * `cat-file --batch` pass (by object ID, so no ref is resolved) and keeps
   * their bytes for the readers of that tree, which take each once (#41).
   * What one tree keeps never exceeds `PREFETCH_RETAINED_BYTES`: the batch
   * runs in the reader's bounded mode with the budget left after what is
   * already kept, so actual blob sizes (not the sizes a caller expects) are
   * checked before each blob is buffered, and an over-budget batch is
   * refused. It is only an optimization: if the batch fails or is refused,
   * nothing is kept, and every read goes to Git on its own, in its own order,
   * reading, failing and classifying exactly as before (a missing or
   * unreadable object, corrupt local-first state, an absent path).
   */
  async #prefetchFiles(tree: PinnedTree | null, paths: readonly string[]): Promise<void> {
    if (tree === null || this.#prefetchingTrees.has(tree)) return
    const kept = this.#treeFiles.get(tree)
    const wanted = [...new Set(paths)].filter(
      (path) => tree.blobs.has(path) && kept?.has(path) !== true,
    )
    // A single file is read the same way either way.
    if (wanted.length < 2) return
    let held = 0
    for (const content of kept?.values() ?? []) held += content.length
    const budget = PREFETCH_RETAINED_BYTES - held
    if (budget <= 0) return
    // Reserve the remaining budget for one speculative batch at a time.
    this.#prefetchingTrees.add(tree)
    let contents: Buffer[]
    const ids = wanted.map((path) => tree.blobs.get(path) as string)
    try {
      if (this.#plumbing !== null) {
        contents = await this.#plumbing.readBlobs(ids, (content) => content, {
          maxTotalBytes: budget,
        })
      } else {
        contents = await readGitBlobs(ids, (content) => content, {
          gitBinary: this.#gitBinary,
          gitDir: this.#cacheDir,
          maxTotalBytes: budget,
        })
      }
    } catch (error: unknown) {
      if (error instanceof GitBlobBatchLimitError || this.#plumbing === null) {
        this.#prefetchingTrees.delete(tree)
        return
      }
      try {
        contents = await readGitBlobs(ids, (content) => content, {
          gitBinary: this.#gitBinary,
          gitDir: this.#cacheDir,
          maxTotalBytes: budget,
        })
      } catch {
        this.#prefetchingTrees.delete(tree)
        return
      }
    } finally {
      this.#prefetchingTrees.delete(tree)
    }
    const files = kept ?? new Map<string, Buffer>()
    wanted.forEach((path, index) => {
      files.set(path, contents[index] as Buffer)
    })
    this.#treeFiles.set(tree, files)
  }

  /** The visible snapshot's metadata files in `tree` (see `#prefetchFiles`). */
  #snapshotMetadataPaths(tree: PinnedTree): readonly string[] {
    return [
      `${this.#prefix}/snapshot.json`,
      ...tableNames(tree, this.#prefix).flatMap((name) => [
        `${this.#prefix}/${name}/schema.json`,
        `${this.#prefix}/${name}/pages.json`,
      ]),
    ]
  }

  /**
   * In `localFirst` mode a manifest identical to the committed one is not
   * committed again, so reopening an unchanged database (which rewrites an
   * empty manifest) leaves the local committed ref where it was.
   */
  async writeManifest(manifest: GitDbManifest): Promise<void> {
    this.#refuseSqlJournal("writeManifest")
    await this.#publish(async (base) => {
      const entry = this.#entry("manifest.json", manifest)
      if (this.#mode === "localFirst") {
        const committed = await this.#readNullable(base, entry.path)
        if (committed !== null && sameManifest(committed, entry.content)) {
          return { entries: [], message: "" }
        }
      }
      return { entries: [entry], message: `gitdb ${this.#messageMode()} plaintext manifest` }
    })
  }

  async appendMutation(mutation: PersistedMutation): Promise<SegmentId> {
    this.#refuseSqlJournal("appendMutation")
    const id = segmentIdForSequence(mutation.sequence)
    await this.#publish(async () => ({
      entries: [this.#entry(`log/${id}.json`, mutation)],
      message: `gitdb ${this.#messageMode()} plaintext segment`,
    }))
    return id
  }

  /**
   * Commits the batch's journal segments and manifest (and, in `localFirst`
   * mode, its due visible snapshot) in one commit. With `compareAndSwap`, the
   * manifest sequence is compared at the same commit the candidate is built
   * on, and the ref update is conditioned on that commit.
   */
  async commitBatch(batch: GitDbCommitBatch): Promise<GitDbCommitResult> {
    this.#refuseSqlJournal("commitBatch")
    if (batch.visibleSnapshot !== undefined && this.#mode !== "localFirst") {
      throw new GitDbStorageError(
        "native Git sync publication writes visible snapshots in a separate commit",
      )
    }
    const segments = batch.mutations.map((mutation) => segmentIdForSequence(mutation.sequence))
    await this.#publish(async (base) => {
      if (batch.compareAndSwap !== undefined) {
        await this.#assertManifestSequence(base, batch.compareAndSwap.expectedSequence)
      }
      return {
        entries: this.#batchEntries(batch, segments),
        message: `gitdb ${this.#messageMode()} plaintext batch ${batch.manifest.sequence}`,
      }
    })
    return { manifest: batch.manifest, segments }
  }

  async writeVisibleSnapshot(snapshot: VisibleDatabaseSnapshot): Promise<void> {
    this.#refuseSqlJournal("writeVisibleSnapshot")
    await this.#publish(async () => ({
      entries: githubVisibleSnapshotEntries(this.#prefix, snapshot, this.#pageSizeBytes),
      message: `gitdb ${this.#messageMode()} plaintext snapshot ${snapshot.sequence ?? "latest"}`,
    }))
  }

  /**
   * Candidate tree entries for a batch: journal segments, the manifest, and
   * the visible snapshot when one is due. Independent of how the candidate is
   * then published, so every publication mode stages the same layout.
   */
  #batchEntries(
    batch: GitDbCommitBatch,
    segments: readonly SegmentId[],
  ): readonly NativeGitTreeEntry[] {
    return [
      ...batch.mutations.map((mutation, index) =>
        this.#entry(`log/${segments[index]}.json`, mutation),
      ),
      this.#entry("manifest.json", batch.manifest),
      ...(batch.visibleSnapshot === undefined
        ? []
        : githubVisibleSnapshotEntries(this.#prefix, batch.visibleSnapshot, this.#pageSizeBytes)),
    ]
  }

  /**
   * Files of the base tree that a candidate whose snapshot writes `entries`
   * retires: the artifacts of the previous visible snapshot that it does not
   * rewrite (a dropped table's files, pages past a table's new page count, a
   * legacy `data.json` beside a page index). Ownership is grounded in the
   * base layout (see `#snapshotTableArtifacts`): only directories a snapshot
   * reader recognizes as tables are considered, and in them only the
   * snapshot's own artifact names. Every other file under the prefix (notes
   * beside a table, a directory that merely uses reserved-shaped names, the
   * journal, manifest and checkpoint) and every path outside it is kept.
   */
  async #staleSnapshotPaths(
    tree: PinnedTree | null,
    entries: readonly NativeGitTreeEntry[],
  ): Promise<readonly string[]> {
    if (tree === null) {
      return []
    }
    const written = new Set(entries.map((entry) => entry.path))
    const stale: string[] = []
    await this.#prefetchFiles(tree, this.#snapshotMetadataPaths(tree))
    for (const name of tableNames(tree, this.#prefix)) {
      for (const path of await this.#snapshotTableArtifacts(tree, name)) {
        if (!written.has(path)) stale.push(path)
      }
    }
    return stale
  }

  /**
   * The visible snapshot artifacts of directory `name` in `tree`, or none
   * when it is not a recognized snapshot table. Like the snapshot reader, a
   * table is a valid `schema.json` with a row source: a valid `pages.json` or
   * (legacy) a valid `data.json`. Its artifacts are those files, its
   * `indexes.json`, the pages its index lists and pages with the layout's
   * canonical names (`pages/000000.json`). An incomplete or unreadable
   * layout is left as it is; were it still read as a table, the candidate's
   * snapshot read-back refuses the write before any push.
   */
  async #snapshotTableArtifacts(tree: PinnedTree, name: string): Promise<readonly string[]> {
    const directory = `${this.#prefix}/${name}`
    const read = async <T>(file: string, parse: (payload: string) => T): Promise<T | null> => {
      const payload = await this.#readNullable(tree, `${directory}/${file}`)
      if (payload === null) return null
      try {
        return parse(payload)
      } catch {
        return null
      }
    }
    if ((await read("schema.json", parseVisibleTableSchema)) === null) {
      return []
    }
    const pageIndex = await read("pages.json", parseVisibleTablePageIndex)
    const legacyRows = await read("data.json", parseVisibleTableRows)
    if (pageIndex === null && legacyRows === null) {
      return []
    }
    const owned = new Set([
      `${directory}/schema.json`,
      `${directory}/indexes.json`,
      ...(pageIndex === null ? [] : [`${directory}/pages.json`]),
      ...(legacyRows === null ? [] : [`${directory}/data.json`]),
      ...(pageIndex?.pages ?? []).map((page) => `${directory}/pages/${page}`),
    ])
    const pages = `${directory}/pages/`
    for (const path of tree.blobs.keys()) {
      if (path.startsWith(pages) && CANONICAL_PAGE_NAME.test(path.slice(pages.length))) {
        owned.add(path)
      }
    }
    return [...owned].filter((path) => tree.blobs.has(path)).sort()
  }

  #messageMode(): string {
    return this.#mode === "localFirst" ? "local" : "sync"
  }

  #entry(path: string, value: unknown): NativeGitTreeEntry {
    return { content: stringifyPlaintext(value), path: `${this.#prefix}/${path}` }
  }

  /**
   * Serializes publications from this store instance. The base is the pinned
   * commit (loaded only if this store has not read the ref yet). Once the ref
   * update is confirmed the pinned tree advances to the new commit; on any
   * failure before or during it the pinned tree stays on the base, so later
   * publications remain conditioned on that ref state.
   *
   * `sync` confirms by a leased push to the remote; tracking-ref bookkeeping
   * afterwards cannot fail the publication. `localFirst` confirms by a durable
   * compare-and-swap of the local committed ref and never touches the network.
   */
  async #publish(
    prepare: (base: PinnedTree | null) => Promise<{
      readonly entries: readonly NativeGitTreeEntry[]
      readonly message: string
      readonly removals?: readonly string[]
    }>,
  ): Promise<void> {
    const run = async () => {
      if (this.#mode === "remoteAuthoritative") {
        throw new GitDbRevisionWriteUnavailableError(
          `native Git remoteAuthoritative publication of ${this.#branch} goes only through pinned revisions (GitDb.open, or pinRevision and stage), never the legacy store methods; nothing was published`,
        )
      }
      this.#assertNotRetired()
      const base = await this.#pinnedTree()
      const { entries, message, removals } = await prepare(base)
      if (entries.length === 0) {
        return
      }
      const git =
        this.#mode === "localFirst" ? this.#gitRunner(LOCAL_WRITE_CONFIG) : this.#gitRunner()
      const commit = await writeCandidateCommit(git, {
        base: base?.commit ?? null,
        entries,
        env: this.#commitEnv,
        message,
        ...(removals === undefined || removals.length === 0 ? {} : { removals }),
      })
      // The next readable tree is prepared before the ref update, so a confirmed
      // update can advance in-memory state without any further fallible step.
      const next = await this.#listTree(commit)
      if (this.#mode === "localFirst") {
        // A new local database (initialized, never bootstrapped) is created only
        // while no upstream revision is recorded, so it can never pair with a
        // revision another handle fetched from the remote meanwhile.
        try {
          await advanceLocalRef(git, {
            absent: this.#upstreamRef(),
            commit,
            expected: base?.commit ?? null,
            // Refused at once while a deletion or move of this ref name is
            // being published from this cache, whatever its remote spelling
            // (#39); never waits for an ordinary push.
            fence: lifecycleFenceRef(this.#databaseRef.ref),
            ref: this.#localRef(),
          })
        } catch (error: unknown) {
          // An adoption by this store moved the ref between the check above and here.
          this.#assertNotRetired(error)
          throw error
        }
        this.#pinned = next
        // Acknowledged. Background publication is only signalled, never awaited.
        this.#synchronizer?.committed()
        return
      }
      await this.#whileLocalRefPublished(base?.commit ?? null, async () => {
        await pushWithLease(git, {
          ...this.#pushTarget(),
          commit,
          expected: base?.commit ?? null,
          remote: this.#remote,
        })
      })
      this.#pinned = next
      await this.#recordPublished(commit)
    }
    const queued = this.#publications.then(run, run)
    this.#publications = queued.catch(() => undefined)
    await queued
  }

  /**
   * The same-cache mode boundary for synchronous publication. A push is only
   * allowed while every local-first commit on this remote and branch is in the
   * history it builds on, and the local committed ref stays locked (verified,
   * never changed) until the push has finished. A local-first handle therefore
   * cannot commit on the same cache between this check and the push: its ref
   * update finds the lock held and is rejected immediately. The push runs only
   * under a successfully prepared ref transaction; any failure to prepare one
   * rejects the publication before anything is pushed.
   */
  async #whileLocalRefPublished(base: string | null, publish: () => Promise<void>): Promise<void> {
    const lock = await this.#acquirePublicationGuard(base)
    try {
      await publish()
    } finally {
      // Releasing only aborts a transaction that changes nothing; it never
      // turns a confirmed push into a failed acknowledgement.
      await lock.release().catch(() => undefined)
    }
  }

  /**
   * Acquires the same-cache publication guard of `#whileLocalRefPublished`
   * (checked, then held until `release()`): every local-first commit is in
   * `base`'s history, no local-first attempt is unresolved, and the local
   * committed ref is locked at its verified value. A cross-database group
   * publication (#31) holds one per participant for the whole push.
   */
  async #acquirePublicationGuard(base: string | null): Promise<RefLock> {
    const ref = this.#localRef()
    const attemptRef = this.#syncRefs.inFlight
    const refs = await readCommitRefs(this.#gitRunner(), [ref, attemptRef])
    const local = refs.get(ref) ?? null
    if (local !== null && (base === null || !(await this.#isAncestor(local, base)))) {
      throw this.#unpublishedLocalCommits()
    }
    if ((refs.get(attemptRef) ?? null) !== null) {
      await this.#assertNoPublicationAttempt()
    }
    const authoritative = this.#mode === "remoteAuthoritative"
    const kind = authoritative ? "remoteAuthoritative" : "sync"
    const guardTimeoutMs = authoritative
      ? this.#lockTimeouts.authoritativeRefLockMs
      : REF_LOCK_TIMEOUT_MS
    let lock: RefLock
    try {
      // One bounded wait covers both another holder of the lock and the
      // re-acquisitions after a transient absent-ref directory race.
      lock = await lockRefAt(this.#gitRunnerProcess([]), {
        expected: local,
        ref,
        timeoutMs: guardTimeoutMs,
      })
    } catch (error: unknown) {
      if (error instanceof NativeGitLocalRefConflictError) {
        throw new NativeGitModeConflictError(
          authoritative
            ? `native Git remoteAuthoritative publication was rejected because ${ref} on cache ${this.#cacheDir} changed or stayed locked by another writer (a local-first commit, or another publication for ${guardTimeoutMs} ms); nothing was published`
            : `native Git sync publication was rejected because a local-first handle is committing to ${ref} on cache ${this.#cacheDir}; nothing was published`,
          { cause: error },
        )
      }
      // Without a prepared ref transaction nothing stops a local-first commit
      // between the check above and the push, so the publication fails closed.
      const detail = error instanceof Error ? error.message : String(error)
      throw new GitDbStorageError(
        `native Git ${kind} publication was rejected because ${ref} could not be locked on cache ${this.#cacheDir}; nothing was published: ${detail}`,
        { cause: error },
      )
    }
    // Then the ref's publication fence (#32), keyed by the ref name alone:
    // every publisher of this ref on the cache holds it from its block check
    // through its push, whatever remote spelling, prefix or mode it uses, and
    // a group holds it from before its record through its settlement. So no
    // group can arm between the check below and this publication's push.
    let fence: RefLock
    try {
      fence = await acquireGroupFence(
        { cacheDir: this.#cacheDir, gitBinary: this.#gitBinary },
        this.#databaseRef.ref,
        this.#lockTimeouts.groupFenceMs,
      )
    } catch (error: unknown) {
      await lock.release().catch(() => undefined)
      throw error
    }
    const both: RefLock = {
      release: async () => {
        // Reverse order; releasing aborts ref transactions that change nothing.
        await fence.release().catch(() => undefined)
        await lock.release()
      },
    }
    // Under the guard and the fence: an unresolved group including this ref
    // (#32) refuses every publication of it through this cache, whatever the
    // remote spelling, prefix or mode.
    try {
      await this.#assertNoGroupBlock("nothing was published")
    } catch (error: unknown) {
      await both.release().catch(() => undefined)
      throw error
    }
    return both
  }

  /**
   * An unresolved local-first publication attempt must be settled in
   * local-first mode, whose reconciliation checks the recorded candidate and
   * expected upstream; sync publication never clears or bypasses it.
   */
  async #assertNoPublicationAttempt(): Promise<void> {
    if ((await this.#readLocalStateRef(this.#syncRefs.inFlight)) !== null) {
      throw new NativeGitModeConflictError(
        `native Git cache ${this.#cacheDir} holds an unresolved local-first publication attempt on ${this.#branch} in ${this.#syncRefs.inFlight}; reopen it with publication "localFirst" to settle it`,
      )
    }
  }

  /**
   * Mode entry (#2): a remote-authoritative open refuses a cache whose
   * local-first state for this remote and branch is unpublished or
   * unresolved — local commits the confirmed upstream does not contain, or a
   * publication attempt whose outcome is not settled. Reads only durable
   * local state: no network operation, no ref or cache change. The guarded
   * push of every write (`#whileLocalRefPublished`) remains the backstop for
   * local-first work committed after the open.
   */
  async #assertNoUnpublishedLocalFirstWork(): Promise<void> {
    const status = await this.#syncState.readUnsettledWork()
    if (status.inFlight) {
      throw new NativeGitModeConflictError(
        `native Git cache ${this.#cacheDir} holds an unresolved local-first publication attempt on ${this.#branch} in ${this.#syncRefs.inFlight}; it cannot be opened with publication "remoteAuthoritative" until that attempt is settled with publication "localFirst"`,
      )
    }
    if (status.pendingCommits > 0) {
      throw new NativeGitModeConflictError(
        `native Git cache ${this.#cacheDir} holds ${status.pendingCommits} local-first commit(s) on ${this.#branch} that are not published upstream; it cannot be opened with publication "remoteAuthoritative" until they are flushed with publication "localFirst"`,
      )
    }
  }

  #unpublishedLocalCommits(): NativeGitModeConflictError {
    return new NativeGitModeConflictError(
      `native Git cache ${this.#cacheDir} holds local-first commits on ${this.#branch} that are not published upstream; reopen it with publication "localFirst"`,
    )
  }

  /**
   * Best-effort cache bookkeeping after a confirmed push. The remote ref already
   * points at `commit` and the pinned tree has advanced, so a failure here must
   * not reject the publication; the next fetch refreshes the tracking ref.
   */
  async #recordPublished(commit: string): Promise<void> {
    await runGitAllowFailure(
      ["--git-dir", this.#cacheDir, "update-ref", this.#trackingRef(), commit],
      { gitBinary: this.#gitBinary },
    ).catch(() => undefined)
  }

  async #assertManifestSequence(
    base: PinnedTree | null,
    expectedSequence: number | null,
  ): Promise<void> {
    const payload = await this.#readNullable(base, `${this.#prefix}/manifest.json`)
    const currentSequence = payload === null ? null : parsePlaintextManifest(payload).sequence
    if (currentSequence === null && expectedSequence === 0) {
      return
    }
    if (currentSequence !== expectedSequence) {
      throw new GitDbStorageError(
        `manifest compare-and-swap failed: expected sequence ${expectedSequence}, got ${currentSequence}`,
      )
    }
  }

  async #pinnedTree(): Promise<PinnedTree | null> {
    return this.#pinned === undefined ? await this.#load() : this.#pinned
  }

  async #load(): Promise<PinnedTree | null> {
    if (this.#mode === "remoteAuthoritative") {
      throw new ConfigError(
        'native Git publication "remoteAuthoritative" reads only pinned revisions: open it with GitDb.open, or call pinRevision',
      )
    }
    await this.#ensureCache()
    if (this.#mode !== "localFirst") {
      const commit = await this.#syncTip(this.#takeBatchPrefetch())
      this.#pinned = commit === null ? null : await this.#listTree(commit)
      return this.#pinned
    }
    this.#assertNotRetired()
    const commit = await this.#localTip()
    let tree: PinnedTree | null = null
    if (commit !== null) {
      try {
        tree = await this.#listTree(commit)
      } catch (error: unknown) {
        throw new NativeGitLocalStateCorruptError(
          `native Git local committed state ${this.#localRef()} at ${commit} is unreadable: its tree cannot be listed`,
          { cause: error },
        )
      }
    }
    this.#pinned = tree
    this.#synchronizer?.resume()
    return tree
  }

  #assertNotRetired(cause?: unknown): void {
    if (this.#retired === undefined) {
      return
    }
    throw new NativeGitReopenRequiredError(
      `native Git store for ${this.#branch} adopted upstream revision ${this.#retired.to} (local tip was ${this.#retired.from ?? "(none)"}) through sync(); open a new store and database to continue from it`,
      cause === undefined ? undefined : { cause },
    )
  }

  /** Local and network operations of the synchronizer, bound to this cache, remote and branch. */
  #synchronizerHost() {
    return {
      adopt: async (input: {
        readonly local: string | null
        readonly remote: string
        readonly upstream: string | null
      }) => await this.#adopt(input),
      adopted: (from: string | null, to: string) => {
        this.#retired = { from, to }
        // Nothing remains to publish from this store; no further background work.
        this.#synchronizer?.halt()
      },
      fetchRemote: async <T>(inspect: (remote: string | null) => Promise<T>) =>
        await this.#fetchPrivately(inspect),
      isAncestor: async (commit: string, descendant: string) =>
        await this.#isAncestor(commit, descendant),
      key: async () =>
        `${await this.#cacheIdentity()}\0${this.#remoteKey}\0${this.#databaseRef.ref}`,
      push: async (attempt: {
        readonly candidate: string
        readonly expectedUpstream: string | null
      }) => {
        await this.#ensureCache()
        // The ref's publication fence (#32), held from the block check
        // through the push: a group recorded through any remote spelling of
        // this cache cannot arm in between. Local commits never take it.
        let fence: RefLock
        try {
          fence = await acquireGroupFence(
            { cacheDir: this.#cacheDir, gitBinary: this.#gitBinary },
            this.#databaseRef.ref,
            this.#lockTimeouts.groupFenceMs,
          )
        } catch (error: unknown) {
          const failure = error instanceof Error ? error : new Error(String(error))
          throw new NativeGitPublicationRejectedError(
            `${failure.message}; the local-first commits were not pushed and stay pending`,
            { cause: failure },
          )
        }
        try {
          // An unresolved group including this ref (#32) refuses the push
          // before anything is sent; the local commits stay pending.
          const group = await this.#groups.readBlocking(this.#databaseRef.ref)
          if (group !== null) {
            const refusal = groupPendingError(
              group,
              this.#databaseRef.ref,
              "the local-first commits were not pushed and stay pending",
            )
            throw new NativeGitPublicationRejectedError(refusal.message, { cause: refusal })
          }
          await pushWithLease(this.#gitRunner(), {
            ...this.#pushTarget(),
            commit: attempt.candidate,
            expected: attempt.expectedUpstream,
            remote: this.#remote,
          })
        } finally {
          // Releasing aborts a ref transaction that changes nothing; it never
          // turns an acknowledged push into a failure.
          await fence.release().catch(() => undefined)
        }
      },
      readLocal: async () => {
        await this.#ensureCache()
        return await this.#readLocalStateRef(this.#localRef())
      },
      readUpstream: async () => {
        await this.#ensureCache()
        return await this.#readLocalStateRef(this.#upstreamRef())
      },
      syncState: this.#syncState,
      validate: async (remote: string, upstream: string | null) =>
        await this.#validateFetched(remote, upstream),
    }
  }

  /**
   * The physical identity of the cache directory (device and inode), so
   * handles that reach one cache through different paths (symlinks, case or
   * `..` variants) share one cycle lock while separate caches never do.
   */
  async #cacheIdentity(): Promise<string> {
    await this.#ensureCache()
    const info = await stat(this.#cacheDir, { bigint: true })
    return `${info.dev}:${info.ino}`
  }

  /**
   * Checks, without writing anything, that the fetched remote revision is a
   * GitDB revision an ordinary reopen can use: its tree lists, its manifest
   * parses (and is present when the confirmed upstream had one), and the
   * engine hydrates it exactly as `GitDb.open` would, from its current
   * visible snapshot or, when that is stale or absent, by replaying its
   * journal. The hydration runs on a read-only view of that commit; any write
   * it would attempt is refused.
   */
  async #validateFetched(remote: string, upstream: string | null): Promise<Error | null> {
    try {
      let tree: PinnedTree
      try {
        tree = { ...(await this.#listTree(remote)), fetched: true }
      } catch (error: unknown) {
        return this.#invalidRemote(remote, "its tree cannot be listed", error)
      }
      if (this.#structuredJournal) {
        // Verified adoption (#36): the shared structured layout checks, then a
        // full structured replay of the fetched revision exactly as a reopen
        // would perform it, into a scratch state that is discarded.
        const { bytes } = await this.#structuredManifestAt(tree)
        if (bytes === null) {
          const established =
            upstream !== null &&
            (await this.#listTree(upstream)).blobs.has(`${this.#prefix}/manifest.json`)
          return established
            ? this.#invalidRemote(
                remote,
                `it has no ${this.#prefix}/manifest.json, but the confirmed upstream ${upstream} has one`,
              )
            : null
        }
        await GitDbEngine.validateStructuredState(
          bytes,
          async (paths) => await this.#readStructuredFiles(tree, paths),
          `fetched revision ${remote}`,
        )
        return null
      }
      const manifest = await this.#manifestAt(tree)
      if (manifest === null) {
        const established =
          upstream !== null &&
          (await this.#listTree(upstream)).blobs.has(`${this.#prefix}/manifest.json`)
        if (established) {
          return this.#invalidRemote(
            remote,
            `it has no ${this.#prefix}/manifest.json, but the confirmed upstream ${upstream} has one`,
          )
        }
        return null
      }
      const refuse = async (): Promise<never> => {
        throw new GitDbStorageError("validation of a fetched revision never writes")
      }
      const view: GitDbStore = {
        appendMutation: refuse,
        readManifest: async () => manifest,
        readMutations: async (segments) => await this.#mutationsAt(tree, segments),
        readVisibleSnapshot: async () => await this.#visibleSnapshotAt(tree),
        writeManifest: refuse,
      }
      await GitDbEngine.validateCommittedState(view, manifest)
      return null
    } catch (error: unknown) {
      return error instanceof NativeGitRemoteStateInvalidError
        ? error
        : this.#invalidRemote(remote, "it cannot be opened as a database", error)
    }
  }

  #invalidRemote(
    commit: string,
    reason: string,
    cause?: unknown,
  ): NativeGitRemoteStateInvalidError {
    const detail =
      cause instanceof Error && !(cause instanceof NativeGitRemoteStateInvalidError)
        ? ` (${cause.message})`
        : ""
    return new NativeGitRemoteStateInvalidError(
      `native Git fetched remote revision ${commit} of ${this.#branch} is not a usable GitDB revision: ${reason}${detail}`,
      cause === undefined ? undefined : { cause },
    )
  }

  /**
   * Fetches the remote branch into a staging ref private to this call (never
   * into the confirmed upstream ref), hands the fetched revision to `inspect`
   * while the staging ref keeps it reachable, and deletes the staging ref.
   */
  async #fetchPrivately<T>(inspect: (remote: string | null) => Promise<T>): Promise<T> {
    await this.#ensureCache()
    const staging = await this.#stagingRef("fetch")
    try {
      return await inspect(await this.#fetch(staging))
    } finally {
      await runGitAllowFailure(["--git-dir", this.#cacheDir, "update-ref", "-d", staging], {
        gitBinary: this.#gitBinary,
      }).catch(() => undefined)
    }
  }

  /**
   * Installs a fetched remote revision in two compare-and-swap ref
   * transactions that each write one ref:
   *
   * 1. Move the local committed ref from the inspected tip to `remote`, only
   *    while the confirmed upstream still holds the inspected value and no
   *    publication attempt is recorded. A local commit that landed since the
   *    inspection makes this fail, and nothing is changed.
   * 2. Record `remote` as the confirmed upstream.
   *
   * Between the two the local tip contains the confirmed upstream, as after
   * any local commit: the adopted commits are then reported as pending, and
   * publishing them finds the remote already at `remote` and confirms.
   */
  async #adopt(input: {
    readonly local: string | null
    readonly remote: string
    readonly upstream: string | null
  }): Promise<NativeGitAdoption> {
    const zero = "0".repeat(input.remote.length)
    const git = this.#gitRunner(LOCAL_WRITE_CONFIG)
    const moved = await updateRefsAtomically(git, [
      `update ${this.#localRef()} ${input.remote} ${input.local ?? zero}`,
      `verify ${this.#upstreamRef()} ${input.upstream ?? zero}`,
      `verify ${this.#syncRefs.inFlight} ${zero}`,
    ])
    if (moved.exitCode !== 0) {
      const local = await this.#readLocalStateRef(this.#localRef())
      if (local !== input.local || isRefLockContention(moved.stderr)) {
        return { status: "localMoved" }
      }
      if (isRefValueMismatch(moved.stderr)) {
        return { status: "stateMoved" }
      }
      throw new GitDbStorageError(
        `native Git could not adopt ${input.remote} into ${this.#localRef()}: ${moved.stderr.trim()}`,
      )
    }
    const recorded = await updateRefsAtomically(git, [
      `update ${this.#upstreamRef()} ${input.remote} ${input.upstream ?? zero}`,
    ])
    return { status: "adopted", upstreamRecorded: recorded.exitCode === 0 }
  }

  #corrupt(tree: PinnedTree | null, reason: string, cause?: unknown): Error {
    if (tree?.fetched === true) {
      return this.#invalidRemote(tree.commit, reason, cause)
    }
    return new NativeGitLocalStateCorruptError(
      `native Git local committed state ${this.#localRef()} at ${tree?.commit ?? "(none)"} is unreadable: ${reason}`,
      cause === undefined ? undefined : { cause },
    )
  }

  /**
   * Fetches the remote ref. Before the first sync read of an instance, refuses
   * a cache whose local committed ref holds commits that are not in the
   * confirmed upstream history, and retires a local ref that holds none, so
   * switching a cache back to sync publication never strands local work.
   */
  async #syncTip(prefetch?: BatchPrefetch): Promise<string | null> {
    // A broken local committed ref is reported before any fetch, which Git may
    // refuse in a repository with a broken ref (a batched open read it in
    // `#prepareBatchFetch`, before the batch fetch).
    const local = this.#modeChecked
      ? null
      : prefetch?.local !== undefined
        ? prefetch.local
        : await this.#readLocalStateRef(this.#localRef())
    const upstream = await this.#fetchSyncTip(prefetch)
    if (this.#modeChecked) {
      return upstream
    }
    await this.#assertNoPublicationAttempt()
    if (local !== null) {
      if (upstream === null || !(await this.#isAncestor(local, upstream))) {
        throw this.#unpublishedLocalCommits()
      }
      await this.#git(["update-ref", "-d", this.#localRef(), local])
    }
    this.#modeChecked = true
    return upstream
  }

  /**
   * The local committed tip, read without network access whenever it exists,
   * so unpublished local commits always win over the upstream revision. A
   * broken or dangling local ref is reported as corrupt and never replaced.
   * Without a local tip, `bootstrap` decides: `none` fails, `initialize` starts
   * an empty database offline, and `remote` fetches once and creates the local
   * ref at the confirmed upstream revision only if it is still absent, so a
   * concurrent handle's first commit is never replaced.
   */
  async #localTip(): Promise<string | null> {
    const local = await this.#readLocalStateRef(this.#localRef())
    if (local !== null) {
      return local
    }
    switch (this.#bootstrap) {
      case "none":
        throw this.#missing(
          "noLocalState",
          'open it with bootstrap: "remote" to start from the remote branch, or bootstrap: "initialize" to start a new local database',
        )
      case "initialize": {
        const recorded = await this.#readLocalStateRef(this.#upstreamRef())
        if (recorded !== null) {
          throw this.#missing(
            "upstreamRecorded",
            `the cache records upstream revision ${recorded} for this remote and branch, so a new local database would diverge from it; open it with bootstrap: "remote" instead`,
          )
        }
        return null
      }
      case "remote":
        return await this.#bootstrapFromRemote()
      default:
        return assertNever(this.#bootstrap)
    }
  }

  /**
   * Fetches the remote branch into a staging ref private to this attempt, then
   * installs it in two compare-and-swap ref transactions that each write one
   * ref, so no interruption or race leaves an inconsistent authority:
   *
   * 1. Record the upstream revision, only while the local committed ref is
   *    still absent and the upstream ref still holds the value read before.
   * 2. Create the local committed ref at the same revision, only while it is
   *    still absent and the upstream ref still holds that revision.
   *
   * Between the two, the cache records an upstream revision without local
   * state: reopening with `bootstrap: "remote"` completes the bootstrap, and
   * local initialization is refused. A handle that loses either step (another
   * bootstrap or a local initialization on this cache won) writes nothing more
   * and opens the winner's local state; neither the fetch nor an absent remote
   * branch ever changes the confirmed upstream revision of a winning handle.
   */
  async #bootstrapFromRemote(): Promise<string> {
    const staging = await this.#stagingRef("bootstrap")
    try {
      let fetched: string | null
      try {
        fetched = await this.#fetch(staging)
      } catch (error: unknown) {
        throw this.#missing(
          "remoteUnavailable",
          `bootstrapping from the remote failed: ${error instanceof Error ? error.message : String(error)}`,
          error,
        )
      }
      if (fetched === null) {
        const winner = await this.#readLocalStateRef(this.#localRef())
        if (winner !== null) {
          return winner
        }
        throw this.#missing(
          "remoteBranchAbsent",
          `the remote has no branch ${this.#branch} to bootstrap from; open it with bootstrap: "initialize" to start a new local database`,
        )
      }
      if (this.#structuredJournal) {
        // The shared structured layout check and a full structured replay
        // (#36) run on the fetched tree before anything is installed, so a
        // corrupt, mixed or unreplayable database leaves no local state behind.
        const tree: PinnedTree = { ...(await this.#listTree(fetched)), fetched: true }
        const { bytes } = await this.#structuredManifestAt(tree)
        if (bytes !== null) {
          await GitDbEngine.validateStructuredState(
            bytes,
            async (paths) => await this.#readStructuredFiles(tree, paths),
            `fetched revision ${fetched}`,
          )
        }
      }
      if (!this.#structuredJournal) {
        await this.#refuseCompactedBootstrap(fetched)
      }
      return await this.#installBootstrap(fetched)
    } finally {
      await runGitAllowFailure(["--git-dir", this.#cacheDir, "update-ref", "-d", staging], {
        gitBinary: this.#gitBinary,
      }).catch(() => undefined)
    }
  }

  /**
   * A compacted SQL database (manifest version 4, #61) cannot be opened in
   * this mode, so it is refused while only the private staging ref holds it:
   * no upstream or local committed ref is created that a later open would find
   * unreadable. Any other manifest is installed and checked as before.
   */
  async #refuseCompactedBootstrap(fetched: string): Promise<void> {
    const manifest = await runGitAllowFailure(
      ["--git-dir", this.#cacheDir, "cat-file", "blob", `${fetched}:${this.#prefix}/manifest.json`],
      { gitBinary: this.#gitBinary },
    )
    if (manifest.exitCode !== 0) return
    let version: unknown
    try {
      const parsed: unknown = JSON.parse(manifest.stdout.toString("utf8"))
      version = (parsed as { readonly version?: unknown } | null)?.version
    } catch {
      return
    }
    if (version === COMPACTED_SQL_MANIFEST_VERSION) {
      throw this.#invalidRemote(
        fetched,
        `its manifest version ${COMPACTED_SQL_MANIFEST_VERSION} (a compacted SQL database) is readable only with publication "remoteAuthoritative"; no local state was created`,
      )
    }
  }

  async #installBootstrap(commit: string): Promise<string> {
    const local = this.#localRef()
    const upstreamRef = this.#upstreamRef()
    const zero = "0".repeat(commit.length)
    const git = this.#gitRunner(LOCAL_WRITE_CONFIG)
    const recorded = await this.#readLocalStateRef(upstreamRef)
    const steps = [
      [`update ${upstreamRef} ${commit} ${recorded ?? zero}`, `verify ${local} ${zero}`],
      [`update ${local} ${commit} ${zero}`, `verify ${upstreamRef} ${commit}`],
    ]
    for (const step of steps) {
      const result = await updateRefsAtomically(git, step)
      if (result.exitCode === 0) {
        continue
      }
      const winner = await this.#readLocalStateRef(local)
      if (winner !== null) {
        return winner
      }
      if (isRefLockContention(result.stderr) || isRefValueMismatch(result.stderr)) {
        throw new NativeGitLocalRefConflictError(
          `native Git could not create ${local} because another writer on this cache is updating it or its upstream revision (for example a concurrent bootstrap or a synchronous publication in progress); reopen the database: ${result.stderr.trim()}`,
        )
      }
      throw new GitDbStorageError(
        `native Git could not create the local committed ref for ${this.#branch}: ${result.stderr.trim()}`,
      )
    }
    return commit
  }

  /**
   * A new staging ref for one bootstrap or synchronization fetch, beside the
   * local committed ref: `refs/gitdb/local/<remote key>/<kind>/<time>-<nonce>/<branch>`.
   * Each attempt deletes its own; staging refs older than a day, left by an
   * interrupted process, are removed first (compare-and-swap, best effort).
   */
  async #stagingRef(
    kind: "bootstrap" | "candidate" | "fetch",
    root = `${LOCAL_REF_NAMESPACE}/${this.#remoteKey}`,
  ): Promise<string> {
    const namespace = `${root}/${kind}/`
    const now = Date.now()
    const name = `${namespace}${now}-${randomBytes(8).toString("hex")}/${this.#databaseRef.stagingSuffix}`
    const pruned = this.#stagingPrunedAt.get(namespace)
    if (pruned !== undefined && now - pruned < STAGING_REF_PRUNE_INTERVAL_MS) {
      return name
    }
    this.#stagingPrunedAt.set(namespace, now)
    const listed = await runGitAllowFailure(
      ["--git-dir", this.#cacheDir, "for-each-ref", "--format=%(objectname) %(refname)", namespace],
      { gitBinary: this.#gitBinary },
    )
    for (const line of listed.exitCode === 0 ? listed.stdout.toString("utf8").split("\n") : []) {
      const [oid, ref] = line.split(" ")
      const created = Number.parseInt(ref?.slice(namespace.length) ?? "", 10)
      if (oid !== undefined && ref !== undefined && now - created > STAGING_REF_STALE_MS) {
        await runGitAllowFailure(["--git-dir", this.#cacheDir, "update-ref", "-d", ref, oid], {
          gitBinary: this.#gitBinary,
        }).catch(() => undefined)
      }
    }
    return name
  }

  #missing(
    reason: NativeGitLocalStateMissingReason,
    detail: string,
    cause?: unknown,
  ): NativeGitLocalStateMissingError {
    return new NativeGitLocalStateMissingError(
      `native Git cache ${this.#cacheDir} has no local committed state ${this.#localRef()}: ${detail}`,
      reason,
      cause === undefined ? undefined : { cause },
    )
  }

  /** Reads a local-first ref strictly: absent is `null`, broken or dangling is corrupt. */
  async #readLocalStateRef(ref: string): Promise<string | null> {
    return await readCommitRef(this.#gitRunner(), ref)
  }

  async #isAncestor(commit: string, descendant: string): Promise<boolean> {
    const result = await runGitAllowFailure(
      ["--git-dir", this.#cacheDir, "merge-base", "--is-ancestor", commit, descendant],
      { gitBinary: this.#gitBinary },
    )
    // Only exit codes 0 and 1 are answers; an interrupted Git reports code 1 with its signal.
    if (result.signal !== null || result.exitCode > 1) {
      throw new GitDbStorageError(
        `native Git could not compare ${commit} with ${descendant}${result.signal === null ? "" : ` (${result.signal})`}: ${result.stderr.trim()}`,
      )
    }
    return result.exitCode === 0
  }

  async #ensureCache(): Promise<void> {
    this.#cacheReady ??= this.#initCache()
    await this.#cacheReady
  }

  async #initCache(): Promise<void> {
    if (await isMissingOrEmptyDirectory(this.#cacheDir)) {
      const created = await runGitAllowFailure(
        ["init", "--bare", "--quiet", "--", this.#cacheDir],
        { gitBinary: this.#gitBinary },
      )
      if (created.exitCode === 0) {
        return
      }
      // Another process sharing this new cache may be creating it at the same
      // moment; accept the bare repository it creates.
      if (await this.#waitForBareCache()) {
        return
      }
      throw new GitDbStorageError(
        `git init failed with exit code ${created.exitCode}: ${created.stderr.trim()}`,
      )
    }
    // An existing path is only reused when it is itself a bare repository, so a
    // working repository (or its .git directory) is never converted or written.
    // A concurrent initializer can make the directory nonempty before Git
    // recognizes it as a repository, so wait here as well as after failed init.
    if (!(await this.#waitForBareCache())) {
      throw new GitDbStorageError(
        `native Git cacheDir ${this.#cacheDir} must be a bare Git repository or an empty directory`,
      )
    }
  }

  async #waitForBareCache(): Promise<boolean> {
    const deadline = Date.now() + CACHE_INIT_WAIT_MS
    for (;;) {
      const isBare = await runGitAllowFailure(
        ["--git-dir", this.#cacheDir, "rev-parse", "--is-bare-repository"],
        { gitBinary: this.#gitBinary },
      )
      if (isBare.exitCode === 0 && isBare.stdout.toString("utf8").trim() === "true") {
        return true
      }
      if (Date.now() >= deadline) return false
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  /**
   * Fetches the database ref into `destination`, a ref private to the caller,
   * and returns the fetched commit (`resolve` reads it back), or `null` when
   * the remote has no such ref. The destination must never be a ref another
   * fetch can write: the commit is read from it after the fetch returns.
   */
  async #fetch(
    destination: string,
    resolve: (ref: string) => Promise<string> = async (ref) => {
      const { stdout } = await this.#git([
        "for-each-ref",
        "--format=%(objectname) %(objecttype) %(refname)",
        ref,
      ])
      return this.#fetchedCommit(stdout.toString("utf8").split("\n"), ref)
    },
  ): Promise<string | null> {
    if (this.#fetches === null) {
      return (await this.#fetchRef(destination)) ? await resolve(destination) : null
    }
    return await this.#fetchWithDiagnostics(this.#fetches, destination, resolve)
  }

  /** The commit a fetch left in `ref`, which must point directly to a commit. */
  async #resolveFetched(ref: string): Promise<string> {
    const { stdout } = await this.#git([
      "for-each-ref",
      "--format=%(objectname) %(objecttype) %(refname)",
      ref,
    ])
    return this.#fetchedCommit(stdout.toString("utf8").split("\n"), ref)
  }

  #syncFetchNamespace(): string {
    return `${LOCAL_REF_NAMESPACE}/${this.#remoteKey}/fetch/`
  }

  #takeBatchPrefetch(): BatchPrefetch | undefined {
    const prefetch = this.#batchPrefetch
    this.#batchPrefetch = undefined
    return prefetch?.found === undefined ? undefined : prefetch
  }

  /**
   * Batched opens (#28): runs exactly the steps an ordinary open of this
   * store runs before its own fetch, and names the private ref the batch
   * fetches this store's database ref into (a fresh `<time>-<nonce>`
   * directory, so nested branch names never conflict). Remote-authoritative:
   * refuses unpublished local-first work, reads the pending attempt (an open
   * that would serve a pending view needs no fetch) and the confirmed
   * history. Sync: reads the local committed ref.
   */
  async #prepareBatchFetch(): Promise<NativeGitBatchFetchTarget> {
    if (this.#mode === "localFirst") {
      throw new ConfigError('native Git batched fetches do not apply to publication "localFirst"')
    }
    await this.#ensureCache()
    const suffix = `${Date.now()}-${randomBytes(8).toString("hex")}/${this.#databaseRef.stagingSuffix}`
    let prefetch: BatchPrefetch
    let stagingNamespace: string
    if (this.#mode === "remoteAuthoritative") {
      await this.#assertNoUnpublishedLocalFirstWork()
      if ((await this.#unresolvedHere()) !== null) {
        this.#batchPrefetch = undefined
        this.#batchPendingAtCheck = true
        return { fetch: false, pending: true }
      }
      stagingNamespace = `${this.#revisionRefs.root}/fetch/`
      prefetch = {
        confirmed: await this.#confirmedHistory(null),
        destination: `${stagingNamespace}${suffix}`,
      }
    } else {
      stagingNamespace = this.#syncFetchNamespace()
      prefetch = {
        destination: `${stagingNamespace}${suffix}`,
        ...(this.#modeChecked ? {} : { local: await this.#readLocalStateRef(this.#localRef()) }),
      }
    }
    this.#batchPrefetch = prefetch
    return {
      destination: prefetch.destination,
      fetch: true,
      pending: false,
      refspec: `+${this.#databaseRef.ref}:${prefetch.destination}`,
      stagingNamespace,
    }
  }

  #fetchedCommit(lines: readonly string[], ref: string): string {
    for (const line of lines) {
      const [oid, type, name] = line.split(" ")
      if (name === ref) {
        if (type === "commit" && oid) return oid
        throw new GitDbStorageError(
          `native Git fetched ${this.ref}, but it does not point directly to a commit`,
        )
      }
    }
    throw new GitDbStorageError(
      `native Git fetch of ${this.ref} succeeded but did not leave a readable ref at ${ref}`,
    )
  }

  /**
   * The `sync` read fetch. The remote revision is fetched into a pin private
   * to this call (`refs/gitdb/local/<remote key>/fetch/<time>-<nonce>/...`)
   * and read from that pin, so a concurrent fetch through the same cache, of
   * this or another remote, can never change which revision this open
   * verified. The remote-scoped tracking ref (`#trackingRef`) is then moved
   * to it and the pin deleted in one ref transaction; the tracking ref is
   * bookkeeping only (`readRevisions`, `previousCommit` diagnostics, keeping
   * objects reachable) and a failure to update it never fails the read. The
   * same listing that reads the pin back removes pins older than a day left
   * by interrupted processes, so the warm path stays one fetch plus two local
   * Git processes.
   */
  async #fetchSyncTip(prefetch?: BatchPrefetch): Promise<string | null> {
    const namespace = this.#syncFetchNamespace()
    const now = Date.now()
    const pin =
      prefetch?.destination ??
      `${namespace}${now}-${randomBytes(8).toString("hex")}/${this.#databaseRef.stagingSuffix}`
    const stale: string[] = []
    const resolve = async (ref: string): Promise<string> => {
      const { stdout } = await this.#git([
        "for-each-ref",
        "--format=%(objectname) %(objecttype) %(refname)",
        namespace,
      ])
      const lines = stdout.toString("utf8").split("\n")
      const commit = this.#fetchedCommit(lines, ref)
      for (const line of lines) {
        const [oid, , name] = line.split(" ")
        if (
          oid !== undefined &&
          name !== undefined &&
          name !== ref &&
          now - Number.parseInt(name.slice(namespace.length), 10) > STAGING_REF_STALE_MS
        ) {
          stale.push(`delete ${name} ${oid}`)
        }
      }
      return commit
    }
    const tracking = this.#trackingRef()
    const git = this.#gitRunner()
    let needsCleanup = true
    try {
      const commit =
        prefetch === undefined
          ? await this.#fetch(pin, resolve)
          : prefetch.found === true
            ? await resolve(pin)
            : null
      needsCleanup = commit !== null
      const own =
        commit === null
          ? [`delete ${tracking}`]
          : [`update ${tracking} ${commit}`, `delete ${pin} ${commit}`]
      const record = async (commands: readonly string[]) =>
        (await updateRefsAtomically(git, commands).catch(() => undefined))?.exitCode === 0
      // On failure, a stale pin may have been removed concurrently: record this fetch on its own.
      if ((await record([...own, ...stale])) || (stale.length > 0 && (await record(own)))) {
        needsCleanup = false
      }
      return commit
    } finally {
      if (needsCleanup) await this.#dropRef(pin)
    }
  }

  async #fetchWithDiagnostics(
    fetches: NativeGitFetchEvidence[],
    destination: string,
    resolve: (ref: string) => Promise<string>,
  ): Promise<string | null> {
    // The last revision this cache recorded for this remote and database ref.
    const previousCommit = await this.#resolveRef(this.#upstreamRef())
    const cachedObjectsBefore = await this.#countCachedObjects()
    const traceDir = await mkdtemp(join(tmpdir(), "gitdb-native-fetch-"))
    const packTrace = join(traceDir, "received.pack")
    try {
      // Git copies the pack exactly as received from the transport into this file.
      const fetched = await this.#fetchRef(destination, { GIT_TRACE_PACKFILE: packTrace })
      const received = await receivedPackStats(packTrace)
      const commit = fetched ? await resolve(destination) : null
      fetches.push({
        cachedObjectsAfter: await this.#countCachedObjects(),
        cachedObjectsBefore,
        commit,
        previousCommit,
        receivedObjects: received.objects,
        receivedPackBytes: received.bytes,
      })
      return commit
    } finally {
      await rm(traceDir, { force: true, recursive: true })
    }
  }

  async #fetchRef(destination: string, env: NodeJS.ProcessEnv = {}): Promise<boolean> {
    const proactiveConfig = await this.#proactiveAuthConfig()
    const result = await runGitAllowFailure(
      [
        ...proactiveConfig,
        "--git-dir",
        this.#cacheDir,
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        // A local-first cache is authoritative storage: Git's detached auto
        // maintenance would keep repacking it (and taking ref locks a local
        // commit never waits for) after the fetch returned. Its maintenance is
        // explicit (`cleanNativeGitCache`). Sync caches keep Phase 1 behavior.
        // Remote-authoritative caches skip it too: their confirmed-revision ref
        // is updated by compare-and-swap from every handle sharing the cache.
        ...(this.#mode === "sync" ? [] : ["--no-auto-maintenance"]),
        "--quiet",
        "--",
        this.#remote,
        `+${this.#databaseRef.ref}:${destination}`,
      ],
      { env, gitBinary: this.#gitBinary },
    )
    if (result.exitCode === 0) return true
    if (!result.stderr.split("\n").includes(`fatal: couldn't find remote ref ${this.ref}`)) {
      throw new GitDbStorageError(
        `native Git fetch of ${this.#branch} failed: ${redactCredentials(result.stderr.trim())}`,
      )
    }
    return false
  }

  async #listTree(commit: string): Promise<PinnedTree> {
    const { stdout } = await this.#git([
      "ls-tree",
      "-r",
      "-z",
      "--full-tree",
      commit,
      "--",
      this.#prefix,
    ])
    const blobs = new Map<string, string>()
    for (const record of stdout.toString("utf8").split("\0")) {
      const match = /^\d+ blob ([0-9a-f]+)\t(.+)$/s.exec(record)
      if (match?.[1] !== undefined && match[2] !== undefined) {
        blobs.set(match[2], match[1])
      }
    }
    return { blobs, commit }
  }

  /**
   * Reads a file of the pinned tree. In `localFirst` mode a file the tree lists
   * whose object cannot be read from the cache (missing, or not a blob) is
   * reported as corrupt local committed state; sync reads are unchanged.
   */
  async #readNullable(tree: PinnedTree | null, path: string): Promise<string | null> {
    const blob = tree?.blobs.get(path)
    if (tree === null || blob === undefined) {
      return null
    }
    const kept = this.#treeFiles.get(tree)
    const content = kept?.get(path)
    if (kept !== undefined && content !== undefined) {
      kept.delete(path)
      return content.toString("utf8")
    }
    if (this.#mode !== "localFirst") {
      if (this.#plumbing !== null) {
        try {
          const obj = await this.#plumbing.readObject(blob)
          if (obj !== null && obj.type === "blob") {
            return obj.content.toString("utf8")
          }
        } catch {
          // Fall back to one-shot cat-file below for exact error classification.
        }
      }
      return (await this.#git(["cat-file", "blob", blob])).stdout.toString("utf8")
    }
    const result = await runGitAllowFailure(
      ["--git-dir", this.#cacheDir, "cat-file", "blob", blob],
      { gitBinary: this.#gitBinary },
    )
    if (result.exitCode !== 0) {
      throw this.#corrupt(
        tree,
        `its ${path} object ${blob} cannot be read from the cache`,
        new GitDbStorageError(
          `git cat-file failed with exit code ${result.exitCode}: ${result.stderr.trim()}`,
        ),
      )
    }
    return result.stdout.toString("utf8")
  }

  async #resolveRef(ref: string): Promise<string | null> {
    const result = await runGitAllowFailure(
      ["--git-dir", this.#cacheDir, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
      { gitBinary: this.#gitBinary },
    )
    return result.exitCode === 0 ? result.stdout.toString("utf8").trim() : null
  }

  async #countCachedObjects(): Promise<number> {
    const { stdout } = await this.#git(["count-objects", "-v"])
    let total = 0
    for (const line of stdout.toString("utf8").split("\n")) {
      const [key, value] = line.split(": ")
      if (key === "count" || key === "in-pack") {
        total += Number.parseInt(value ?? "0", 10)
      }
    }
    return total
  }

  /**
   * Where `sync` publication records the last remote revision it fetched or
   * published, scoped to the remote identity like every other cache record:
   * `refs/gitdb/local/<remote key>/tracking/<branch>` for a branch and
   * `refs/gitdb/local/<remote key>/ref/<ref key>/tracking` for a custom ref.
   *
   * It is bookkeeping, never the authority for a read (see `#fetchSyncTip`).
   * Through Phase 3 a branch used the unscoped `refs/gitdb/remotes/<branch>`,
   * shared by every remote using the cache; that legacy ref cannot say which
   * remote it came from, so it is neither read nor written any more. It is
   * left in place (its objects stay reachable and serve as fetch negotiation
   * bases, so the first open of a legacy cache verifies by its ordinary fetch
   * and transfers nothing it already holds).
   */
  #trackingRef(): string {
    return this.#databaseRef.slot(`${LOCAL_REF_NAMESPACE}/${this.#remoteKey}`, "tracking")
  }

  #pushTarget(): { readonly label: string; readonly ref: string } {
    return { label: this.#databaseRef.label, ref: this.#databaseRef.ref }
  }

  #localRef(): string {
    return this.localCommittedRef
  }

  /**
   * Where fetches record the confirmed upstream revision. Sync publication
   * keeps the Phase 1 tracking ref. Local-first keeps it beside the local
   * committed ref, scoped to the same remote, so a fetch of another remote
   * through a shared cache never changes what this database was seeded from.
   */
  #upstreamRef(): string {
    switch (this.#mode) {
      case "localFirst":
        return this.#syncRefs.upstream
      case "remoteAuthoritative":
        return this.#revisionRefs.confirmed
      default:
        return this.#trackingRef()
    }
  }

  #gitRunnerProcess(config: readonly string[]) {
    return { args: [...config, "--git-dir", this.#cacheDir], gitBinary: this.#gitBinary }
  }

  #gitRunner(config: readonly string[] = []) {
    return async (
      args: readonly string[],
      options: { readonly env?: NodeJS.ProcessEnv; readonly input?: string } = {},
    ) =>
      await runGitAllowFailure([...config, "--git-dir", this.#cacheDir, ...args], {
        ...options,
        gitBinary: this.#gitBinary,
      })
  }

  async #git(args: readonly string[], inCache = true): Promise<{ readonly stdout: Buffer }> {
    return await runGit(inCache ? ["--git-dir", this.#cacheDir, ...args] : args, {
      gitBinary: this.#gitBinary,
    })
  }
}

/** What a verified fetch showed about a pending attempt. */
type AttemptEvidence =
  | {
      readonly kind: "committed"
      readonly evidence: "remoteTip" | "remoteAncestry"
      readonly observed: string
    }
  | { readonly kind: "excluded"; readonly observed: string }
  | {
      readonly kind: "unknown"
      readonly reason: Extract<
        NativeGitUnknownOutcomeReason,
        "remoteAtExpected" | "remoteUnavailable" | "historyIncomplete"
      >
      readonly observed: GitDbObservedRevision
      readonly detail: string
    }
  | {
      readonly kind: "violation"
      readonly violation: "deleted" | "rewritten"
      readonly observed: string | null
      readonly detail: string
      /** The violation is the one already recorded for the attempt (nothing new to record). */
      readonly recorded?: true
    }

/** A commit's database as `assertDatabaseHistoryExtends` compares it, with the tree it was read from. */
type PinnedHistoryView = GitDbRevisionHistoryView & {
  readonly tree: PinnedTree | null
  /** Structured mode: the stored version 3 manifest bytes; `null` without a database. */
  readonly structuredManifest?: string | null
}

/** Journal documents a structured publication may write (SPEC.md §2). */
const STRUCTURED_FILE =
  /^log\/(?:[0-9]{20}\.structured\.json|checkpoint\.structured\.json|checkpoint\/[0-9a-f]{64}\.json)$/

/** Structured artifacts a SQL-journal manifest never sits beside (SPEC.md §10 M5). */
const STRUCTURED_ARTIFACT = /^log\/(?:[^/]*\.structured\.json$|checkpoint)/

const CHECKPOINT_PAGE = /^log\/checkpoint\/[0-9a-f]{64}\.json$/

function describePaths(paths: readonly string[]): string {
  const sorted = [...paths].sort()
  const shown = sorted.slice(0, 3).join(", ")
  return sorted.length > 3 ? `${shown} and ${sorted.length - 3} more` : shown
}

function classifyStructuredFiles(
  publication: GitDbStructuredPublication,
  refuse: (reason: string) => Error,
  checkpointOnly = false,
): { readonly files: readonly { readonly path: string }[]; readonly segment: string | null } {
  let segment: string | null = null
  const seen = new Set<string>()
  for (const file of publication.files) {
    if (!STRUCTURED_FILE.test(file.path)) throw refuse(`it writes ${file.path}, outside log/`)
    if (seen.has(file.path)) throw refuse(`it writes ${file.path} twice`)
    seen.add(file.path)
    const match = /^log\/([0-9]{20})\.structured\.json$/.exec(file.path)
    if (match !== null) {
      if (segment !== null) throw refuse("it adds more than one transaction envelope")
      segment = match[1] as string
    }
  }
  if (segment === null && publication.files.length > 0 && !checkpointOnly) {
    throw refuse("it writes checkpoint documents without a transaction envelope")
  }
  return { files: publication.files, segment }
}

/** What is wrong with migration provenance (`GitDbMigrationProvenance`), or `null`. */
function migrationProvenanceProblem(migration: GitDbMigrationProvenance): string | null {
  if (migration.sourceFormat !== "sql" && migration.sourceFormat !== "gitdb.structured-journal") {
    return "its source format is neither sql nor gitdb.structured-journal"
  }
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(migration.sourceRevision)) {
    return "its source revision is not a full object id"
  }
  if (!Number.isSafeInteger(migration.sourceSequence) || migration.sourceSequence < 0) {
    return "its source sequence is not a count"
  }
  if (!/^sha256:[0-9a-f]{64}$/.test(migration.stateDigest)) {
    return "its state digest is malformed"
  }
  if (migration.history !== "checkpoint" && migration.history !== "reconstruction") {
    return "its history is neither checkpoint nor reconstruction"
  }
  return null
}

/** The `GitDB-Migration-*` commit trailers of a migration candidate (see `GitDbMigrationProvenance`). */
function migrationTrailers(migration: GitDbMigrationProvenance): string {
  return [
    `GitDB-Migration-Source-Format: ${migration.sourceFormat}`,
    `GitDB-Migration-Source-Revision: ${migration.sourceRevision}`,
    `GitDB-Migration-Source-Sequence: ${migration.sourceSequence}`,
    `GitDB-Migration-State-Digest: ${migration.stateDigest}`,
    `GitDB-Migration-History: ${migration.history}`,
  ].join("\n")
}

function assertDatabaseRelativePath(path: string): void {
  if (
    path.length === 0 ||
    path.startsWith("/") ||
    path.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new GitDbStorageError(
      `structured path ${JSON.stringify(path)} is not a database file path`,
    )
  }
}

function validateJournal(journal: string): "sql" | "structured" {
  if (journal !== "sql" && journal !== "structured") {
    throw new ConfigError(`journal must be "sql" or "structured", got ${JSON.stringify(journal)}`)
  }
  return journal
}

/** A visible snapshot page, relative to the prefix: `<table>/pages/<page>`. */
const SNAPSHOT_PAGE = /^[^/]+\/pages\/[^/]+$/

/**
 * The paths of the `entries` a candidate wrote that `include` selects
 * (relative to the prefix), in order, while their intended size stays within
 * `PREFETCH_RETAINED_BYTES` (#41). This only chooses which written files to
 * offer the batch; `#prefetchFiles` enforces the budget on actual sizes.
 */
function budgetedPaths(
  prefix: string,
  entries: readonly NativeGitTreeEntry[],
  include: (relative: string) => boolean,
): string[] {
  const paths: string[] = []
  let bytes = 0
  for (const entry of entries) {
    if (!include(entry.path.slice(prefix.length + 1))) continue
    bytes += Buffer.byteLength(entry.content, "utf8")
    if (bytes > PREFETCH_RETAINED_BYTES) break
    paths.push(entry.path)
  }
  return paths
}

function tableNames(tree: PinnedTree | null, prefix: string): readonly string[] {
  if (tree === null) {
    return []
  }
  const names = new Set<string>()
  for (const path of tree.blobs.keys()) {
    const [name, ...rest] = path.slice(prefix.length + 1).split("/")
    if (name !== undefined && name !== "log" && rest.length > 0) {
      names.add(name)
    }
  }
  return [...names].sort()
}

function visibleSnapshotIdentity(tree: PinnedTree | null, prefix: string): string | undefined {
  if (tree === null) {
    return undefined
  }
  const snapshotPath = `${prefix}/snapshot.json`
  if (!tree.blobs.has(snapshotPath)) {
    return undefined
  }
  const prefixSlash = `${prefix}/`
  const entries: string[] = []
  for (const [path, blob] of tree.blobs) {
    if (!path.startsWith(prefixSlash)) continue
    const relative = path.slice(prefixSlash.length)
    if (isVisibleSnapshotPath(relative)) {
      entries.push(`${relative}\0${blob}`)
    }
  }
  entries.sort()
  return entries.join("\n")
}

function isVisibleSnapshotPath(relative: string): boolean {
  if (relative === "snapshot.json") {
    return true
  }
  const parts = relative.split("/")
  const table = parts[0]
  if (table === undefined || table === "log" || parts.length < 2) {
    return false
  }
  if (parts.length === 2) {
    return parts[1] === "schema.json" || parts[1] === "pages.json" || parts[1] === "data.json"
  }
  return parts[1] === "pages"
}

async function isMissingOrEmptyDirectory(path: string): Promise<boolean> {
  try {
    const info = await stat(path)
    return info.isDirectory() && (await readdir(path)).length === 0
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return true
    }
    throw error
  }
}

const PACK_HEADER_BYTES = 12

/**
 * Reads the object count from the header of the pack Git received over the
 * transport and its size from the file system, without loading the pack.
 */
async function receivedPackStats(
  path: string,
): Promise<{ readonly bytes: number; readonly objects: number }> {
  let file: Awaited<ReturnType<typeof open>>
  try {
    file = await open(path, "r")
  } catch {
    return { bytes: 0, objects: 0 }
  }
  try {
    const { size } = await file.stat()
    if (size === 0) {
      return { bytes: 0, objects: 0 }
    }
    const header = Buffer.alloc(PACK_HEADER_BYTES)
    const { bytesRead } = await file.read(header, 0, PACK_HEADER_BYTES, 0)
    if (bytesRead < PACK_HEADER_BYTES || header.toString("latin1", 0, 4) !== "PACK") {
      throw new GitDbStorageError("native Git fetch received an unrecognized pack stream")
    }
    return { bytes: size, objects: header.readUInt32BE(8) }
  } finally {
    await file.close()
  }
}

function validateBootstrap(
  bootstrap: string,
  mode: NativeGitPublicationMode,
): NativeGitLocalBootstrap {
  if (bootstrap !== "none" && bootstrap !== "remote" && bootstrap !== "initialize") {
    throw new ConfigError(
      `native Git bootstrap must be "none", "remote" or "initialize", got ${JSON.stringify(bootstrap)}`,
    )
  }
  if (mode !== "localFirst" && bootstrap !== "none") {
    throw new ConfigError(
      `native Git bootstrap ${JSON.stringify(bootstrap)} applies only to publication "localFirst"; ${mode} publication always reads the remote`,
    )
  }
  return bootstrap
}

function sameManifest(a: string, b: string): boolean {
  try {
    return (
      stringifyPlaintext(parsePlaintextManifest(a)) ===
      stringifyPlaintext(parsePlaintextManifest(b))
    )
  } catch {
    return false
  }
}

function isMissingObject(error: unknown): boolean {
  return (
    error instanceof GitDbStorageError &&
    !(error instanceof NativeGitLocalStateCorruptError) &&
    /^Git object \S+ is (missing|ambiguous|a \w+, not a blob)/.test(error.message)
  )
}

function assertNever(value: never): never {
  throw new GitDbStorageError(`unexpected native Git bootstrap ${String(value)}`)
}

function validatePublicationMode(mode: string): NativeGitPublicationMode {
  if (mode !== "sync" && mode !== "localFirst" && mode !== "remoteAuthoritative") {
    throw new ConfigError(
      `native Git publication must be "sync", "localFirst" or "remoteAuthoritative", got ${JSON.stringify(mode)}`,
    )
  }
  return mode
}

function identityEnv(identity: NativeGitIdentity | undefined): NodeJS.ProcessEnv {
  if (identity === undefined) {
    return {}
  }
  const { email, name } = validateIdentity(identity)
  return {
    GIT_AUTHOR_EMAIL: email,
    GIT_AUTHOR_NAME: name,
    GIT_COMMITTER_EMAIL: email,
    GIT_COMMITTER_NAME: name,
  }
}

/** What a terminal refusal records about the tip; `undefined`: it was not observed. */
function outcomeObservation(
  observed: GitDbObservedRevision | undefined,
): NativeGitOutcomeObservation {
  if (observed === undefined) return { status: "unobserved" }
  return observed.status === "observed"
    ? { revision: observed.revision, status: "observed" }
    : { reason: observed.reason, status: "unavailable" }
}

/** A refusal because the ref no longer held the lease's expected value. */
function isLeaseConflict(error: unknown): boolean {
  return (
    error instanceof NativeGitRefConflictError ||
    (error instanceof NativeGitPublicationRejectedError &&
      !(error instanceof NativeGitProviderRefusedError) &&
      /incorrect old value|cannot lock ref|failed to lock|but expected|stale info/i.test(
        error.message,
      ))
  )
}

/** The remote reported that it already holds the pushed candidate (no ref update). */
function holdsCandidate(error: unknown): boolean {
  return (
    error instanceof NativeGitRefConflictError && /already holds the candidate/.test(error.message)
  )
}
