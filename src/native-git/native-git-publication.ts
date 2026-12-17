import { spawn } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GitDbStorageError } from "../errors.js"
import { redactCredentials } from "./native-git-config.js"

/** The remote refused the ref update; the remote ref was not changed by this publication. */
export class NativeGitPublicationRejectedError extends GitDbStorageError {
  readonly name: string = "NativeGitPublicationRejectedError"
}

/** Why a Git hosting provider refused a ref update, as far as its report says. */
export type NativeGitProviderRefusalReason =
  /** The ref is in a namespace the provider hides or manages (GitHub `refs/pull/`: "deny updating a hidden ref"). */
  | "hiddenRef"
  /** A protected-ref or branch-protection rule refused it (for example GitHub `GH006`, `GH013`). */
  | "protectedRef"
  /** The provider refused the ref name itself ("funny refname", "refusing to create"). */
  | "refName"
  /** A server-side hook declined the update. */
  | "hook"
  /** The provider refused it for a reason GitDB does not classify. */
  | "other"

/**
 * The Git hosting provider refused to update this database ref, so the ref
 * was not changed by this publication. It is not a conflict: no other writer
 * moved the ref, the provider does not allow this ref to be written (a hidden
 * or protected namespace, a hook or a ref-name policy). Retrying the same
 * publication fails the same way; GitDB never retries or redirects it to
 * another ref, such as a branch.
 */
export class NativeGitProviderRefusedError extends NativeGitPublicationRejectedError {
  readonly name: string = "NativeGitProviderRefusedError"
  readonly reason: NativeGitProviderRefusalReason
  readonly ref: string

  constructor(
    message: string,
    input: { readonly reason: NativeGitProviderRefusalReason; readonly ref: string },
  ) {
    super(message)
    this.reason = input.reason
    this.ref = input.ref
  }
}

/** Classifies a `[remote rejected] (<reason>)` report of a refused ref update. */
export function providerRefusalReason(summary: string): NativeGitProviderRefusalReason {
  if (/hidden ref/i.test(summary)) return "hiddenRef"
  if (/protected|GH006|GH013|ruleset/i.test(summary)) return "protectedRef"
  if (/funny refname|refusing to (?:create|update)|invalid ref|refname/i.test(summary)) {
    return "refName"
  }
  if (/hook declined|pre-receive|update hook/i.test(summary)) return "hook"
  return "other"
}

/**
 * The remote ref no longer points at the commit the candidate was built on, so
 * another publication landed first. Nothing was overwritten; reopen to continue.
 */
export class NativeGitRefConflictError extends NativeGitPublicationRejectedError {
  readonly name: string = "NativeGitRefConflictError"
}

/**
 * The push did not report a definite outcome (for example, the transport failed
 * after sending). The candidate commit may or may not be on the remote ref.
 * GitDB does not retry it; reopen to observe the published state.
 */
export class NativeGitPublicationUncertainError extends GitDbStorageError {
  readonly name: string = "NativeGitPublicationUncertainError"
}

/**
 * The local committed ref no longer points at the commit this handle built on:
 * another handle on the same cache committed first. Nothing was overwritten and
 * the candidate was not acknowledged; reopen the database to continue.
 */
export class NativeGitLocalRefConflictError extends GitDbStorageError {
  readonly name: string = "NativeGitLocalRefConflictError"
}

/**
 * This store adopted a newer upstream revision through `sync()`, so the
 * database opened on it holds state older than the local committed ref. It
 * refuses further reads and writes; nothing was committed. Open a new store
 * and database to continue from the adopted revision.
 */
export class NativeGitReopenRequiredError extends NativeGitLocalRefConflictError {
  readonly name: string = "NativeGitReopenRequiredError"
}

/**
 * The same cache is being used for both publication modes of one remote and
 * branch: a synchronous publication was refused because local-first commits
 * there are not published upstream, or because a local-first handle was
 * committing at the same moment. Nothing was published.
 */
export class NativeGitModeConflictError extends GitDbStorageError {
  readonly name: string = "NativeGitModeConflictError"
}

