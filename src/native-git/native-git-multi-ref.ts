import { existsSync } from "node:fs"
import { mkdtemp, open, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { ConfigError, GitDbRevisionWriteUnavailableError, GitDbStorageError } from "../errors.js"
import { GitDb } from "../gitdb/database.js"
import type { SnapshotPolicy } from "../sql/engine.js"
import type { GitDbRevisionFreshness } from "../storage/store.js"
import type { GitDbDurabilityMode } from "../types.js"
import { runGitAllowFailure } from "./git-cli.js"
import {
  type NativeGitIdentity,
  redactCredentials,
  resolveCacheDir,
  validateGitBinary,
  validateRemote,
} from "./native-git-config.js"
import {
  type NativeGitBatchFetchTarget,
  NativeGitPlaintextStore,
  type NativeGitPlaintextStoreConfig,
  nativeGitBatchAccess,
} from "./native-git-plaintext-store.js"
import { resolveDatabaseRef, validateDatabaseRef } from "./native-git-ref.js"
import {
  type NativeGitSynchronizationPolicy,
  validateSynchronizationPolicy,
} from "./native-git-synchronizer.js"

/** Default number of refs fetched by one `git fetch` of a batched open. */
const DEFAULT_BATCH_SIZE = 100
/** Upper bound of `batchSize`: refspecs are passed on standard input, never on the command line. */
const MAX_BATCH_SIZE = 1000
/** Default number of databases materialized at once. */
const DEFAULT_CONCURRENCY = 8
const MAX_CONCURRENCY = 64
/** Age after which a private fetch ref is treated as left by an interrupted process. */
const STAGING_REF_STALE_MS = 24 * 60 * 60 * 1000
const OBJECT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/
const PACK_HEADER_BYTES = 12

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

export type NativeGitRefDiscoveryInput = {
  /** Remote URL or path, validated like `NativeGitPlaintextStoreConfig.remote`. */
  /**
   * A relative local path is resolved against the process working directory,
   * as stores and a listing through `cacheDir` resolve it.
   */
  readonly remote: string
  /**
   * The ref namespace to list, ending in `/`, such as `refs/gitdb-data/runs/`
   * or `refs/heads/db/`. Matching is an exact string prefix of the full ref
   * name (nested refs below it are included); Git's tail matching of
   * `ls-remote` patterns (`refs/other/refs/gitdb-data/runs/x` also matches
   * the pattern) is never trusted.
   */
  readonly prefix: string
  readonly gitBinary?: string
  /**
   * Optional bare cache whose Git configuration (for example `url.<base>.insteadOf`)
   * applies to the listing, as it does to fetches. Nothing is written to it.
   */
  readonly cacheDir?: string
}

export type NativeGitDiscoveredRef = {
  /** Full ref name, a valid database ref (`validateDatabaseRef`). */
  readonly ref: string
  /**
   * The object the remote advertised for the ref at listing time. It is not
   * verified (object type, database layout, history): opening the ref
   * fetches and verifies its own revision, and may observe a later one.
   */
  readonly advertised: string
}

export type NativeGitIgnoredRef = {
  readonly ref: string
  /** Why the ref under the prefix is not a database ref GitDB can address. */
  readonly detail: string
}

/**
 * One point-in-time listing of the remote's refs under a prefix. It is not a
 * catalog: nothing is stored, and refs created, moved or deleted after the
 * listing are not reflected. Listings of different prefixes, or a listing and
 * a later open, are not a consistent snapshot of the repository.
 */
export type NativeGitRefDiscovery = {
  readonly prefix: string
  /** Matching database refs, sorted by ref name. */
  readonly refs: readonly NativeGitDiscoveredRef[]
  /** Refs under the prefix that are not addressable database refs. */
  readonly ignored: readonly NativeGitIgnoredRef[]
  /** Refs the listing returned outside the prefix (tail matches), dropped. */
  readonly outsidePrefix: number
  /** Remote listing invocations (always 1). */
  readonly listings: number
}

/**
 * Prefix discovery (#28): lists the remote's refs under `prefix` with one
 * `git ls-remote` invocation, no fetch, no object transfer and no write to
 * the remote or any cache.
 *
 * The remote still advertises its refs to the listing as its protocol
 * requires (Git does not pass `ls-remote` patterns to the server, because
 * they are tail matches), so the listing's transfer grows with every ref of
 * the repository, not only those under the prefix.
 */
export async function discoverNativeGitRefs(
  input: NativeGitRefDiscoveryInput,
): Promise<NativeGitRefDiscovery> {
  const remote = validateRemote(input.remote)
  const prefix = validateRefPrefix(input.prefix)
  const gitBinary = validateGitBinary(input.gitBinary ?? "git")
  const gitDir =
    input.cacheDir === undefined
      ? undefined
      : await existingBareCache(resolveCacheDir(input.cacheDir), gitBinary)
  const listed = await listRemoteRefs({
    gitBinary,
    gitDir,
    patterns: [`${prefix}*`],
    // Without a cache the listing runs outside any repository (another
    // working directory), so a relative local path is made absolute first.
    remote: gitDir === undefined ? absoluteLocalPath(remote) : remote,
  })
  const refs: NativeGitDiscoveredRef[] = []
  const ignored: NativeGitIgnoredRef[] = []
  let outsidePrefix = 0
  for (const [ref, advertised] of listed) {
    if (!ref.startsWith(prefix)) {
      outsidePrefix += 1
      continue
    }
    try {
      validateDatabaseRef(ref)
      refs.push({ advertised, ref })
    } catch (error: unknown) {
      ignored.push({ detail: error instanceof Error ? error.message : String(error), ref })
    }
  }
  refs.sort((a, b) => compareRefs(a.ref, b.ref))
  ignored.sort((a, b) => compareRefs(a.ref, b.ref))
  return { ignored, listings: 1, outsidePrefix, prefix, refs }
}

/**
 * A discovery prefix: `refs/<namespace>/` or deeper, ending in `/`, such that
 * a ref directly below it can be a database ref (no reserved namespace, no
 * character Git refuses in ref names, no glob characters).
 */
export function validateRefPrefix(prefix: string): string {
  if (typeof prefix !== "string" || !prefix.endsWith("/") || !prefix.startsWith("refs/")) {
    throw new ConfigError(
      `native Git discovery prefix ${JSON.stringify(prefix)} is invalid: it must be a ref namespace such as refs/<namespace>/, ending in '/'`,
    )
  }
  try {
    validateDatabaseRef(`${prefix}x`)
  } catch (error: unknown) {
    throw new ConfigError(
      `native Git discovery prefix ${JSON.stringify(prefix)} is invalid: no database ref can be under it (${error instanceof Error ? error.message : String(error)})`,
    )
  }
  return prefix
}

/**
 * `remote` resolved against the working directory when it is a relative path
 * to an existing local directory. URLs (`<scheme>://`), scp-like addresses
 * (`host:path`, a ':' before any '/'), absolute paths and anything that does
 * not exist locally (such as a remote name, resolved from Git configuration)
 * are returned unchanged.
 */
function absoluteLocalPath(remote: string): string {
  if (isAbsolute(remote) || remote.includes("://")) return remote
  const colon = remote.indexOf(":")
  const slash = remote.indexOf("/")
  if (colon !== -1 && (slash === -1 || colon < slash)) return remote
  const path = resolve(remote)
  return existsSync(path) ? path : remote
}

// ---------------------------------------------------------------------------
// Batched open
// ---------------------------------------------------------------------------

/** Publication modes a batched open supports; see `NativeGitBatchOpenInput.publication`. */
export type NativeGitBatchPublication = "remoteAuthoritative" | "sync" | "localFirst"

export type NativeGitBatchOpenInput = {
  /** One persistent bare cache shared by every database of the batch. */
  readonly cacheDir: string
  readonly remote: string
  /**
   * Full database refs to open, each validated like the `ref` store option
   * (`refs/heads/<branch>` is that branch). Each ref may appear once. An
   * entry that is not a non-empty string (including a hole of a sparse
   * array) is a `config` failure of its position, never the default branch.
   */
  readonly refs: readonly string[]
  /**
   * - `remoteAuthoritative` (default): `freshness: "validate"` (default)
   *   fetches the selected refs in bounded batches, one `git fetch` per
   *   batch, and pins each database to the revision fetched for it, verified
   *   exactly like `GitDb.open`; `freshness: "cached"` opens each confirmed
   *   revision with no network operation.
   * - `sync`: batched fetch as above (freshness must be `validate`).
   * - `localFirst`: opens each existing local committed state with no network
   *   operation (freshness must be `cached`); nothing is bootstrapped or
   *   initialized.
   */
  readonly publication?: NativeGitBatchPublication
  readonly freshness?: GitDbRevisionFreshness
  /** Refs fetched by one `git fetch` (default 100, at most 1000). */
  readonly batchSize?: number
  /** Databases verified and materialized at once (default 8, at most 64). */
  readonly concurrency?: number
  readonly prefix?: string
  readonly identity?: NativeGitIdentity
  readonly gitBinary?: string
  readonly visibleSnapshotPageSizeBytes?: number
  /**
   * `localFirst` only, and only `{ mode: "manual" }` (the default): a
   * batched open never reaches the remote, and an automatic policy would
   * resume publication of pending local work on open. An automatic policy,
   * or a policy with another publication, is refused with `ConfigError`
   * before anything is read or written. Publish batch-opened local-first
   * handles explicitly with `flush()` or `sync()`, or open the database
   * singly with an automatic policy.
   */
  readonly synchronization?: NativeGitSynchronizationPolicy
  readonly snapshotPolicy?: SnapshotPolicy
  readonly durability?: GitDbDurabilityMode
  /** Records received pack size and objects of each batch fetch (see `NativeGitBatchFetch`). */
  readonly transferDiagnostics?: boolean
}

/** One remote operation of a batched open. */
export type NativeGitBatchFetch = {
  /** Index of the batch (in request order). */
  readonly batch: number
  readonly operation: "fetch" | "listing"
  /** Refs named by the operation. */
  readonly refs: number
  readonly outcome: "ok" | "missingRefs" | "failed"
  readonly durationMs: number
  /** With `transferDiagnostics`: size of the received pack, `0` when nothing was sent. */
  readonly receivedPackBytes?: number
  /** With `transferDiagnostics`: objects in the received pack. */
  readonly receivedObjects?: number
}

export type NativeGitBatchOpenEntry =
  | {
      readonly ref: string
      readonly status: "opened"
      readonly db: GitDb
      readonly store: NativeGitPlaintextStore
      /** The revision the handle serves; `null` for a database whose ref is absent locally. */
      readonly revision: string | null
      /**
       * Remote-authoritative: the handle serves a pending view, because a
       * publication attempt of this database was pending when its revision
       * was pinned (also when the attempt started during the batch fetch,
       * and on cached opens): it serves the last confirmed view, not the
       * fetched revision. Always `false` for `sync` and `localFirst`.
       */
      readonly pendingPublication: boolean
      readonly batch: number | null
    }
  | {
      readonly ref: string
      /**
       * No database to open, and nothing was opened, initialized or written:
       *
       * - `absent`: the remote has no such ref, and (remote-authoritative)
       *   the cache never confirmed one;
       * - `uninitialized` (`sync`, `localFirst`): the revision holds no
       *   database under the prefix. A single `GitDb.open` of these modes
       *   would write a new manifest; a batched open never writes.
       *   Remote-authoritative opens of such a revision are write-free and
       *   return an `opened` empty handle, as `GitDb.open` does.
       */
      readonly status: "missing"
      readonly reason: "absent" | "uninitialized"
      readonly batch: number | null
    }
  | {
      readonly ref: string
      readonly status: "failed"
      /**
       * `config`: the ref is not a valid database ref; `prepare`: the local
       * pre-network checks refused it (for example unpublished local-first
       * work or an unreadable confirmed revision); `fetch`: the batch fetch
       * failed, so nothing about this ref was observed; `open`: the fetched
       * or cached revision was refused, with the same typed error a single
       * `GitDb.open` raises (for example `GitDbRevisionHistoryError` for a
       * deleted or rewritten ref), or `GitDbBatchOpenRetryError` when a
       * publication attempt pending at the pre-network check (so not fetched)
       * settled before the open: the batch never fetches one ref alone, and
       * nothing was installed or changed, so open it again.
       */
      readonly stage: "config" | "prepare" | "fetch" | "open"
      readonly error: Error
      readonly batch: number | null
    }

export type NativeGitBatchOpenResult = {
  /** One entry per requested ref, in request order. */
  readonly entries: readonly NativeGitBatchOpenEntry[]
  /** Every remote operation, in order: one fetch per batch, plus at most a listing and a refetch. */
  readonly remoteOperations: readonly NativeGitBatchFetch[]
}

type Slot = {
  readonly index: number
  readonly ref: string
  entry?: NativeGitBatchOpenEntry
  store?: NativeGitPlaintextStore
  target?: NativeGitBatchFetchTarget
  found?: boolean
}

/**
 * Batched selective open (#28) of many databases on one remote through one
 * shared bare cache. Every database keeps its own independent bookkeeping
 * (confirmed revision, local-first refs, pending publication attempts), as
 * with separate `NativeGitPlaintextStore` instances; the cache only shares
 * immutable objects.
 *
 * Validating opens fetch only the requested refs (never a prefix or glob, so
 * unselected databases are not hydrated), with one `git fetch` per batch of
 * up to `batchSize` refs. A batch whose fetch fails because some requested
 * refs do not exist runs one listing of exactly those refs and one fetch of
 * the refs that do exist, never a fetch per ref; any other fetch failure
 * fails every ref of that batch and nothing about them changes. Each
 * fetched revision lands in a private ref named by its own store and is then
 * verified and materialized exactly as `GitDb.open` does (commit object
 * type, append-only history against the confirmed revision, database
 * layout), with up to `concurrency` databases at once.
 *
 * The result reports each ref separately; one ref's failure never affects
 * another. Refs are observed independently (by separate fetches when they
 * fall in different batches, and with no cross-ref guarantee within one),
 * so the opened revisions are not a consistent snapshot of the repository.
 * Nothing is ever initialized, no schema is written and no write reaches the
 * remote: an absent ref is reported `missing`, and a ref the cache had
 * confirmed but the remote no longer holds fails with the deletion error.
 * Private fetch refs are removed before this resolves.
 */
export async function openNativeGitDatabases(
  input: NativeGitBatchOpenInput,
): Promise<NativeGitBatchOpenResult> {
  const publication = input.publication ?? "remoteAuthoritative"
  if (!["remoteAuthoritative", "sync", "localFirst"].includes(publication)) {
    throw new ConfigError(
      `native Git batched open publication must be "remoteAuthoritative", "sync" or "localFirst", got ${JSON.stringify(publication)}`,
    )
  }
  const freshness = input.freshness ?? (publication === "localFirst" ? "cached" : "validate")
  if (freshness !== "validate" && freshness !== "cached") {
    throw new ConfigError(
      `revision freshness must be "validate" or "cached", got ${JSON.stringify(freshness)}`,
    )
  }
  if (publication === "sync" && freshness !== "validate") {
    throw new ConfigError(
      'native Git publication "sync" always reads the remote: use freshness "validate"',
    )
  }
  if (publication === "localFirst" && freshness !== "cached") {
    throw new ConfigError(
      'native Git publication "localFirst" opens local committed state only: use freshness "cached"',
    )
  }
  if (input.synchronization !== undefined) {
    if (publication !== "localFirst") {
      throw new ConfigError(
        'native Git batched open synchronization applies only to publication "localFirst"',
      )
    }
    if (validateSynchronizationPolicy(input.synchronization).mode !== "manual") {
      throw new ConfigError(
        'native Git batched opens never reach the remote: synchronization must be { mode: "manual" } (an automatic policy would publish pending local work on open); publish with flush() or sync(), or open the database singly',
      )
    }
  }
  const batchSize = boundedInteger(input.batchSize, DEFAULT_BATCH_SIZE, MAX_BATCH_SIZE, "batchSize")
  const concurrency = boundedInteger(
    input.concurrency,
    DEFAULT_CONCURRENCY,
    MAX_CONCURRENCY,
    "concurrency",
  )
  if (!Array.isArray(input.refs)) {
    throw new ConfigError("native Git batched open refs must be an array of full refs")
  }
  const cacheDir = resolveCacheDir(input.cacheDir)
  const remote = validateRemote(input.remote)
  const gitBinary = validateGitBinary(input.gitBinary ?? "git")

  // Every position, holes of a sparse array included, in request order.
  const requested: readonly unknown[] = Array.from(input.refs as readonly unknown[])
  const slots: Slot[] = requested.map((ref, index) => ({
    index,
    ref:
      (typeof ref === "object" && ref !== null) || typeof ref === "function"
        ? typeof ref
        : String(ref),
  }))
  const seen = new Map<string, number>()
  for (const slot of slots) {
    let canonical: string
    try {
      const ref = requested[slot.index]
      if (typeof ref !== "string" || ref.length === 0) {
        // Never `resolveDatabaseRef({ ref: undefined })`, which is the default branch.
        throw new ConfigError(
          `native Git batched open refs[${slot.index}] must be a non-empty full database ref string, got ${ref === "" ? '""' : slot.ref}`,
        )
      }
      canonical = resolveDatabaseRef({ ref }).ref
    } catch (error: unknown) {
      slot.entry = failed(slot.ref, "config", error, null)
      continue
    }
    const previous = seen.get(canonical)
    if (previous !== undefined) {
      throw new ConfigError(
        `native Git batched open names database ref ${canonical} more than once (refs[${previous}] and refs[${slot.index}])`,
      )
    }
    seen.set(canonical, slot.index)
  }

  const storeConfig = (ref: string): NativeGitPlaintextStoreConfig => ({
    cacheDir,
    gitBinary,
    publication,
    ref,
    remote,
    ...(input.prefix === undefined ? {} : { prefix: input.prefix }),
    ...(input.identity === undefined ? {} : { identity: input.identity }),
    ...(input.visibleSnapshotPageSizeBytes === undefined
      ? {}
      : { visibleSnapshotPageSizeBytes: input.visibleSnapshotPageSizeBytes }),
    // Validated above: only a manual local-first policy reaches a store.
    ...(input.synchronization === undefined ? {} : { synchronization: input.synchronization }),
  })
  for (const slot of slots) {
    if (slot.entry !== undefined) continue
    try {
      slot.store = new NativeGitPlaintextStore(storeConfig(slot.ref))
    } catch (error: unknown) {
      slot.entry = failed(slot.ref, "config", error, null)
    }
  }
  const live = slots.filter((slot) => slot.entry === undefined)
  const access = nativeGitBatchAccess()
  const operations: NativeGitBatchFetch[] = []
  if (live.length > 0) {
    // One cache check for the whole batch (creating the cache when it does
    // not exist yet, as an ordinary open does), shared by every store.
    const [first, ...rest] = live
    const ready = access.ensureCache(first?.store as NativeGitPlaintextStore)
    for (const slot of rest) access.cacheReady(slot.store as NativeGitPlaintextStore, ready)
    await ready
  }

  const openOptions = {
    // Only revision-aware (remote-authoritative) stores take a freshness.
    ...(publication === "remoteAuthoritative" ? { freshness } : {}),
    ...(input.snapshotPolicy === undefined ? {} : { snapshotPolicy: input.snapshotPolicy }),
    ...(input.durability === undefined ? {} : { durability: input.durability }),
  }
  const open = async (slot: Slot, batch: number | null): Promise<void> => {
    const store = slot.store as NativeGitPlaintextStore
    try {
      if (publication !== "remoteAuthoritative") {
        // The legacy open path writes a manifest for a database without one
        // (or with an empty journal); a batched open never writes. Reading
        // the manifest pins the revision the open then uses.
        const manifest = await access.preload(store)
        if (manifest === null) {
          slot.entry = {
            batch,
            reason: slot.found === false ? "absent" : "uninitialized",
            ref: slot.ref,
            status: "missing",
          }
          return
        }
        if (manifest.sequence === 0) {
          throw new GitDbRevisionWriteUnavailableError(
            `native Git database ${slot.ref} has an empty journal (sequence 0): opening it in publication "${publication}" would rewrite its manifest, and a batched open never writes; nothing was written`,
          )
        }
      }
      const db = await GitDb.open({ ...openOptions, store })
      const revision =
        publication === "remoteAuthoritative"
          ? (db.getRevision()?.revision ?? null)
          : access.pinnedCommit(store)
      if (slot.found === false && revision === null && batch !== null) {
        // An absent ref the cache never confirmed: an empty, uninitialized
        // view. Reported as missing; nothing was initialized or written.
        slot.entry = { batch, reason: "absent", ref: slot.ref, status: "missing" }
        return
      }
      slot.entry = {
        batch,
        db,
        // What the pin actually installed, not the pre-network check.
        pendingPublication: publication === "remoteAuthoritative" && access.pinnedPending(store),
        ref: slot.ref,
        revision,
        status: "opened",
        store,
      }
    } catch (error: unknown) {
      slot.entry = failed(slot.ref, "open", error, batch)
    }
  }

  if (freshness === "cached") {
    await forEachLimited(live, concurrency, async (slot) => await open(slot, null))
    return { entries: slots.map(entryOf), remoteOperations: operations }
  }

  const destinations: string[] = []
  let cleaned = false
  try {
    for (let start = 0, batch = 0; start < live.length; start += batchSize, batch += 1) {
      const members = live.slice(start, start + batchSize)
      await forEachLimited(members, concurrency, async (slot) => {
        try {
          slot.target = await access.prepare(slot.store as NativeGitPlaintextStore)
          if (slot.target.fetch) destinations.push(slot.target.destination)
        } catch (error: unknown) {
          slot.entry = failed(slot.ref, "prepare", error, batch)
        }
      })
      if (!cleaned) {
        const namespace = members.find((slot) => slot.target?.fetch === true)?.target
        if (namespace?.fetch === true) {
          await removeStaleStagingRefs(cacheDir, gitBinary, namespace.stagingNamespace)
          cleaned = true
        }
      }
      const fetching = members.filter((slot) => slot.entry === undefined && slot.target?.fetch)
      await fetchBatch({
        batch,
        cacheDir,
        gitBinary,
        noAutoMaintenance: publication !== "sync",
        operations,
        remote,
        slots: fetching,
        transferDiagnostics: input.transferDiagnostics === true,
      })
      for (const slot of fetching) {
        if (slot.found !== undefined)
          access.fetched(slot.store as NativeGitPlaintextStore, slot.found)
      }
      await forEachLimited(
        members.filter((slot) => slot.entry === undefined),
        concurrency,
        async (slot) => await open(slot, batch),
      )
    }
  } finally {
    // Every store removes its own private ref once it has read it; this only
    // removes those of refs that were never opened (failed fetches, refused
    // pre-checks). Deleting an absent ref is a no-op.
    await deleteRefs(cacheDir, gitBinary, destinations)
  }
  return { entries: slots.map(entryOf), remoteOperations: operations }
}

function entryOf(slot: Slot): NativeGitBatchOpenEntry {
  if (slot.entry === undefined) {
    throw new GitDbStorageError(`native Git batched open left ${slot.ref} without a result`)
  }
  return slot.entry
}

function failed(
  ref: string,
  stage: "config" | "prepare" | "fetch" | "open",
  error: unknown,
  batch: number | null,
): NativeGitBatchOpenEntry {
  return {
    batch,
    error: error instanceof Error ? error : new Error(String(error)),
    ref,
    stage,
    status: "failed",
  }
}

/**
 * One `git fetch` of every slot's refspec. When it fails only because some
 * requested refs are absent, one listing of exactly those refs decides which
 * exist and one more fetch brings those; refs the listing does not show are
 * `found: false`. No further retry: a batch that still fails is reported
 * failed for every slot still unfetched.
 */
async function fetchBatch(input: {
  readonly batch: number
  readonly cacheDir: string
  readonly gitBinary: string
  readonly noAutoMaintenance: boolean
  readonly operations: NativeGitBatchFetch[]
  readonly remote: string
  readonly slots: readonly Slot[]
  readonly transferDiagnostics: boolean
}): Promise<void> {
  if (input.slots.length === 0) return
  const refspec = (slot: Slot) => (slot.target?.fetch === true ? slot.target.refspec : "")
  const first = await fetchRefspecs({ ...input, refspecs: input.slots.map(refspec) })
  if (first.ok) {
    for (const slot of input.slots) slot.found = true
    return
  }
  if (!first.missingRef) {
    for (const slot of input.slots) slot.entry = failed(slot.ref, "fetch", first.error, input.batch)
    return
  }
  const listingStarted = performance.now()
  let listed: Map<string, string>
  try {
    listed = await listRemoteRefs({
      gitBinary: input.gitBinary,
      gitDir: input.cacheDir,
      patterns: input.slots.map((slot) => (slot.store as NativeGitPlaintextStore).ref),
      remote: input.remote,
    })
  } catch (error: unknown) {
    input.operations.push({
      batch: input.batch,
      durationMs: performance.now() - listingStarted,
      operation: "listing",
      outcome: "failed",
      refs: input.slots.length,
    })
    for (const slot of input.slots) slot.entry = failed(slot.ref, "fetch", error, input.batch)
    return
  }
  input.operations.push({
    batch: input.batch,
    durationMs: performance.now() - listingStarted,
    operation: "listing",
    outcome: "ok",
    refs: input.slots.length,
  })
  const present = input.slots.filter((slot) =>
    listed.has((slot.store as NativeGitPlaintextStore).ref),
  )
  for (const slot of input.slots) {
    if (!present.includes(slot)) slot.found = false
  }
  if (present.length === 0) return
  const second = await fetchRefspecs({ ...input, refspecs: present.map(refspec) })
  for (const slot of present) {
    if (second.ok) {
      slot.found = true
    } else {
      slot.entry = failed(slot.ref, "fetch", second.error, input.batch)
    }
  }
}

async function fetchRefspecs(input: {
  readonly batch: number
  readonly cacheDir: string
  readonly gitBinary: string
  readonly noAutoMaintenance: boolean
  readonly operations: NativeGitBatchFetch[]
  readonly remote: string
  readonly refspecs: readonly string[]
  readonly transferDiagnostics: boolean
}): Promise<
  | { readonly ok: true }
  | { readonly ok: false; readonly missingRef: boolean; readonly error: Error }
> {
  const started = performance.now()
  const traceDir = input.transferDiagnostics
    ? await mkdtemp(join(tmpdir(), "gitdb-native-batch-"))
    : null
  try {
    const result = await runGitAllowFailure(
      [
        "--git-dir",
        input.cacheDir,
        "fetch",
        "--stdin",
        "--no-tags",
        "--no-write-fetch-head",
        ...(input.noAutoMaintenance ? ["--no-auto-maintenance"] : []),
        "--quiet",
        "--",
        input.remote,
      ],
      {
        env: traceDir === null ? {} : { GIT_TRACE_PACKFILE: join(traceDir, "received.pack") },
        gitBinary: input.gitBinary,
        input: `${input.refspecs.join("\n")}\n`,
      },
    )
    const missingRef = result.stderr
      .split("\n")
      .some((line) => line.startsWith("fatal: couldn't find remote ref "))
    const received =
      traceDir === null ? null : await receivedPackStats(join(traceDir, "received.pack"))
    input.operations.push({
      batch: input.batch,
      durationMs: performance.now() - started,
      operation: "fetch",
      outcome: result.exitCode === 0 ? "ok" : missingRef ? "missingRefs" : "failed",
      refs: input.refspecs.length,
      ...(received === null
        ? {}
        : { receivedObjects: received.objects, receivedPackBytes: received.bytes }),
    })
    if (result.exitCode === 0) return { ok: true }
    return {
      error: new GitDbStorageError(
        `native Git batch fetch of ${input.refspecs.length} ref(s) failed: ${redactCredentials(result.stderr.trim())}`,
      ),
      missingRef,
      ok: false,
    }
  } finally {
    if (traceDir !== null) await rm(traceDir, { force: true, recursive: true })
  }
}

/** One `git ls-remote --refs`, filtered to exact names (patterns are tail matches). */
async function listRemoteRefs(input: {
  readonly gitBinary: string
  readonly gitDir: string | undefined
  readonly patterns: readonly string[]
  readonly remote: string
}): Promise<Map<string, string>> {
  const result = await runGitAllowFailure(
    [
      ...(input.gitDir === undefined ? [] : ["--git-dir", input.gitDir]),
      "ls-remote",
      "--refs",
      input.remote,
      ...input.patterns,
    ],
    // Outside a cache, run from a directory that is not inside a repository.
    { ...(input.gitDir === undefined ? { cwd: tmpdir() } : {}), gitBinary: input.gitBinary },
  )
  if (result.exitCode !== 0) {
    throw new GitDbStorageError(
      `native Git ref listing failed: ${redactCredentials(result.stderr.trim())}`,
    )
  }
  const refs = new Map<string, string>()
  for (const line of result.stdout.toString("utf8").split("\n")) {
    if (line === "") continue
    const tab = line.indexOf("\t")
    const oid = line.slice(0, tab)
    const ref = line.slice(tab + 1)
    if (tab <= 0 || !OBJECT_ID.test(oid) || !ref.startsWith("refs/")) {
      throw new GitDbStorageError(
        `native Git ref listing returned an unreadable line: ${JSON.stringify(line)}`,
      )
    }
    refs.set(ref, oid)
  }
  return refs
}

async function existingBareCache(cacheDir: string, gitBinary: string): Promise<string> {
  const bare = await runGitAllowFailure(
    ["--git-dir", cacheDir, "rev-parse", "--is-bare-repository"],
    {
      gitBinary,
    },
  )
  if (bare.exitCode !== 0 || bare.stdout.toString("utf8").trim() !== "true") {
    throw new ConfigError(`native Git discovery cacheDir ${cacheDir} is not a bare Git repository`)
  }
  return cacheDir
}

async function removeStaleStagingRefs(
  cacheDir: string,
  gitBinary: string,
  namespace: string,
): Promise<void> {
  const listed = await runGitAllowFailure(
    ["--git-dir", cacheDir, "for-each-ref", "--format=%(objectname) %(refname)", namespace],
    { gitBinary },
  )
  if (listed.exitCode !== 0) return
  const now = Date.now()
  const stale: string[] = []
  for (const line of listed.stdout.toString("utf8").split("\n")) {
    const [oid, ref] = line.split(" ")
    const created = Number.parseInt(ref?.slice(namespace.length) ?? "", 10)
    if (oid !== undefined && ref !== undefined && now - created > STAGING_REF_STALE_MS) {
      stale.push(`delete ${ref} ${oid}`)
    }
  }
  if (stale.length === 0) return
  // Compare-and-swap per ref, best effort; one transaction fails whole when a
  // concurrent cleanup removed one first, so fall back to single deletes.
  const all = await runGitAllowFailure(["--git-dir", cacheDir, "update-ref", "--stdin"], {
    gitBinary,
    input: `${stale.join("\n")}\n`,
  })
  if (all.exitCode === 0) return
  for (const command of stale) {
    const [, ref, oid] = command.split(" ")
    await runGitAllowFailure(
      ["--git-dir", cacheDir, "update-ref", "-d", ref as string, oid as string],
      {
        gitBinary,
      },
    ).catch(() => undefined)
  }
}

async function deleteRefs(
  cacheDir: string,
  gitBinary: string,
  refs: readonly string[],
): Promise<void> {
  if (refs.length === 0) return
  await runGitAllowFailure(["--git-dir", cacheDir, "update-ref", "--stdin"], {
    gitBinary,
    input: `${refs.map((ref) => `delete ${ref}`).join("\n")}\n`,
  }).catch(() => undefined)
}

async function forEachLimited<T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const item = items[next] as T
      next += 1
      await work(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}

function boundedInteger(
  value: number | undefined,
  fallback: number,
  max: number,
  name: string,
): number {
  const resolved = value ?? fallback
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > max) {
    throw new ConfigError(`native Git batched open ${name} must be an integer from 1 to ${max}`)
  }
  return resolved
}

function compareRefs(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

async function receivedPackStats(
  path: string,
): Promise<{ readonly bytes: number; readonly objects: number }> {
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(path, "r")
  } catch {
    return { bytes: 0, objects: 0 }
  }
  try {
    const { size } = await handle.stat()
    if (size < PACK_HEADER_BYTES) return { bytes: size, objects: 0 }
    const header = Buffer.alloc(PACK_HEADER_BYTES)
    await handle.read(header, 0, PACK_HEADER_BYTES, 0)
    return { bytes: size, objects: header.readUInt32BE(8) }
  } finally {
    await handle.close()
  }
}
