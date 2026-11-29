import { createHash } from "node:crypto"
import { GitDbStorageError } from "../errors.js"
import { runGitAllowFailure } from "./git-cli.js"
import {
  lockRefAt,
  NativeGitLocalRefConflictError,
  NativeGitModeConflictError,
  type RefLock,
} from "./native-git-publication.js"
import {
  NativeGitRecoveryJournal,
  nativeGitRecoveryRefs,
  nativeGitRevisionRefs,
  pendingError,
  REVISION_REF_NAMESPACE,
  readAttemptTarget,
} from "./native-git-recovery.js"
import { resolveDatabaseRef } from "./native-git-ref.js"
import { LOCAL_NAMESPACE, NativeGitSyncState } from "./native-git-sync-state.js"

/**
 * Same-cache readiness of a lifecycle ref (#39): a ref a lifecycle group
 * deletes (a deletion or a move's source) or creates (a move's
 * destination).
 *
 * The publication guard and the #30 readiness check are keyed by the
 * configured remote spelling and prefix of one store. The same physical
 * repository can be reached from one cache through other spellings (its raw
 * path, a symlink, a rewritten URL) and the same ref can hold databases
 * under other prefixes, each with its own bookkeeping namespace. Ordinary
 * writes are safe across them (every push is leased and the ref's
 * publication fence serializes publishers), but a lifecycle operation is
 * destructive: deleting or moving a ref while another authority of the same
 * cache holds unpublished local-first commits, an unresolved local-first
 * attempt or an unresolved single-ref attempt of that ref would orphan that
 * work (its lease names the deleted revision) or create a ref under it.
 *
 * So a lifecycle ref is ready only if NO authority of the cache, whatever
 * its remote spelling or prefix, has such work for that ref name. A remote
 * key is a one-way hash of a spelling, so whether another key reaches the
 * same repository cannot be proven from the cache: any such work for the
 * same ref name refuses (conservative per cache and ref; other ref names are
 * never affected, clean local-first state never refuses).
 *
 * Local-first commits never take a publication guard (they must not wait
 * for pushes), so a lifecycle publication also holds the ref's lifecycle
 * fence (`lifecycleFenceRef`) from before this check through its push and
 * settlement; every local-first commit of that ref name verifies the fence
 * in its own ref transaction and is refused at once while it is held.
 */

const LIFECYCLE_FENCE_NAMESPACE = "refs/gitdb/groups/lifecycle-fences"

/** How long a lifecycle publication waits for the lifecycle fence (held only for an instant by local commits). */
export const LIFECYCLE_FENCE_TIMEOUT_MS = 60_000

/**
 * The lifecycle fence of `ref` on a cache: a ref that never exists and is
 * only ever locked, keyed by the full ref name alone (like the #32
 * publication fence, `groupFenceRef`). Only lifecycle publications and the
 * explicit retry of a lifecycle group hold it; local-first commits of the
 * ref name verify it (absent) in their ref transaction, so they never wait
 * for an ordinary push but cannot land while a lifecycle push of the ref is
 * prepared or in flight.
 */
export function lifecycleFenceRef(ref: string): string {
  return `${LIFECYCLE_FENCE_NAMESPACE}/${createHash("sha256").update(ref, "utf8").digest("hex").slice(0, 32)}`
}

/** Acquires the lifecycle fence of `ref` (see `lifecycleFenceRef`); nothing may be pushed without it. */
export async function acquireLifecycleFence(
  input: { readonly cacheDir: string; readonly gitBinary: string },
  ref: string,
  timeoutMs: number = LIFECYCLE_FENCE_TIMEOUT_MS,
): Promise<RefLock> {
  const fence = lifecycleFenceRef(ref)
  try {
    return await lockRefAt(
      {
        args: ["-c", "gitdb.lock=lifecycle-fence", "--git-dir", input.cacheDir],
        gitBinary: input.gitBinary,
      },
      { expected: null, ref: fence, timeoutMs },
    )
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new GitDbStorageError(
      `native Git could not acquire the lifecycle fence of ${ref} (${fence}) on cache ${input.cacheDir}${error instanceof NativeGitLocalRefConflictError ? ` within ${timeoutMs} ms` : ""}; nothing was recorded or pushed: ${detail}`,
      { cause: error },
    )
  }
}