/** Why a local-first open found no usable local database. */
export type NativeGitLocalStateMissingReason =
  /** The cache has no local committed ref and the open did not ask to bootstrap or initialize. */
  | "noLocalState"
  /** Remote bootstrap was requested but the remote could not be fetched (for example, offline). */
  | "remoteUnavailable"
  /** Remote bootstrap was requested but the remote has no such branch to bootstrap from. */
  | "remoteBranchAbsent"
  /**
   * Local initialization was requested but the cache already records a
   * confirmed upstream revision for this remote and branch, so a new,
   * unrelated local database would diverge from it.
   */
  | "upstreamRecorded"

/**
 * A local-first open found no local committed state for this remote and
 * branch, and could not create it as requested. Nothing was written.
 */
export class NativeGitLocalStateMissingError extends GitDbStorageError {
  readonly name: string = "NativeGitLocalStateMissingError"
  readonly reason: NativeGitLocalStateMissingReason

  constructor(
    message: string,
    reason: NativeGitLocalStateMissingReason,
    options?: { readonly cause?: unknown },
  ) {
    super(message, options)
    this.reason = reason
  }
}

/**
 * Local committed state exists but cannot be read: the ref is broken or does
 * not name a commit in the cache, or the committed tree, manifest or journal is
 * missing objects or malformed. GitDB never resets or replaces such a ref; it
 * is left exactly as found for inspection or recovery.
 */
export class NativeGitLocalStateCorruptError extends GitDbStorageError {
  readonly name: string = "NativeGitLocalStateCorruptError"
}

/**
 * A remote revision fetched by `sync()` is not a usable GitDB revision: its
 * manifest is missing or malformed, or its visible snapshot or journal could
 * not hydrate a database as an ordinary reopen would. It was not adopted; the
 * local committed state and confirmed upstream are unchanged.
 */
export class NativeGitRemoteStateInvalidError extends GitDbStorageError {
  readonly name: string = "NativeGitRemoteStateInvalidError"
}

export type NativeGitTreeEntry = {
  readonly content: string
  readonly path: string
}

export type NativeGitRunner = (
  args: readonly string[],
  options?: { readonly env?: NodeJS.ProcessEnv; readonly input?: string },
) => Promise<{
  readonly exitCode: number
  readonly signal?: NodeJS.Signals | null
  readonly stderr: string
  readonly stdout: Buffer
}>

/**
 * Writes a commit whose tree is `base`'s tree with `entries` added or replaced
 * and `removals` (paths of the base tree no entry writes) deleted. Every other
 * path in the base tree is preserved. Uses a temporary index file, so the bare
 * cache never gets a working tree or a persistent index.
 */
export async function writeCandidateCommit(
  git: NativeGitRunner,
  input: {
    readonly base: string | null
    readonly entries: readonly NativeGitTreeEntry[]
    readonly env: NodeJS.ProcessEnv
    readonly message: string
    readonly removals?: readonly string[]
  },
): Promise<string> {
  for (const entry of input.entries) {
    assertTreePath(entry.path)
  }
  assertNoEntryCollisions(input.entries)
  const removals = input.removals ?? []
  const written = new Set(input.entries.map((entry) => entry.path))
  for (const path of removals) {
    assertTreePath(path)
    if (written.has(path)) {
      throw new GitDbStorageError(`native Git candidate both writes and removes ${path}`)
    }
  }
  const scratch = await mkdtemp(join(tmpdir(), "gitdb-native-publish-"))
  try {
    const env = { GIT_INDEX_FILE: join(scratch, "index") }
    const files = await Promise.all(
      input.entries.map(async (entry, index) => {
        const file = join(scratch, `blob-${index}`)
        await writeFile(file, entry.content, "utf8")
        return file
      }),
    )
    const blobs = lines(
      await checked(git, ["hash-object", "-w", "--no-filters", "--stdin-paths"], {
        input: files.join("\n"),
      }),
    )
    if (blobs.length !== input.entries.length) {
      throw new GitDbStorageError("native Git hash-object returned an unexpected blob count")
    }
    if (input.base !== null) {
      await assertNoPathShapeConflicts(git, input.base, input.entries)
    }
    await checked(git, input.base === null ? ["read-tree", "--empty"] : ["read-tree", input.base], {
      env,
    })
    // Mode 0 removes a path from the index; the object id is ignored but must be well formed.
    const none = "0".repeat(blobs[0]?.length ?? 40)
    const indexInfo = [
      ...removals.map((path) => `0 ${none}\t${path}\0`),
      ...input.entries.map((entry, index) => `100644 ${blobs[index]}\t${entry.path}\0`),
    ].join("")
    await checked(git, ["update-index", "-z", "--index-info"], { env, input: indexInfo })
    const tree = (await checked(git, ["write-tree"], { env })).trim()
    const parents = input.base === null ? [] : ["-p", input.base]
    return (
      await checked(git, ["commit-tree", tree, ...parents, "-F", "-"], {
        env: input.env,
        input: input.message,
      })
    ).trim()
  } finally {
    await rm(scratch, { force: true, recursive: true })
  }
}

/**
 * Pushes `commit` to the full database ref `ref` only if the remote ref still
 * equals `expected` (`null` = the ref must not exist). The remote applies the
 * update as a compare-and-swap against that old value. Never forces and never
 * retries. `label` names the ref in messages (the branch name for a branch).
 */
export async function pushWithLease(
  git: NativeGitRunner,
  input: {
    readonly ref: string
    readonly label: string
    readonly commit: string
    readonly expected: string | null
    readonly remote: string
    /** Exact-base transactions require a ref update, even when the remote already has the candidate. */
    readonly requireUpdate?: boolean
  },
): Promise<void> {
  const ref = input.ref
  const result = await git([
    "push",
    "--porcelain",
    "--no-follow-tags",
    `--force-with-lease=${ref}:${input.expected ?? ""}`,
    "--",
    input.remote,
    `${input.commit}:${ref}`,
  ])
  const status = refStatus(result.stdout.toString("utf8"), ref)
  const detail = redactCredentials((status?.summary ?? result.stderr).trim())
  if (input.requireUpdate === true && status?.flag === "=" && result.exitCode === 0) {
    throw new NativeGitRefConflictError(
      `native Git publication to ${input.label} did not update the ref: the remote already holds the candidate`,
    )
  }
  // Flag `!` is definite only for `[rejected]` (refused by the client before
  // the ref update was sent) and `[remote rejected]` (the remote's
  // report-status refused this ref explicitly with `ng <ref> <reason>`, such
  // as GitHub's `(failed)`). Any other `!` status, notably `[remote failure]
  // (remote failed to report status)`, means no per-ref report arrived after
  // the remote took the commands and the pack: it may have applied them.
  if (status?.flag === "!" && /^\[(?:remote )?rejected\]/.test(status.summary)) {
    if (
      /stale info|fetch first|non-fast-forward|already exists/i.test(status.summary) ||
      isReceivePackLeaseConflict(status.summary, result.stderr, ref, input.expected)
    ) {
      throw new NativeGitRefConflictError(
        `native Git publication to ${input.label} was rejected because the ref moved: ${detail}`,
      )
    }
    // A lease lost on the remote's own compare-and-swap is a conflict the
    // caller classifies (it names the ref, so it is never matched as a policy).
    if (
      status.summary.startsWith("[remote rejected]") &&
      !/incorrect old value|cannot lock ref|failed to lock|but expected/i.test(status.summary)
    ) {
      const reason = providerRefusalReason(status.summary)
      // Keep the Phase 1-3 error class for refusals GitDB does not classify.
      if (reason !== "other") {
        throw new NativeGitProviderRefusedError(
          `native Git publication to ${input.label} was refused by the remote (${reason}): ${detail}`,
          { reason, ref },
        )
      }
    }
    throw new NativeGitPublicationRejectedError(
      `native Git publication to ${input.label} was rejected: ${detail}`,
    )
  }
  if (status !== null && " *+=".includes(status.flag) && result.exitCode === 0) {
    return
  }
  throw new NativeGitPublicationUncertainError(
    `native Git publication to ${input.label} has an unknown outcome (exit ${result.exitCode}): ${detail}`,
  )
}