/**
 * Refuses (before anything is recorded or pushed) when any authority of the
 * cache has unpublished or unresolved local-first work
 * (`NativeGitModeConflictError`) or an unresolved single-ref attempt
 * (`GitDbPublicationPendingError`) for `ref`. Durable local state only: one
 * `for-each-ref` when nothing is found, no network operation, no change.
 */
export async function assertLifecycleRefReady(
  input: { readonly cacheDir: string; readonly gitBinary: string },
  ref: string,
  detail: string,
): Promise<void> {
  const databaseRef = resolveDatabaseRef({ ref })
  const git = (args: readonly string[]) =>
    runGitAllowFailure(["--git-dir", input.cacheDir, ...args], { gitBinary: input.gitBinary })
  // Patterns over every remote key (and prefix key); each match is checked
  // exactly below, so a pattern that matches more is harmless.
  const listed = await git([
    "for-each-ref",
    "--format=%(refname)",
    databaseRef.slot(`${LOCAL_NAMESPACE}/*`, "heads"),
    databaseRef.slot(`${LOCAL_NAMESPACE}/*`, "inflight"),
    databaseRef.slot(`${REVISION_REF_NAMESPACE}/*/*`, "pending"),
  ])
  if (listed.exitCode !== 0) {
    throw new GitDbStorageError(
      `native Git could not read the same-cache state of ${ref} on cache ${input.cacheDir}; ${detail}: ${listed.stderr.trim()}`,
    )
  }
  const names = listed.stdout
    .toString("utf8")
    .split("\n")
    .filter((name) => name !== "")
  if (names.length === 0) return
  const localKeys = new Set<string>()
  const pendingRoots = new Set<string>()
  for (const name of names) {
    const parts = name.split("/")
    if (name.startsWith(`${LOCAL_NAMESPACE}/`)) {
      const key = parts[3] as string
      const root = `${LOCAL_NAMESPACE}/${key}`
      if (name === databaseRef.slot(root, "heads") || name === databaseRef.slot(root, "inflight")) {
        localKeys.add(key)
      }
    } else if (name.startsWith(`${REVISION_REF_NAMESPACE}/`)) {
      const root = `${REVISION_REF_NAMESPACE}/${parts[3]}/${parts[4]}`
      if (name === databaseRef.slot(root, "pending")) pendingRoots.add(root)
    }
  }
  for (const key of [...localKeys].sort()) {
    const state = new NativeGitSyncState({
      cacheDir: input.cacheDir,
      databaseRef,
      gitBinary: input.gitBinary,
      ready: async () => undefined,
      remoteKey: key,
    })
    const work = await state.readUnsettledWork()
    if (work.inFlight) {
      throw new NativeGitModeConflictError(
        `native Git cache ${input.cacheDir} holds an unresolved local-first publication attempt on ${ref} (${state.refs.inFlight}, possibly through another remote spelling of the same repository); settle it with publication "localFirst" first; ${detail}`,
      )
    }
    if (work.pendingCommits > 0) {
      throw new NativeGitModeConflictError(
        `native Git cache ${input.cacheDir} holds ${work.pendingCommits} local-first commit(s) on ${ref} that are not published upstream (${state.refs.local}, possibly through another remote spelling of the same repository); flush them with publication "localFirst" first; ${detail}`,
      )
    }
  }
  for (const root of [...pendingRoots].sort()) {
    const refs = nativeGitRecoveryRefs(root, databaseRef)
    const recordId = (
      await git(["rev-parse", "--verify", "--quiet", `${refs.pending}^{commit}`])
    ).stdout
      .toString("utf8")
      .trim()
    if (recordId === "") continue
    // Bind the record to the authority it names, then read it through that
    // authority's journal, which verifies it completely.
    const target = await readAttemptTarget(input, recordId)
    if (
      target.ref !== databaseRef.ref ||
      nativeGitRevisionRefs(target.remoteKey, target.prefix, databaseRef).root !== root
    ) {
      throw new GitDbStorageError(
        `native Git cache ${input.cacheDir} holds a pending publication attempt in ${refs.pending} that does not belong to that slot; ${detail}`,
      )
    }
    const pending = await new NativeGitRecoveryJournal({
      cacheDir: input.cacheDir,
      gitBinary: input.gitBinary,
      refs,
      target,
    }).readPending()
    if (pending !== null) throw pendingError(pending, detail)
  }
}