/**
 * Advances a local ref to `commit` only if it still equals `expected` (`null` =
 * the ref must not exist), using Git's locked compare-and-swap ref update.
 * Success means the ref file was replaced atomically. When the update reports
 * failure, the ref is re-read: if it already holds `commit` the update landed;
 * if it moved elsewhere the caller lost a race; otherwise the failure is a
 * local storage error and the ref still equals `expected`.
 */
export async function advanceLocalRef(
  git: NativeGitRunner,
  input: {
    readonly commit: string
    readonly expected: string | null
    readonly ref: string
    /**
     * A ref that must still be absent when `ref` is created (`expected` is
     * `null`), verified under the same ref transaction. Its value is never changed.
     */
    readonly absent?: string
    /**
     * The lifecycle fence of the database ref (#39, `lifecycleFenceRef`):
     * verified absent in the same ref transaction, so the commit is refused
     * at once (never waits) while a lifecycle publication of that ref name
     * on this cache holds it. Never written.
     */
    readonly fence?: string
  },
): Promise<void> {
  const zero = "0".repeat(input.commit.length)
  const expected = input.expected ?? zero
  const transactional =
    input.fence !== undefined || (input.absent !== undefined && input.expected === null)
  const commands = [
    `update ${input.ref} ${input.commit} ${expected}`,
    ...(input.absent !== undefined && input.expected === null
      ? [`verify ${input.absent} ${zero}`]
      : []),
    ...(input.fence === undefined ? [] : [`verify ${input.fence} ${zero}`]),
  ]
  let result: { readonly exitCode: number; readonly stderr: string }
  for (let attempt = 1; ; attempt += 1) {
    result = transactional
      ? await updateRefsAtomically(git, commands)
      : await git(["update-ref", input.ref, input.commit, expected])
    // Verifying the absent fence creates (and removes) a lock under the
    // shared fence directory; a concurrent lifecycle publication of another
    // ref can remove that empty directory meanwhile. Nothing changed: retry.
    if (
      result.exitCode === 0 ||
      input.fence === undefined ||
      !isAbsentRefDirectoryRace(result.stderr, input.fence) ||
      attempt >= ABSENT_REF_LOCK_ATTEMPTS
    ) {
      break
    }
    await new Promise((resolve) => setTimeout(resolve, 5 * attempt))
  }
  if (result.exitCode === 0) {
    return
  }
  const current = await git(["rev-parse", "--verify", "--quiet", `${input.ref}^{commit}`])
  const tip = current.exitCode === 0 ? current.stdout.toString("utf8").trim() : null
  if (tip === input.commit) {
    return
  }
  if (tip !== input.expected) {
    throw new NativeGitLocalRefConflictError(
      `native Git local commit was rejected because ${input.ref} moved from ${input.expected ?? "(absent)"} to ${tip ?? "(absent)"}; reopen the database`,
    )
  }
  if (input.fence !== undefined && result.stderr.includes(`${input.fence}.lock`)) {
    throw new NativeGitLocalRefConflictError(
      `native Git local commit was rejected because a deletion or move of this database ref on this cache is being published (it holds ${input.fence}); nothing was committed`,
    )
  }
  if (isRefLockContention(result.stderr)) {
    throw new NativeGitLocalRefConflictError(
      `native Git local commit was rejected because another writer on this cache holds the lock on ${input.ref} (for example a synchronous publication in progress); nothing was committed`,
    )
  }
  if (input.absent !== undefined && REF_VALUE_MISMATCH.test(result.stderr)) {
    throw new NativeGitLocalRefConflictError(
      `native Git local commit was rejected because ${input.absent} was recorded while ${input.ref} was being created (for example by a remote bootstrap on this cache); nothing was committed, reopen the database`,
    )
  }
  throw new GitDbStorageError(
    `native Git could not advance ${input.ref}: ${result.stderr.trim() || `exit ${result.exitCode}`}`,
  )
}

/**
 * Applies `git update-ref --stdin` commands as one ref transaction: every
 * verified ref is locked and checked before any ref is written, and nothing is
 * written if any check fails. Callers keep each transaction to a single ref
 * write, because the files backend installs several writes one after another
 * once they are prepared, so an interrupted multi-write commit is not atomic.
 */
export async function updateRefsAtomically(
  git: NativeGitRunner,
  commands: readonly string[],
): Promise<{ readonly exitCode: number; readonly stderr: string }> {
  return await git(["update-ref", "--stdin"], { input: `${commands.join("\n")}\n` })
}

/** Git refused a ref transaction because a ref does not hold the verified value. */
export function isRefValueMismatch(stderr: string): boolean {
  return REF_VALUE_MISMATCH.test(stderr)
}

/**
 * Reads a ref that must either be absent (`null`) or name a commit object
 * present in the repository. Unlike a plain `rev-parse`, a ref that exists but
 * is unparsable, points at a missing object or at a non-commit is reported as
 * `NativeGitLocalStateCorruptError` instead of being mistaken for an absent ref.
 */
export async function readCommitRef(git: NativeGitRunner, ref: string): Promise<string | null> {
  // One process for the two ordinary outcomes (#41): `for-each-ref` lists the
  // exact ref with the type of the object it names, read from the object
  // store. A clean listing without the ref means it is absent; the ref naming
  // a commit is its value. Anything else (a broken ref, which Git reports on
  // stderr, a missing object, which fails the listing, or a non-commit) is
  // decided by the two strict reads below, exactly as before.
  const listed = await git(["for-each-ref", "--format=%(objectname) %(objecttype) %(refname)", ref])
  if (listed.exitCode === 0 && listed.stderr === "") {
    const entry = listed.stdout
      .toString("utf8")
      .split("\n")
      .map((line) => line.split(" "))
      .find((fields) => fields.length === 3 && fields[2] === ref)
    if (entry === undefined) {
      return null
    }
    if (entry[1] === "commit" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(entry[0] as string)) {
      return entry[0] as string
    }
  }
  const raw = await git(["rev-parse", "--verify", "--quiet", ref])
  if (raw.exitCode !== 0) {
    // With --quiet an absent ref fails silently; anything Git reports (such as
    // "ignoring broken ref") means the ref exists but cannot be parsed. A
    // process that a signal ended, or any other exit code, answered nothing.
    if (raw.stderr.trim() === "") {
      if (raw.exitCode === 1 && (raw.signal ?? null) === null) {
        return null
      }
      throw new GitDbStorageError(
        `native Git ref ${ref} could not be read: git rev-parse ended with ${raw.signal ?? `exit code ${raw.exitCode}`}`,
      )
    }
    throw new NativeGitLocalStateCorruptError(
      `native Git ref ${ref} is broken: ${raw.stderr.trim()}`,
    )
  }
  const value = raw.stdout.toString("utf8").trim()
  const commit = await git(["rev-parse", "--verify", "--quiet", `${value}^{commit}`])
  if (commit.exitCode !== 0 || commit.stdout.toString("utf8").trim() !== value) {
    throw new NativeGitLocalStateCorruptError(
      `native Git ref ${ref} points at ${value}, which is not a commit present in the cache${commit.stderr.trim() === "" ? "" : `: ${commit.stderr.trim()}`}`,
    )
  }
  return value
}

/**
 * Reads several exact commit refs in one `for-each-ref` call (#65), falling
 * back to strict `readCommitRef` per ref if `for-each-ref` fails, reports
 * stderr, or sees a non-commit. Preserves exact absent/corrupt classification.
 */
export async function readCommitRefs(
  git: NativeGitRunner,
  refs: readonly string[],
): Promise<Map<string, string | null>> {
  const result = new Map<string, string | null>()
  if (refs.length === 0) return result
  const unique = [...new Set(refs)]
  const listed = await git([
    "for-each-ref",
    "--format=%(objectname) %(objecttype) %(refname)",
    "--",
    ...unique,
  ])
  if (listed.exitCode === 0 && listed.stderr === "") {
    const found = new Map<string, { readonly oid: string; readonly type: string }>()
    for (const line of listed.stdout.toString("utf8").split("\n")) {
      if (line.length === 0) continue
      const fields = line.split(" ")
      if (
        fields.length === 3 &&
        fields[0] !== undefined &&
        fields[1] !== undefined &&
        fields[2] !== undefined
      ) {
        found.set(fields[2], { oid: fields[0], type: fields[1] })
      }
    }
    let allClean = true
    for (const ref of unique) {
      const entry = found.get(ref)
      if (entry === undefined) {
        result.set(ref, null)
      } else if (entry.type === "commit" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(entry.oid)) {
        result.set(ref, entry.oid)
      } else {
        allClean = false
        break
      }
    }
    if (allClean) return result
    result.clear()
  }
  for (const ref of unique) {
    result.set(ref, await readCommitRef(git, ref))
  }
  return result
}

/** Git reported that another process holds the `.lock` file of a ref it had to update. */
export function isRefLockContention(stderr: string): boolean {
  return /Unable to create '[^']*\.lock': File exists/.test(stderr)
}

/** Git refused a ref transaction because the ref does not hold the verified value. */
const REF_VALUE_MISMATCH = /but expected|reference already exists|unable to resolve reference/

export type RefLock = {
  /** Aborts the held ref transaction, leaving the ref unchanged and unlocked. */
  release(): Promise<void>
}

/**
 * How many times `lockRefAt` prepares the lock of an absent ref when every
 * failure is the recognized transient parent-directory race
 * (`isAbsentRefDirectoryRace`). Each retry is spent from the same single wait.
 */
export const ABSENT_REF_LOCK_ATTEMPTS = 8

/**
 * Git's files backend creates the parent directories of a loose ref before it
 * creates `<ref>.lock`, and an aborting transaction on another ref of the same
 * directory removes those directories again once they are empty. Two lockers
 * of the same ABSENT ref on one cache can therefore interleave so that one
 * fails with `Unable to create '<cache>/<ref>.lock': No such file or
 * directory` or `unable to create directory for <cache>/<ref>`: the lock was
 * not held by anyone and nothing changed. Match only these two messages for
 * the named ref, whether Git prepares the transaction explicitly or implicitly.
 */
export function isAbsentRefDirectoryRace(stderr: string, ref: string): boolean {
  const lines = stderr
    .trim()
    .split("\n")
    .filter((line) => line !== "")
  if (lines.length !== 1) {
    return false
  }
  const prefix = `fatal: cannot lock ref '${ref}': `
  const line = (lines[0] ?? "").replace(/^fatal: prepare: /, "fatal: ")
  if (!line.startsWith(prefix)) {
    return false
  }
  const reason = line.slice(prefix.length)
  return (
    (reason.startsWith("Unable to create '") &&
      reason.endsWith(`/${ref}.lock': No such file or directory`)) ||
    (reason.startsWith("unable to create directory for ") && reason.endsWith(`/${ref}`))
  )
}

/**
 * Locks `ref` without changing it, after verifying it still equals `expected`
 * (`null` = absent), by holding a prepared `git update-ref --stdin`
 * transaction open. Other ref updates of `ref` wait for or fail on the lock
 * until `release`. If this process dies, Git sees stdin close and aborts the
 * transaction, removing the lock.
 *
 * Waits at most `timeoutMs` in total for another holder of the lock (Git's
 * `core.filesRefLockTimeout`). When an absent ref's prepare fails only because
 * of the transient parent-directory race (`isAbsentRefDirectoryRace`), the
 * lock is prepared again, verifying the same `expected` value, at most
 * `ABSENT_REF_LOCK_ATTEMPTS` times and only within what remains of that one
 * wait. Throws `NativeGitLocalRefConflictError` when another writer holds the
 * lock or the ref moved, and `GitDbStorageError` when Git could not run the
 * transaction at all (including a race that persists past those bounds).
 */
export async function lockRefAt(
  git: { readonly args: readonly string[]; readonly gitBinary: string },
  input: { readonly expected: string | null; readonly ref: string; readonly timeoutMs: number },
): Promise<RefLock> {
  const deadline = Date.now() + input.timeoutMs
  for (let attempt = 1; ; attempt += 1) {
    const remaining = Math.max(0, deadline - Date.now())
    const result = await prepareRefLock(git, input, remaining)
    if ("lock" in result) {
      return result.lock
    }
    const { stderr } = result
    if (isRefLockContention(stderr) || REF_VALUE_MISMATCH.test(stderr)) {
      throw new NativeGitLocalRefConflictError(
        `native Git could not lock ${input.ref} at ${input.expected ?? "(absent)"}: ${stderr.trim()}`,
      )
    }
    const transient = input.expected === null && isAbsentRefDirectoryRace(stderr, input.ref)
    if (transient && attempt < ABSENT_REF_LOCK_ATTEMPTS && Date.now() < deadline) {
      // A short randomized pause lets the racing transaction finish creating
      // or removing the directories; it is spent from the same wait.
      const pause = Math.min(5 * 2 ** (attempt - 1) * (0.5 + Math.random()), 200)
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(pause, Math.max(0, deadline - Date.now()))),
      )
      continue
    }
    throw new GitDbStorageError(
      transient
        ? `native Git could not lock ${input.ref}: the transient absent-ref directory race persisted after ${attempt} attempt(s) within ${input.timeoutMs} ms: ${stderr.trim()}`
        : `native Git could not lock ${input.ref}: ${stderr.trim()}`,
    )
  }
}

/** One prepared `git update-ref --stdin` transaction holding the lock, or Git's refusal. */
async function prepareRefLock(
  git: { readonly args: readonly string[]; readonly gitBinary: string },
  input: { readonly expected: string | null; readonly ref: string },
  timeoutMs: number,
): Promise<{ readonly lock: RefLock } | { readonly stderr: string }> {
  const child = spawn(
    git.gitBinary,
    ["-c", `core.filesRefLockTimeout=${timeoutMs}`, ...git.args, "update-ref", "--stdin"],
    {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      stdio: ["pipe", "pipe", "pipe"],
    },
  )
  const stdin = child.stdin
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8")
  })
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8")
  })
  // A closed pipe is reported through the exit status and stderr below.
  stdin.on("error", () => undefined)
  const exited = new Promise<number | null>((resolve) => {
    child.on("error", (error) => {
      stderr += error.message
      resolve(null)
    })
    child.on("close", (code) => resolve(code))
  })
  const prepared = new Promise<boolean>((resolve) => {
    child.stdout.on("data", () => {
      if (/^prepare: ok$/m.test(stdout)) {
        resolve(true)
      }
    })
    void exited.then(() => resolve(false))
  })
  const verify =
    input.expected === null ? `verify ${input.ref}` : `verify ${input.ref} ${input.expected}`
  stdin.write(`start\n${verify}\nprepare\n`)
  if (!(await prepared)) {
    stdin.end()
    await exited
    return { stderr }
  }
  return {
    lock: {
      release: async () => {
        stdin.end("abort\n")
        await exited
      },
    },
  }
}

type RefStatus = { readonly flag: string; readonly summary: string }

function refStatus(porcelain: string, ref: string): RefStatus | null {
  for (const line of porcelain.split("\n")) {
    const [flag, refs, summary] = line.split("\t")
    // `<source>:<destination>`; the source is a commit ID, so the destination
    // is everything after the first colon and must equal the full ref exactly.
    if (flag?.length === 1 && refs !== undefined && refs.slice(refs.indexOf(":") + 1) === ref) {
      return { flag, summary: summary ?? "" }
    }
  }
  return null
}

/**
 * Older Git servers (such as Git 2.47.x) report a server-side compare-and-swap
 * lease loss in `git push --porcelain` only as the generic
 * `[remote rejected] (failed to update ref)`, while `receive-pack` emits the
 * exact per-ref lock diagnostic on stderr. Match only that generic per-ref
 * terminal rejection paired with a `remote: error: cannot lock ref` diagnostic
 * naming the exact same ref and matching expected lease.
 */
function isReceivePackLeaseConflict(
  summary: string,
  stderr: string,
  ref: string,
  expected: string | null,
): boolean {
  if (summary.trim() !== "[remote rejected] (failed to update ref)") {
    return false
  }
  const prefix = `remote: error: cannot lock ref '${ref}': `
  for (const rawLine of stderr.split(/[\r\n]+/)) {
    const line = rawLine.trimEnd()
    if (!line.startsWith(prefix)) {
      continue
    }
    const reason = line.slice(prefix.length)
    if (expected === null) {
      if (reason === "reference already exists") {
        return true
      }
      continue
    }
    const match =
      /^is at ([0-9a-f]{40}|[0-9a-f]{64}) but expected ([0-9a-f]{40}|[0-9a-f]{64})$/.exec(reason)
    if (
      match !== null &&
      match[1] !== undefined &&
      match[2] !== undefined &&
      match[1].length === match[2].length &&
      match[2] === expected &&
      match[1] !== expected
    ) {
      return true
    }
  }
  return false
}

/** Rejects a batch in which one entry path is a directory ancestor of another. */
function assertNoEntryCollisions(entries: readonly NativeGitTreeEntry[]): void {
  const paths = new Set(entries.map((entry) => entry.path))
  for (const path of paths) {
    for (const ancestor of ancestorsOf(path)) {
      if (paths.has(ancestor)) {
        throw pathShapeConflict(path, `${JSON.stringify(ancestor)} is also published as a file`)
      }
    }
  }
}

/**
 * `git update-index --index-info` silently removes whatever stands in the way
 * of a new path: a file where a directory is needed, or a whole populated
 * directory where a file is written. GitDB never deletes unrelated content, so
 * any such file/directory collision with the base tree is rejected instead.
 */
async function assertNoPathShapeConflicts(
  git: NativeGitRunner,
  base: string,
  entries: readonly NativeGitTreeEntry[],
): Promise<void> {
  const queried = new Set<string>()
  for (const entry of entries) {
    queried.add(entry.path)
    for (const ancestor of ancestorsOf(entry.path)) {
      queried.add(ancestor)
    }
  }
  // Without -r, ls-tree lists a queried non-directory as itself and a queried
  // directory as a tree entry unless a deeper queried path leads through it.
  // Entries never nest (assertNoEntryCollisions), so a directory standing at an
  // entry path is listed as a tree, and any non-directory ancestor is listed.
  const listing = await checked(git, ["ls-tree", "-z", "--full-tree", base, "--", ...queried], {
    env: { GIT_LITERAL_PATHSPECS: "1" },
  })
  const types = new Map<string, string>()
  for (const record of listing.split("\0")) {
    const match = /^\d+ (\w+) [0-9a-f]+\t(.+)$/s.exec(record)
    if (match?.[1] !== undefined && match[2] !== undefined) {
      types.set(match[2], match[1])
    }
  }
  for (const entry of entries) {
    if (types.get(entry.path) === "tree") {
      throw pathShapeConflict(entry.path, "the base tree holds a directory at that path")
    }
    for (const ancestor of ancestorsOf(entry.path)) {
      const type = types.get(ancestor)
      if (type !== undefined && type !== "tree") {
        throw pathShapeConflict(
          entry.path,
          `the base tree holds a non-directory ${type} at ${JSON.stringify(ancestor)}`,
        )
      }
    }
  }
}

function ancestorsOf(path: string): string[] {
  const components = path.split("/")
  return components.slice(0, -1).map((_, index) => components.slice(0, index + 1).join("/"))
}

function pathShapeConflict(path: string, reason: string): GitDbStorageError {
  return new GitDbStorageError(
    `native Git cannot publish ${JSON.stringify(path)} without replacing unrelated content: ${reason}`,
  )
}

function assertTreePath(path: string): void {
  const components = path.split("/")
  if (
    path.includes("\0") ||
    components.some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new GitDbStorageError(
      `native Git cannot publish invalid tree path ${JSON.stringify(path)}`,
    )
  }
}

async function checked(
  git: NativeGitRunner,
  args: readonly string[],
  options: { readonly env?: NodeJS.ProcessEnv; readonly input?: string } = {},
): Promise<string> {
  const result = await git(args, options)
  if (result.exitCode !== 0) {
    throw new GitDbStorageError(
      `git ${args[0] ?? ""} failed with exit code ${result.exitCode}: ${result.stderr.trim()}`,
    )
  }
  return result.stdout.toString("utf8")
}

function lines(text: string): string[] {
  return text.split("\n").filter((line) => line !== "")
}
