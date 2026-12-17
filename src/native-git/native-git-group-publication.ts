import { chmod, lstat, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import {
  ConfigError,
  type GitDbGroupParticipantAttempt,
  GitDbGroupPublicationRejectedError,
  GitDbGroupPublicationUncertainError,
  type GitDbGroupTransportRequirement,
  GitDbGroupTransportUnsupportedError,
  type GitDbObservedRevision,
  GitDbStorageError,
} from "../errors.js"
import {
  type GitDbGroupAdmission,
  type GitDbGroupPublication,
  type GitDbGroupPublisher,
  registerGroupPublisher,
} from "../gitdb/cross-database.js"
import { GitDbMultiRefConflictError } from "../multi-ref/conflict.js"
import type { GitDbPinnedRevision, GitDbStore } from "../storage/store.js"
import { runGitAllowFailure } from "./git-cli.js"
import { redactCredentials } from "./native-git-config.js"
import {
  directGitHubEndpoint,
  gitHubCollisions,
  gitHubGroupNestingProblem,
  gitHubRefProblem,
  githubNetworkConfig,
  namesGitHub,
  reachesGitHubEndpoint,
  readGitHubRefs,
} from "./native-git-github-atomic.js"
import {
  type NativeGitGroupEndpoint,
  NativeGitGroupJournal,
  type NativeGitPendingGroupPublication,
} from "./native-git-group-journal.js"
import { acquireLifecycleFence, assertLifecycleRefReady } from "./native-git-lifecycle-readiness.js"
import { NativeGitPlaintextStore, nativeGitGroupAccess } from "./native-git-plaintext-store.js"
import type { RefLock } from "./native-git-publication.js"
import { observeMultiRefConflict, observeRefsAfterRejection } from "./native-git-ref-observation.js"
import {
  isDirectLocalEndpoint,
  localTransportPath,
  reachesRepositoryAt,
  resolveRemoteRepository,
} from "./native-git-remote-identity.js"

/**
 * Atomic publication of a cross-database transaction (#31): every staged
 * participant candidate in ONE `git push --atomic`, with an explicit
 * expected-old lease per ref (create-only for an absent base) and an
 * explicit `<candidate>:<ref>` refspec per ref, never one ref after another.
 *
 * Only a transport whose all-or-nothing behavior GitDB can establish for
 * every update is used (`certifyGroupTransport`): Git's local transport to
 * the stock `git receive-pack` of the same Git installation, on a bare
 * repository with reftable ref storage and without the receive-pack
 * settings that apply part of an atomic push. Everything else, notably
 * GitHub (#27 probes 11 and 12: an atomic push with one refused ref applied
 * the other; a failed atomic race reported an update that did not land), is
 * refused before the transaction's callback runs, and again under the
 * publication guards right before the push. See docs/multi-ref/PUBLICATION.md.
 *
 * The one exception is GitHub under an explicit opt-in: every store of the
 * group sets the same `githubAtomicRefPrefix` (a caller-owned
 * `refs/gitdb-<slug>/` namespace every participant ref is under) on the exact
 * direct HTTPS endpoint. Such a group is always fenced, follows no redirect,
 * is acknowledged only after an exact server read-back of every participant,
 * and treats every server-side failure as an unknown outcome. See
 * docs/multi-ref/GITHUB-GROUPS.md.
 */

/** One group publication attempt, as the durable group recorder (#32) sees it. */
export type NativeGitGroupAttempt = {
  readonly transactionId: string
  /** The verified, credential-free key of the repository the push is sent to. */
  readonly repository: string
  /** The physical repository the certified push reaches (real path, device, inode). */
  readonly endpoint: NativeGitGroupEndpoint
  /** The participants' shared bare cache (where the candidates are held). */
  readonly cacheDir: string
  /** The Git binary the participants run. */
  readonly gitBinary: string
  /** The credential-free key of the participants' configured remote spelling (their bookkeeping key). */
  readonly remoteKey: string
  /** Every participant, in group order. */
  readonly participants: readonly GitDbGroupParticipantAttempt[]
}

/** What this process knows about a group attempt once its push returned. */
export type NativeGitGroupAttemptOutcome =
  /** Every update was reported applied (exit 0, every ref updated): committed. */
  | "acknowledged"
  /** Definitely refused as a whole because a lease was stale: not committed. */
  | "conflict"
  /** Definitely refused as a whole for another reason (for example a hook): not committed. */
  | "rejected"
  /** No definite outcome: every candidate or none may be on the remote. */
  | "unknown"

/**
 * The recording seam (#31, made durable by #32). `record` runs under every
 * participant's publication guard, after the readiness and transport checks
 * and before the push; if it throws, nothing is pushed. `settle` runs under
 * the same guards once the push returned; its failure never changes the
 * outcome reported to the caller.
 *
 * The default is `durableGroupRecorder()`: the group journal of the cache
 * (`native-git-group-journal.ts`). Tests wrap it to gate a publication at an
 * exact point.
 */
export interface NativeGitGroupAttemptRecorder {
  record(attempt: NativeGitGroupAttempt): Promise<void>
  settle(attempt: NativeGitGroupAttempt, outcome: NativeGitGroupAttemptOutcome): Promise<void>
}

/**
 * The durable group recorder (#32): records the whole attempt (and arms every
 * participant's block) before the push, and settles a definite outcome under
 * the guards. An unknown outcome stays recorded and armed for
 * `resolveGroupPublication`.
 */
export function durableGroupRecorder(): NativeGitGroupAttemptRecorder {
  const recorded = new Map<string, NativeGitPendingGroupPublication>()
  return {
    record: async (attempt) => {
      const journal = new NativeGitGroupJournal(attempt)
      recorded.set(attempt.transactionId, await journal.record(attempt))
    },
    settle: async (attempt, outcome) => {
      const group = recorded.get(attempt.transactionId)
      recorded.delete(attempt.transactionId)
      if (group === undefined || outcome === "unknown") return
      await new NativeGitGroupJournal(attempt).settle(group, {
        evidence: outcome === "acknowledged" ? "acknowledgement" : outcome,
        observed:
          outcome === "acknowledged"
            ? Object.fromEntries(
                attempt.participants.map((entry) => [entry.ref, entry.candidateRevision]),
              )
            : null,
      })
    },
  }
}

/** A certified group transport: where the push goes and what it was verified to be. */
export type NativeGitCertifiedTransport = NativeGitLocalTransport | NativeGitGitHubTransport

/** Git's local transport to a certified stock receive-pack (#31). */
export type NativeGitLocalTransport = {
  readonly kind: "local"
  /** The verified, credential-free repository key (`resolveRemoteRepository`). */
  readonly repository: string
  /** The exact endpoint Git resolves the remote to; the group push is sent to it, not to the remote name. */
  readonly endpoint: string
  /** The real path of the bare repository the endpoint reaches. */
  readonly path: string
  /** Device and inode of that directory, so a repository replaced at the same path is told apart. */
  readonly device: string
  readonly inode: string
}

/**
 * GitHub under an opted-in custom-ref namespace (see
 * `native-git-github-atomic.ts`): every push is fenced, never follows a
 * redirect, and is acknowledged only after an exact server read-back.
 */
export type NativeGitGitHubTransport = {
  readonly kind: "github"
  /** The verified, credential-free key of the configured remote spelling. */
  readonly repository: string
  /** The canonical credential-free endpoint `https://github.com/<owner>/<repo>.git`; every push, read-back and observation goes to it. */
  readonly endpoint: string
  /** The `githubAtomicRefPrefix` every participant shares and is under. */
  readonly refPrefix: string
}

/** What the durable record keeps of a certified transport. */
export function recordedEndpoint(transport: NativeGitCertifiedTransport): NativeGitGroupEndpoint {
  return transport.kind === "github"
    ? Object.freeze({ kind: "github", refPrefix: transport.refPrefix, url: transport.endpoint })
    : Object.freeze({ device: transport.device, inode: transport.inode, path: transport.path })
}

/** Whether two certifications send a group to the same repository the same way. */
export function sameTransport(
  a: NativeGitCertifiedTransport,
  b: NativeGitCertifiedTransport,
): boolean {
  if (a.kind === "github" || b.kind === "github") {
    return (
      a.kind === "github" &&
      b.kind === "github" &&
      a.endpoint === b.endpoint &&
      a.refPrefix === b.refPrefix &&
      a.repository === b.repository
    )
  }
  return a.endpoint === b.endpoint && samePhysical(a, b)
}

/**
 * Establishes that one group push from `cacheDir` through `remote` is
 * all-or-nothing for every update, or throws
 * `GitDbGroupTransportUnsupportedError` naming the first requirement that
 * fails. Local only: no network operation, nothing written anywhere.
 *
 * Requirements (each one observed to matter, see PUBLICATION.md):
 * 1. The remote resolves (named remote, `insteadOf`/`pushInsteadOf`) to
 *    exactly one fetch and push endpoint, and that endpoint is not
 *    rewritten again: the push is sent to it, so neither a remote name nor a
 *    rewrite can route the group elsewhere.
 * 2. The endpoint is a local path or `file://` URL (Git's local transport,
 *    which runs the same Git installation's stock `git receive-pack`). Every
 *    hosted provider is refused, GitHub explicitly.
 * 3. It is a bare repository whose ref storage is reftable: one ref
 *    transaction is one table appended atomically, while the files backend
 *    renames ref locks one after another (an interrupted or concurrent
 *    reader sees a part).
 * 4. Neither `receive.hideRefs` nor `transfer.hideRefs` is set (stock
 *    receive-pack refuses a hidden ref and applies the other updates of the
 *    same atomic push, reproduced locally and on GitHub), no
 *    `receive.procReceiveRefs` (a proc-receive hook updates refs outside the
 *    atomic transaction), and atomic pushes are advertised.
 * 5. Neither the cache nor the repository is shallow, and no participant
 *    ref is a symbolic ref there (receive-pack refuses shallow and aliased
 *    updates one by one before its atomic transaction), including a
 *    dangling one whose referent is absent: `for-each-ref` omits it, and a
 *    push "creating" it writes the undeclared referent instead.
 * 6. No nondefault `GIT_NAMESPACE`: the local transport passes it to
 *    receive-pack, which would then write `refs/namespaces/<ns>/...`
 *    instead of the verified participant names.
 *
 * The repository is inspected in exactly the environment Git's local
 * transport gives receive-pack (`RECEIVE_PACK_SCRUBBED`): Git clears
 * `GIT_CONFIG`, `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`, `GIT_DIR`,
 * `GIT_COMMON_DIR` and the other repository-local variables for it, so an
 * ambient `GIT_CONFIG=/dev/null` (honored only by `git config`) or `git -c`
 * setting can neither hide nor fake the repository's `receive.*`
 * configuration from certification.
 *
 * Server hooks (`pre-receive`, `update`, `reference-transaction`) are
 * allowed: a refusal by any of them fails the whole atomic push. A hook that
 * itself writes refs is outside GitDB's guarantee.
 */
export async function certifyGroupTransport(input: {
  readonly cacheDir: string
  readonly remote: string
  readonly gitBinary: string
  readonly refs: readonly string[]
  /**
   * The `githubAtomicRefPrefix` of every store whose ref the group changes
   * (`null`: not opted in). Consulted only for a GitHub endpoint; omitted or
   * all `null` keeps GitHub refused (`provider`).
   */
  readonly githubAtomicRefPrefixes?: readonly (string | null)[]
}): Promise<NativeGitCertifiedTransport> {
  const refuse = (requirement: GitDbGroupTransportRequirement, reason: string) =>
    new GitDbGroupTransportUnsupportedError(
      `atomic cross-database publication is not available through this remote: ${redactCredentials(reason)}; nothing was claimed, executed, staged or pushed, and participants are never published one after another`,
      requirement,
    )
  const namespace = process.env["GIT_NAMESPACE"]
  if (namespace !== undefined && namespace !== "") {
    throw refuse(
      "namespace",
      "GIT_NAMESPACE is set: Git's local transport passes it to receive-pack, which would write the participant refs under refs/namespaces/ instead of the verified names",
    )
  }
  const resolved = await resolveRemoteRepository(input)
  if (resolved.status !== "verified") {
    throw refuse(
      "unverifiedRepository",
      `the repository of the remote cannot be verified (${resolved.reason})`,
    )
  }
  const endpoint = resolved.endpoint
  const local = localTransportPath(endpoint)
  if (local === null) {
    if (namesGitHub(endpoint)) {
      return await certifyGitHub(input, resolved.key, refuse)
    }
    throw refuse(
      "provider",
      "only Git's local transport (a path or file:// URL) to a certified stock receive-pack is supported; hosted providers and network transports are not verified to apply every update of an atomic push or none",
    )
  }
  // Git passes local paths to receive-pack without WHATWG URL or Node path
  // normalization. In particular, a parent component after a symlink can
  // resolve to a different repository than the normalized path.
  if (!isDirectLocalEndpoint(endpoint, local)) {
    throw refuse(
      "endpoint",
      "use a direct local path or canonical file:// URL without parent components",
    )
  }
  // The push is sent to the resolved endpoint itself: it must not be
  // rewritten again, or the group could be routed to another repository.
  const again = await resolveRemoteRepository({ ...input, remote: endpoint })
  if (again.status !== "verified" || again.endpoint !== endpoint || again.key !== resolved.key) {
    throw refuse("endpoint", "the remote's resolved endpoint is itself rewritten by insteadOf")
  }
  let path: string
  let identity: { readonly dev: bigint; readonly ino: bigint }
  try {
    if (!(await stat(local)).isDirectory()) throw new Error("not a directory")
    path = await realpath(local)
    identity = await stat(path, { bigint: true })
  } catch {
    throw refuse("repository", "the local endpoint is not a readable directory")
  }
  // receive-pack tries <path>/.git before <path>, while --git-dir inspects
  // exactly <path>. Refuse the ambiguous layout, including a .git file.
  if (await exists(join(path, ".git"))) {
    throw refuse(
      "endpoint",
      "the bare endpoint contains a nested .git that receive-pack can select",
    )
  }
  // What receive-pack itself sees: its environment, not this process's.
  const git = (args: readonly string[]) =>
    runGitAllowFailure(["--git-dir", path, ...args], {
      env: RECEIVE_PACK_SCRUBBED,
      gitBinary: input.gitBinary,
    })
  const parsed = await git(["rev-parse", "--is-bare-repository", "--show-ref-format"])
  const [bare, format] = parsed.stdout.toString("utf8").split("\n")
  if (parsed.exitCode !== 0 || bare !== "true") {
    throw refuse(
      "repository",
      `the local endpoint is not a bare Git repository GitDB can inspect${parsed.stderr.trim() === "" ? "" : ` (${parsed.stderr.trim()})`}`,
    )
  }
  if (format !== "reftable") {
    throw refuse(
      "refStorage",
      `the repository stores refs in the ${format ?? "unknown"} backend, which commits a multi-ref transaction one ref after another; only reftable ref storage is certified`,
    )
  }
  if ((await exists(join(path, "shallow"))) || (await exists(join(input.cacheDir, "shallow")))) {
    throw refuse("shallow", "the repository or the cache is shallow")
  }
  // Exactly the configuration receive-pack reads for this repository (its
  // own, global and system files, in receive-pack's environment).
  const config = await git([
    "config",
    "--null",
    "--get-regexp",
    "^(receive|transfer)\\.(hiderefs|procreceiverefs|advertiseatomic)$",
  ])
  if (config.exitCode !== 0 && config.exitCode !== 1) {
    throw refuse(
      "repository",
      `the repository's configuration cannot be read (${config.stderr.trim()})`,
    )
  }
  for (const entry of config.exitCode === 1 ? [] : config.stdout.toString("utf8").split("\0")) {
    if (entry === "") continue
    const newline = entry.indexOf("\n")
    const key = (newline < 0 ? entry : entry.slice(0, newline)).toLowerCase()
    const value = newline < 0 ? null : entry.slice(newline + 1)
    if (key.endsWith(".hiderefs")) {
      throw refuse(
        "hiddenRefs",
        `${key} is set: stock receive-pack refuses a hidden ref and applies the other updates of the same atomic push`,
      )
    }
    if (key === "receive.procreceiverefs") {
      throw refuse(
        "procReceive",
        "receive.procReceiveRefs is set: a proc-receive hook updates refs outside the atomic transaction",
      )
    }
    if (key === "receive.advertiseatomic" && !configTrue(value)) {
      throw refuse("atomicDisabled", "the repository does not advertise atomic pushes")
    }
  }
  const listed = await git(["for-each-ref", "--format=%(refname)%00%(symref)", "--", ...input.refs])
  if (listed.exitCode !== 0) {
    throw refuse("repository", `the repository's refs cannot be listed (${listed.stderr.trim()})`)
  }
  const unlisted = new Set(input.refs)
  for (const line of listed.stdout.toString("utf8").split("\n")) {
    const [name, symref] = line.split("\0")
    if (name === undefined || !unlisted.has(name)) continue
    if (symref !== undefined && symref !== "") {
      throw refuse("symbolicRef", `participant ref ${name} is a symbolic ref in the repository`)
    }
    unlisted.delete(name)
  }
  // `for-each-ref` omits a dangling symbolic ref (and a broken one), so
  // every participant it did not list (normally only the absent refs of
  // create-only leases) is read raw, without dereferencing: exit 0 is a
  // symbolic ref, 1 is no symbolic ref, anything else a failed lookup.
  for (const ref of unlisted) {
    const raw = await git(["symbolic-ref", "--quiet", "--no-recurse", ref])
    if (raw.exitCode === 0) {
      throw refuse(
        "symbolicRef",
        `participant ref ${ref} is a symbolic ref in the repository whose referent is not listed (a push would update the referent instead)`,
      )
    }
    if (raw.exitCode !== 1) {
      throw refuse(
        "repository",
        `participant ref ${ref} cannot be read in the repository (${raw.stderr.trim() || `exit code ${raw.exitCode}`})`,
      )
    }
  }
  return {
    device: identity.dev.toString(),
    endpoint,
    inode: identity.ino.toString(),
    kind: "local",
    path,
    repository: resolved.key,
  }
}

/**
 * The GitHub branch of `certifyGroupTransport`: refused (`provider`, the
 * default) unless every store opted in with the same
 * `githubAtomicRefPrefix`; then the remote must be the exact direct
 * canonical HTTPS endpoint (`githubEndpoint`) and every ref must be under
 * the prefix, at most 255 bytes, and not nested with or a case variant of
 * another (`githubRefScope`). Local only: no network operation.
 */
async function certifyGitHub(
  input: {
    readonly cacheDir: string
    readonly remote: string
    readonly gitBinary: string
    readonly refs: readonly string[]
    readonly githubAtomicRefPrefixes?: readonly (string | null)[]
  },
  repository: string,
  refuse: (
    requirement: GitDbGroupTransportRequirement,
    reason: string,
  ) => GitDbGroupTransportUnsupportedError,
): Promise<NativeGitGitHubTransport> {
  const prefixes = input.githubAtomicRefPrefixes ?? []
  const opted = prefixes.filter((prefix): prefix is string => prefix !== null)
  if (opted.length === 0) {
    throw refuse(
      "provider",
      "GitHub's atomic push is not all-or-nothing for every update (#27 probes 11 and 12: an atomic push applied a valid ref update while refusing another ref, and a failed atomic race reported an update that did not land), so GitDB never sends a group to GitHub unless every store opts in with the same githubAtomicRefPrefix (a caller-owned refs/gitdb-<slug>/ namespace)",
    )
  }
  const prefix = opted[0] as string
  if (opted.length !== prefixes.length || opted.some((other) => other !== prefix)) {
    throw refuse(
      "githubRefPrefix",
      `a GitHub group needs every participant store (move destinations included) to set exactly the same githubAtomicRefPrefix; found ${[
        ...new Set(prefixes.map((entry) => entry ?? "(none)")),
      ].join(", ")}`,
    )
  }
  const direct = await directGitHubEndpoint(input)
  if ("problem" in direct) throw refuse("githubEndpoint", direct.problem)
  for (const ref of input.refs) {
    const problem = gitHubRefProblem(prefix, ref)
    if (problem !== null) throw refuse("githubRefScope", problem)
  }
  const nesting = gitHubGroupNestingProblem(input.refs)
  if (nesting !== null) throw refuse("githubRefScope", nesting)
  return { endpoint: direct.canonical, kind: "github", refPrefix: prefix, repository }
}

/**
 * Refuses a GitHub group (`refCollision`) when a ref it creates is a
 * directory of, or lies under, a ref the server advertises outside the group
 * (GitHub refuses such a push as a whole, but its failure is never taken as
 * proof of no update, so it is never sent). One `ls-remote`, run only for a
 * group that creates refs; a collision created after it is refused by the
 * server and stays an unknown outcome for `resolveGroupPublication`.
 */
export async function assertNoGitHubCollisions(
  target: { readonly cacheDir: string; readonly gitBinary: string },
  transport: NativeGitGitHubTransport,
  participants: readonly GitDbGroupParticipantAttempt[],
  transactionId: string,
): Promise<void> {
  const creates = participants.filter((entry) => entry.expectedRevision === null)
  if (creates.length === 0) return
  const advertised = await readGitHubRefs(target, transport.endpoint)
  if (advertised === undefined) {
    throw new GitDbStorageError(
      `cross-database transaction ${transactionId} could not list GitHub's refs to check the refs it creates for directory/file collisions; nothing was recorded or pushed`,
    )
  }
  const inGroup = new Set(participants.map((entry) => entry.ref))
  const outside = [...advertised.keys()].filter((ref) => !inGroup.has(ref))
  for (const entry of creates) {
    const found = gitHubCollisions(entry.ref, outside)
    if (found.length > 0) {
      throw new GitDbGroupTransportUnsupportedError(
        `cross-database transaction ${transactionId} cannot create ${entry.ref}: it collides with ${found.join(", ")} on GitHub (one ref would be a directory of the other); nothing was recorded or pushed`,
        "refCollision",
      )
    }
  }
}

/**
 * Whether `remote` still resolves, locally and exactly as Git would fetch
 * from and push to it now, to the endpoint `transport` was certified with,
 * and that endpoint still reaches the same physical repository (real path,
 * device and inode). Local only: no network operation. Group recovery (#32)
 * runs it around each observation and retry, so evidence is attributed only
 * to the recorded repository.
 */
export async function stillReaches(
  input: { readonly cacheDir: string; readonly remote: string; readonly gitBinary: string },
  transport: Pick<NativeGitLocalTransport, "endpoint" | "path" | "device" | "inode">,
): Promise<boolean> {
  return await reachesRepositoryAt(input, transport, transport.endpoint)
}

/**
 * The canonical `file://` URL of a certified repository's real path: the
 * physical location itself, with no symlink component a concurrent change
 * could re-point. Group recovery (#32) fetches and retries through it.
 */
export function physicalEndpoint(transport: Pick<NativeGitLocalTransport, "path">): string {
  return pathToFileURL(transport.path).href
}

/**
 * Exactly the participant refs of the repository at `path` (a certified real
 * path), read directly from it in receive-pack's scrubbed environment: no
 * transport, remote name or URL rewriting is involved. `null` for an absent
 * ref; `undefined` when the repository cannot be read. Local only.
 */
export async function readRefsAt(
  input: { readonly gitBinary: string },
  path: string,
  refs: readonly string[],
): Promise<ReadonlyMap<string, string | null> | undefined> {
  const listed = await runGitAllowFailure(
    ["--git-dir", path, "for-each-ref", "--format=%(refname) %(objectname)", "--", ...refs],
    { env: { ...RECEIVE_PACK_SCRUBBED, GIT_NAMESPACE: undefined }, gitBinary: input.gitBinary },
  ).catch(() => undefined)
  if (listed === undefined || listed.exitCode !== 0) return undefined
  const found = new Map<string, string | null>(refs.map((ref) => [ref, null]))
  for (const line of listed.stdout.toString("utf8").split("\n")) {
    const [name, oid] = line.split(" ")
    if (name !== undefined && oid !== undefined && found.has(name)) found.set(name, oid)
  }
  return found
}

/**
 * Whether `commit` is `descendant` or one of its ancestors in the
 * repository at `path`, from its original objects (no replace refs or
 * grafts), read directly in receive-pack's scrubbed environment. Local only.
 */
export async function containsAt(
  input: { readonly gitBinary: string },
  path: string,
  commit: string,
  descendant: string,
): Promise<boolean> {
  if (commit === descendant) return true
  const result = await runGitAllowFailure(
    ["--no-replace-objects", "--git-dir", path, "merge-base", "--is-ancestor", commit, descendant],
    {
      env: {
        ...RECEIVE_PACK_SCRUBBED,
        GIT_GRAFT_FILE: join(path, "gitdb-no-grafts"),
        GIT_NAMESPACE: undefined,
      },
      gitBinary: input.gitBinary,
    },
  ).catch(() => undefined)
  return result?.exitCode === 0
}

/**
 * The environment Git's local transport gives `git receive-pack`: Git
 * unsets its `local_repo_env` variables for the child (verified with stock
 * Git 2.54: `GIT_CONFIG`, `GIT_CONFIG_PARAMETERS` and `GIT_CONFIG_COUNT`
 * reach `git config` here but not receive-pack). An `undefined` value
 * removes the variable from the spawned environment.
 */
const RECEIVE_PACK_SCRUBBED: NodeJS.ProcessEnv = Object.freeze({
  GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
  GIT_COMMON_DIR: undefined,
  GIT_CONFIG: undefined,
  GIT_CONFIG_COUNT: undefined,
  GIT_CONFIG_PARAMETERS: undefined,
  GIT_DIR: undefined,
  GIT_GRAFT_FILE: undefined,
  GIT_IMPLICIT_WORK_TREE: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_NO_REPLACE_OBJECTS: undefined,
  GIT_OBJECT_DIRECTORY: undefined,
  GIT_PREFIX: undefined,
  GIT_REPLACE_REF_BASE: undefined,
  GIT_SHALLOW_FILE: undefined,
  GIT_WORK_TREE: undefined,
})

function configTrue(value: string | null): boolean {
  if (value === null) return true
  const normalized = value.trim().toLowerCase()
  if (["true", "yes", "on"].includes(normalized)) return true
  if (/^-?\d+$/.test(normalized)) return Number(normalized) !== 0
  return false
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
}

/**
 * One ref update of a group publication: an ordinary participant's candidate,
 * a lifecycle deletion (#39), or one side of a move (the source deletion and
 * the destination creation are two updates of the same push).
 */
type Participant = {
  /** The store whose publication guard, fence and readiness cover this ref. */
  readonly store: NativeGitPlaintextStore
  readonly attempt: GitDbGroupParticipantAttempt
  /**
   * How the candidate commit is checked: `child` (its only parent is
   * `parent`, a root commit for `null`, with the transaction trailer),
   * `same` (it is exactly `parent`, an existing commit: a move without
   * writes), `none` (a deletion).
   */
  readonly check:
    | { readonly kind: "child"; readonly parent: string | null }
    | { readonly kind: "same"; readonly parent: string }
    | { readonly kind: "none" }
}

/** The native Git atomic group publisher (#31). */
export class NativeGitGroupPublisher implements GitDbGroupPublisher {
  readonly #recorder: NativeGitGroupAttemptRecorder
  /** The repository each admitted group resolved to, by cache and refs, until its publication. */
  readonly #admitted = new Map<string, NativeGitCertifiedTransport>()

  constructor(options: { readonly recorder?: NativeGitGroupAttemptRecorder } = {}) {
    this.#recorder = options.recorder ?? durableGroupRecorder()
  }

  /** Refuses an uncertified transport before the transaction claims or runs anything. */
  async admit(group: GitDbGroupAdmission): Promise<void> {
    const stores = group.participants.map((participant) => nativeStore(participant.store))
    const target = sharedTarget(stores, group.cache)
    const refs = stores.map((store) => nativeGitGroupAccess().target(store).ref)
    const transport = await certifyGroupTransport({
      ...target,
      githubAtomicRefPrefixes: stores.map(
        (store) => nativeGitGroupAccess().target(store).githubAtomicRefPrefix,
      ),
      refs,
    })
    // Pinned until the publication: the push must reach this same repository.
    this.#admitted.set(admissionKey(target.cacheDir, refs), transport)
  }

  async publish(group: GitDbGroupPublication): Promise<readonly (GitDbPinnedRevision | null)[]> {
    const access = nativeGitGroupAccess()
    if (group.candidates.length === 0) {
      throw new GitDbStorageError("a group publication needs at least one candidate")
    }
    const stores = group.candidates.map((candidate) => nativeStore(candidate.store))
    const target = sharedTarget(stores, group.cache)
    const updates: Participant[] = []
    const offers: (() => void)[] = []
    const acknowledgements: (() => GitDbPinnedRevision | null)[] = []
    const refuseCandidate = (ref: string) =>
      new GitDbStorageError(
        `group publication ${group.transactionId} offers ${ref} a candidate that is not its staged participant of this transaction; nothing was published`,
      )
    for (const [index, candidate] of group.candidates.entries()) {
      const store = stores[index] as NativeGitPlaintextStore
      const own = access.target(store)
      if (own.ref !== candidate.ref || own.prefix !== candidate.prefix) {
        throw refuseCandidate(candidate.ref)
      }
      if (candidate.lifecycle === null) {
        if (candidate.staged === null || candidate.candidate === null) {
          throw refuseCandidate(candidate.ref)
        }
        const entry = access.candidate(store, candidate.staged)
        if (
          entry.transactionId !== group.transactionId ||
          entry.commit !== candidate.candidate ||
          entry.base !== candidate.base ||
          candidate.staged.revision !== candidate.candidate ||
          candidate.staged.base !== candidate.base
        ) {
          throw refuseCandidate(candidate.ref)
        }
        updates.push({
          attempt: Object.freeze({
            candidateRevision: entry.commit,
            expectedRevision: entry.base,
            prefix: own.prefix,
            ref: own.ref,
          }),
          check: { kind: "child", parent: entry.base },
          store,
        })
        offers.push(() => entry.offer())
        acknowledgements.push(() => entry.acknowledge())
        continue
      }
      // A lifecycle participant (#39): only what its store staged itself.
      const life = access.lifecycle(store, candidate.lifecycle)
      const destination = life.destination
      const stagedEntry =
        candidate.staged === null ? null : access.candidate(store, candidate.staged)
      if (
        life.transactionId !== group.transactionId ||
        life.base !== candidate.base ||
        life.operation !== candidate.lifecycle.operation ||
        (life.operation === "delete" && (destination !== null || candidate.staged !== null)) ||
        (life.operation === "move" &&
          (destination === null ||
            destination.staged !== stagedEntry ||
            destination.ref !== candidate.lifecycle.destination ||
            destination.revision !== candidate.lifecycle.destinationRevision ||
            (stagedEntry !== null &&
              (stagedEntry.transactionId !== group.transactionId ||
                stagedEntry.base !== life.base ||
                stagedEntry.commit !== candidate.candidate))))
      ) {
        throw refuseCandidate(candidate.ref)
      }
      if (destination === null) {
        updates.push({
          attempt: Object.freeze({
            candidateRevision: null,
            expectedRevision: life.base,
            operation: "delete",
            prefix: own.prefix,
            ref: own.ref,
          }),
          check: { kind: "none" },
          store,
        })
      } else {
        const destinationTarget = access.target(destination.store)
        if (
          destinationTarget.cacheDir !== target.cacheDir ||
          destinationTarget.remote !== target.remote ||
          destinationTarget.prefix !== own.prefix ||
          destinationTarget.ref !== destination.ref
        ) {
          throw refuseCandidate(destination.ref)
        }
        const move = Object.freeze({ from: own.ref, to: destination.ref })
        updates.push({
          attempt: Object.freeze({
            candidateRevision: null,
            expectedRevision: life.base,
            move,
            operation: "moveFrom",
            prefix: own.prefix,
            ref: own.ref,
          }),
          check: { kind: "none" },
          store,
        })
        updates.push({
          attempt: Object.freeze({
            candidateRevision: destination.revision,
            expectedRevision: null,
            move,
            operation: "moveTo",
            prefix: own.prefix,
            ref: destination.ref,
          }),
          check:
            destination.staged === null
              ? { kind: "same", parent: life.base }
              : { kind: "child", parent: life.base },
          store: destination.store,
        })
      }
      offers.push(() => life.offer())
      acknowledgements.push(() => {
        life.acknowledge()
        return null
      })
    }
    // Every ref the push changes, in one total order (by ref), the order every
    // process takes the guards in.
    const participants = [...updates].sort((a, b) =>
      a.attempt.ref < b.attempt.ref ? -1 : a.attempt.ref > b.attempt.ref ? 1 : 0,
    )
    const refs = participants.map((participant) => participant.attempt.ref)
    if (new Set(refs).size !== refs.length) {
      throw new GitDbStorageError(
        `group publication ${group.transactionId} lists a ref twice; nothing was published`,
      )
    }
    const key = admissionKey(
      target.cacheDir,
      group.candidates.map((candidate) => candidate.ref),
    )
    const admitted = this.#admitted.get(key)
    this.#admitted.delete(key)
    await assertCandidateCommits(target, group.transactionId, participants)
    const attempts = Object.freeze(participants.map((participant) => participant.attempt))
    let attempt: NativeGitGroupAttempt | undefined
    let outcome: GroupPushOutcome
    const locks: RefLock[] = []
    try {
      // Every participant's same-cache publication guard, in group order (by
      // ref, the same total order in every process), held for the whole
      // push: local-first commits and other publications of these
      // authorities on this cache wait or are refused meanwhile. A move's
      // destination is guarded, fenced and checked like any participant.
      for (const participant of participants) {
        locks.push(await access.guard(participant.store, participant.attempt.expectedRevision))
      }
      // Readiness again under the guards: no unresolved attempt (a pending
      // remote-authoritative record) and no unpublished or unresolved
      // local-first work appeared since the claim.
      for (const participant of participants) {
        await access.assertReady(participant.store)
      }
      // A lifecycle ref (a deleted or moved source, a move's destination,
      // #39) must be ready for EVERY authority of the cache, not only the
      // participant's own spelling and prefix: no unpublished or unresolved
      // local-first work and no unresolved single-ref attempt of that ref
      // name through any remote spelling or prefix. Its lifecycle fence is
      // taken first and held through the push and settlement, so no
      // local-first commit of the ref can land after this check (such a
      // commit is refused at once, it never waits).
      const lifecycleParticipants = participants.filter(
        (participant) => participant.attempt.operation !== undefined,
      )
      for (const participant of lifecycleParticipants) {
        locks.push(
          await acquireLifecycleFence(
            target,
            participant.attempt.ref,
            access.target(participant.store).lockTimeouts.lifecycleFenceMs,
          ),
        )
      }
      for (const participant of lifecycleParticipants) {
        await assertLifecycleRefReady(
          target,
          participant.attempt.ref,
          `cross-database transaction ${group.transactionId} cannot delete, move or create ${participant.attempt.ref} while it does; nothing was recorded or pushed`,
        )
      }
      const transport = await certifyGroupTransport({
        ...target,
        githubAtomicRefPrefixes: participants.map(
          (participant) => access.target(participant.store).githubAtomicRefPrefix,
        ),
        refs,
      })
      if (admitted !== undefined && !sameTransport(transport, admitted)) {
        throw new GitDbGroupTransportUnsupportedError(
          `${refs.join(", ")} resolve to another repository than when cross-database transaction ${group.transactionId} was admitted (the remote was re-pointed or rewritten meanwhile); nothing was pushed`,
          "endpoint",
        )
      }
      if (transport.kind === "github" || attempts.some((entry) => entry.operation !== undefined)) {
        // Before anything is recorded: a lifecycle push (#39) and every
        // GitHub group push are only ever sent behind the push fence.
        await assertPushFenceRuns(target)
      }
      if (transport.kind === "github") {
        await assertNoGitHubCollisions(target, transport, attempts, group.transactionId)
      }
      attempt = Object.freeze({
        cacheDir: target.cacheDir,
        endpoint: recordedEndpoint(transport),
        gitBinary: target.gitBinary,
        participants: attempts,
        remoteKey: target.remoteKey,
        repository: transport.repository,
        transactionId: group.transactionId,
      })
      await this.#recorder.record(attempt)
      for (const offer of offers) offer()
      outcome = await pushGroup(target, transport, attempts)
      await this.#recorder.settle(attempt, outcome.kind).catch(() => undefined)
    } finally {
      // Reverse order; releasing aborts a ref transaction that changes nothing.
      for (const lock of locks.reverse()) await lock.release().catch(() => undefined)
    }
    const settled = attempt as NativeGitGroupAttempt
    const summary = `cross-database transaction ${group.transactionId} over ${refs.join(", ")}`
    switch (outcome.kind) {
      case "acknowledged":
        return acknowledgements.map((acknowledge) => acknowledge())
      case "conflict":
        throw await groupConflict(
          target,
          settled,
          `${summary} was refused as a whole because a lease was stale; no participant ref was changed, nothing was installed or retried`,
          outcome.detail,
        )
      case "rejected":
        throw new GitDbGroupPublicationRejectedError(
          `${summary} was refused as a whole by the remote (${Object.entries(outcome.reasons)
            .map(([ref, reason]) => `${ref}: ${reason}`)
            .join("; ")}); no participant ref was changed, nothing was installed or retried`,
          group.transactionId,
          attempts,
          outcome.reasons,
        )
      case "unknown":
        throw new GitDbGroupPublicationUncertainError(
          `${summary} has an unknown outcome (${outcome.detail}); nothing was installed, confirmed or retried. Resolve the group with resolveGroupPublication() before refreshing the participants`,
          group.transactionId,
          settled.repository,
          attempts,
        )
    }
  }
}

/** Whether two certifications reach the same physical repository (path, device and inode). */
export function samePhysical(
  a: { readonly path: string; readonly device: string; readonly inode: string },
  b: { readonly path: string; readonly device: string; readonly inode: string },
): boolean {
  return a.path === b.path && a.device === b.device && a.inode === b.inode
}

function admissionKey(cacheDir: string, refs: readonly string[]): string {
  return [cacheDir, ...refs].join("\0")
}

function nativeStore(store: GitDbStore): NativeGitPlaintextStore {
  if (!(store instanceof NativeGitPlaintextStore)) {
    throw new GitDbGroupTransportUnsupportedError(
      "atomic cross-database publication needs native Git participants; nothing was claimed, executed, staged or pushed",
      "provider",
    )
  }
  return store
}

/** The one cache, remote and Git binary every participant uses. */
function sharedTarget(
  stores: readonly NativeGitPlaintextStore[],
  cache: string,
): {
  readonly cacheDir: string
  readonly remote: string
  readonly remoteKey: string
  readonly gitBinary: string
} {
  const access = nativeGitGroupAccess()
  const first = access.target(stores[0] as NativeGitPlaintextStore)
  for (const store of stores) {
    const own = access.target(store)
    if (
      own.cacheDir !== cache ||
      own.remote !== first.remote ||
      own.gitBinary !== first.gitBinary
    ) {
      throw new GitDbGroupTransportUnsupportedError(
        "atomic cross-database publication needs every participant on one cache, with the same remote and Git binary; nothing was claimed, executed, staged or pushed",
        "endpoint",
      )
    }
  }
  return {
    cacheDir: first.cacheDir,
    gitBinary: first.gitBinary,
    remote: first.remote,
    remoteKey: first.remoteKey,
  }
}

/**
 * Every candidate must be a commit whose only parent is exactly its lease's
 * expected revision (a root commit for a create-only lease) and whose
 * message carries exactly one `GitDB-Transaction` trailer, equal to this
 * group's id. A move's destination (#39) is checked against the source's
 * lease instead: its candidate is that revision itself (a move without
 * writes) or such a child of it. Deletions have no candidate. One `git
 * cat-file --batch`; no network operation.
 */
async function assertCandidateCommits(
  target: { readonly cacheDir: string; readonly gitBinary: string },
  transactionId: string,
  participants: readonly Participant[],
): Promise<void> {
  const checked = participants.filter(
    (participant) =>
      participant.check.kind !== "none" && participant.attempt.candidateRevision !== null,
  )
  for (const participant of participants) {
    if (participant.check.kind === "none" && participant.attempt.candidateRevision !== null) {
      throw new GitDbStorageError(
        `group publication ${transactionId} refused ${participant.attempt.ref}: a deletion has no candidate; nothing was published`,
      )
    }
  }
  if (checked.length === 0) return
  const shas = checked.map((participant) => participant.attempt.candidateRevision as string)
  const result = await runGitAllowFailure(
    ["--no-replace-objects", "--git-dir", target.cacheDir, "cat-file", "--batch"],
    {
      gitBinary: target.gitBinary,
      input: `${shas.join("\n")}\n`,
    },
  )
  const refuse = (ref: string, reason: string) =>
    new GitDbStorageError(
      `group publication ${transactionId} refused candidate of ${ref}: ${reason}; nothing was published`,
    )
  if (result.exitCode !== 0) {
    throw new GitDbStorageError(
      `group publication ${transactionId} could not read its candidates: ${result.stderr.trim()}`,
    )
  }
  const out = result.stdout
  let offset = 0
  for (const participant of checked) {
    const { ref } = participant.attempt
    const candidateRevision = participant.attempt.candidateRevision as string
    const end = out.indexOf(0x0a, offset)
    const header = out.subarray(offset, end).toString("utf8").split(" ")
    if (header[0] !== candidateRevision || header[1] !== "commit" || header[2] === undefined) {
      throw refuse(ref, `${candidateRevision} is not a commit in the cache`)
    }
    const size = Number(header[2])
    const body = out.subarray(end + 1, end + 1 + size).toString("utf8")
    offset = end + 1 + size + 1
    const check = participant.check
    if (check.kind === "same") {
      if (candidateRevision !== check.parent) {
        throw refuse(ref, `it is not exactly the moved revision ${check.parent}`)
      }
      continue
    }
    const expectedRevision = check.kind === "child" ? check.parent : null
    const blank = body.indexOf("\n\n")
    const headers = (blank < 0 ? body : body.slice(0, blank)).split("\n")
    const message = blank < 0 ? "" : body.slice(blank + 2)
    const parents = headers
      .filter((line) => line.startsWith("parent "))
      .map((line) => line.slice("parent ".length))
    const expectedParents = expectedRevision === null ? [] : [expectedRevision]
    if (
      parents.length !== expectedParents.length ||
      parents.some((parent, index) => parent !== expectedParents[index])
    ) {
      throw refuse(
        ref,
        `its parents (${parents.join(", ") || "none"}) are not exactly its lease ${expectedRevision ?? "(absent: a root commit)"}`,
      )
    }
    const trailers = message
      .split("\n")
      .filter((line) => line.startsWith("GitDB-Transaction:"))
      .map((line) => line.slice("GitDB-Transaction:".length).trim())
    if (trailers.length !== 1 || trailers[0] !== transactionId) {
      throw refuse(ref, `it does not carry exactly one GitDB-Transaction trailer ${transactionId}`)
    }
  }
}

export type GroupPushOutcome =
  | { readonly kind: "acknowledged" }
  | { readonly kind: "conflict"; readonly detail: string }
  | { readonly kind: "rejected"; readonly reasons: Readonly<Record<string, string>> }
  | {
      readonly kind: "unknown"
      readonly detail: string
      /** Set only when GitDB itself sent nothing (the push fence could not run). */
      readonly notSent?: true
    }

/**
 * Refuses a lifecycle group (#39) before anything is recorded or pushed when
 * this Git installation does not run GitDB's push fence. Local only.
 */
export async function assertPushFenceRuns(target: {
  readonly cacheDir: string
  readonly gitBinary: string
}): Promise<void> {
  const probed = await withPushFence(target, [], async () => ({ kind: "acknowledged" }) as const)
  if (probed.kind !== "acknowledged") {
    throw new GitDbGroupTransportUnsupportedError(
      "atomic lifecycle publication needs GitDB's push fence (a pre-push hook run on the push's own ref advertisement), which this Git installation did not run; nothing was claimed, recorded or pushed",
      "provider",
    )
  }
}

/** The one atomic push of the group, classified (also the exact group retry of #32). */
export async function pushGroup(
  target: { readonly cacheDir: string; readonly gitBinary: string },
  transport: NativeGitCertifiedTransport,
  participants: readonly GitDbGroupParticipantAttempt[],
): Promise<GroupPushOutcome> {
  // Every lease is explicit (create-only `<ref>:` for an absent base), every
  // refspec names its exact candidate and full ref (`:<ref>` for a leased
  // deletion, #39), nothing is forced, no tag or signature is involved, and
  // receive-pack is the stock one of this Git installation, whatever any
  // remote configuration says.
  const args = [
    "--git-dir",
    target.cacheDir,
    "push",
    "--atomic",
    "--porcelain",
    "--no-follow-tags",
    "--no-signed",
    "--receive-pack=git-receive-pack",
    ...participants.map(
      (participant) =>
        `--force-with-lease=${participant.ref}:${participant.expectedRevision ?? ""}`,
    ),
    "--",
    transport.endpoint,
    ...participants.map(
      (participant) => `${participant.candidateRevision ?? ""}:${participant.ref}`,
    ),
  ]
  // A GIT_NAMESPACE that appeared after the certification under the guards
  // is not passed on: receive-pack writes exactly the verified names.
  const env: NodeJS.ProcessEnv = { GIT_NAMESPACE: undefined }
  const failed = (error: unknown) =>
    ({
      exitCode: -1,
      stderr: error instanceof Error ? error.message : String(error),
      stdout: Buffer.alloc(0),
    }) as const
  if (transport.kind === "github") {
    // GitHub: every group push is fenced (Git skips a participant already at
    // its new value, or already absent, without checking its lease, and
    // GitHub reproduced it), never follows a redirect, and is acknowledged
    // only after an exact read-back of every participant from the server.
    return await withPushFence(target, participants, async (fence) => {
      const result = await runGitAllowFailure(
        [
          ...githubNetworkConfig(transport.endpoint),
          "-c",
          `core.hooksPath=${fence.hooks}`,
          ...args,
        ],
        { env: { ...env, ...fence.env }, gitBinary: target.gitBinary },
      ).catch(failed)
      const reported = classifyGitHubGroupPush(result, participants, await fence.result())
      if (reported.kind !== "verify") return reported
      return verifyGitHubReadBack(
        await readGitHubRefs(
          target,
          transport.endpoint,
          participants.map((participant) => participant.ref),
        ),
        participants,
      )
    })
  }
  if (!participants.some((participant) => participant.operation !== undefined)) {
    // An ordinary group (#31): unchanged, no client hook.
    const result = await runGitAllowFailure(
      [...args.slice(0, 5), "--no-verify", ...args.slice(5)],
      { env, gitBinary: target.gitBinary },
    ).catch(failed)
    return classifyGroupPush(result, participants)
  }
  // A lifecycle group (#39). Git decides per ref, BEFORE it checks the ref's
  // lease, that a ref already at its new value is up to date (and drops it
  // from the push) and refuses a stale lease on the client; with --atomic the
  // remaining updates are still sent when every other ref is merely "up to
  // date". So a destination that already exists at the moved revision, or a
  // participant already at its candidate, would be skipped without its lease
  // while the source deletion lands. The push fence (a pre-push hook run on
  // exactly the advertisement the commands are built from) refuses the
  // whole push unless EVERY participant is sent, with exactly its expected
  // old value and its new value; receive-pack then verifies every sent old
  // value in its one atomic reftable transaction.
  return await withPushFence(target, participants, async (fence) => {
    const result = await runGitAllowFailure(["-c", `core.hooksPath=${fence.hooks}`, ...args], {
      env: { ...env, ...fence.env },
      gitBinary: target.gitBinary,
    }).catch(failed)
    return classifyGroupPush(result, participants, await fence.result())
  })
}

/**
 * The pre-push hook of a lifecycle group push (#39). It reads the refs Git
 * is about to send (`<local ref> <new> <remote ref> <old>` per line, on the
 * remote's advertisement) and succeeds only when they are exactly the
 * expected `<ref> <new> <old>` set: every participant, each with its exact
 * lease as the old value. A ref Git skipped (up to date) or refused (stale
 * lease) is missing from the list, so the hook refuses and nothing is sent.
 */
const PUSH_FENCE_HOOK = `#!/bin/sh
# GitDB lifecycle push fence (#39): every participant must be sent with its exact lease.
if [ -n "$GITDB_PUSH_FENCE_PROBE" ]; then printf 'probe\n' > "$GITDB_PUSH_FENCE_RESULT"; exit 0; fi
actual=$(while read -r local_ref local_oid remote_ref remote_oid; do printf '%s %s %s\n' "$remote_ref" "$local_oid" "$remote_oid"; done | LC_ALL=C sort)
expected=$(printf '%s\n' "$GITDB_PUSH_FENCE" | LC_ALL=C sort)
if [ "$actual" = "$expected" ]; then printf 'ok\n' > "$GITDB_PUSH_FENCE_RESULT"; exit 0; fi
printf 'refused\n' > "$GITDB_PUSH_FENCE_RESULT"
echo "gitdb push fence: not every participant would be sent with its exact lease (a ref already at its new value, already absent, or stale); nothing was sent" >&2
exit 1
`

/** What the push fence reported: `null` when the hook never ran. */
export type PushFenceResult = "ok" | "refused" | null

async function withPushFence(
  target: { readonly cacheDir: string; readonly gitBinary: string },
  participants: readonly GitDbGroupParticipantAttempt[],
  run: (fence: {
    readonly hooks: string
    readonly env: NodeJS.ProcessEnv
    result(): Promise<PushFenceResult>
  }) => Promise<GroupPushOutcome>,
): Promise<GroupPushOutcome> {
  const hooks = await mkdtemp(join(tmpdir(), "gitdb-push-fence-"))
  try {
    const hook = join(hooks, "pre-push")
    const resultFile = join(hooks, "result")
    await writeFile(hook, PUSH_FENCE_HOOK)
    await chmod(hook, 0o755)
    const zero = "0".repeat(
      (
        participants.find((entry) => entry.expectedRevision !== null)?.expectedRevision ??
        participants.find((entry) => entry.candidateRevision !== null)?.candidateRevision ??
        "0".repeat(40)
      ).length,
    )
    const env = {
      GITDB_PUSH_FENCE: participants
        .map(
          (entry) =>
            `${entry.ref} ${entry.candidateRevision ?? zero} ${entry.expectedRevision ?? zero}`,
        )
        .join("\n"),
      GITDB_PUSH_FENCE_PROBE: undefined,
      GITDB_PUSH_FENCE_RESULT: resultFile,
    }
    const read = async (): Promise<string | null> => {
      try {
        return (await readFile(resultFile, "utf8")).trim()
      } catch {
        return null
      }
    }
    // The fence must be able to run before anything is pushed: a hook Git
    // cannot execute is skipped with only a hint, and the push would go out
    // unfenced. Refused (nothing pushed) unless it demonstrably runs.
    const probe = await runGitAllowFailure(
      ["-c", `core.hooksPath=${hooks}`, "--git-dir", target.cacheDir, "hook", "run", "pre-push"],
      { env: { ...env, GITDB_PUSH_FENCE_PROBE: "1" }, gitBinary: target.gitBinary },
    ).catch(() => undefined)
    if (probe?.exitCode !== 0 || (await read()) !== "probe") {
      return {
        detail: `GitDB's push fence (a pre-push hook) did not run in this Git installation, so nothing was pushed`,
        kind: "unknown",
        notSent: true,
      }
    }
    await rm(resultFile, { force: true })
    return await run({
      env,
      hooks,
      result: async () => {
        const value = await read()
        return value === "ok" || value === "refused" ? value : null
      },
    })
  } finally {
    await rm(hooks, { force: true, recursive: true }).catch(() => undefined)
  }
}

const CLIENT_STALE = /^\[rejected\] \((?:stale info|fetch first|non-fast-forward|already exists)\)/
const CLIENT_ATOMIC = /^\[rejected\] \(atomic push failed\)$/

/**
 * Classifies the porcelain report of one certified atomic group push.
 *
 * - Acknowledged: exit 0 and every participant reported updated to its
 *   candidate (`*` for a create-only lease, ` ` for a fast-forward).
 * - Definite refusal: a nonzero exit and EVERY participant reported refused.
 *   Client-side refusals (`[rejected]`) mean the client never sent the
 *   updates. Server-side refusals (`[remote rejected]`) are definite only
 *   because the transport is certified: stock receive-pack on reftable
 *   applies one ref transaction or none. A refusal is a conflict when a
 *   lease was stale (client `stale info`, or receive-pack's `cannot lock ref
 *   '<participant>': is at ... but expected ...`), otherwise a rejection.
 * - Unknown: anything else, including a lost or incomplete report, a
 *   `[remote failure]`, or a mixed report (some refs updated with a nonzero
 *   exit): never read as a non-commit.
 */
export function classifyGroupPush(
  result: { readonly exitCode: number; readonly stderr: string; readonly stdout: Buffer },
  participants: readonly GitDbGroupParticipantAttempt[],
  /** The push fence of a lifecycle group (#39): `undefined` for an ordinary group. */
  fence?: PushFenceResult,
): GroupPushOutcome {
  if (fence !== undefined) {
    // The fence refused before anything was sent (Git runs pre-push before
    // it sends any command): a definite refusal of the whole group, whose
    // participants the #29 observation then classifies.
    if (fence === "refused" && result.exitCode !== 0) {
      return {
        detail: `the push fence refused it before anything was sent: not every participant would have been sent with its exact lease (exit ${result.exitCode})`,
        kind: "conflict",
      }
    }
    if (fence === null && result.exitCode === 0) {
      return { detail: "the push succeeded without its push fence running", kind: "unknown" }
    }
  }
  const statuses = new Map<string, { flag: string; summary: string }>()
  for (const line of result.stdout.toString("utf8").split("\n")) {
    const [flag, refs, summary] = line.split("\t")
    if (flag?.length !== 1 || refs === undefined) continue
    const destination = refs.slice(refs.indexOf(":") + 1)
    if (statuses.has(destination)) {
      return { detail: `the report lists ${destination} twice`, kind: "unknown" }
    }
    statuses.set(destination, { flag, summary: summary ?? "" })
  }
  const stderr = redactCredentials(result.stderr.trim())
  const reported = participants.map((participant) => statuses.get(participant.ref))
  const detail = `exit ${result.exitCode}${stderr === "" ? "" : `: ${stderr}`}`
  if (reported.some((status) => status === undefined)) {
    return { detail: `the push reported no status for some refs (${detail})`, kind: "unknown" }
  }
  const all = reported as { flag: string; summary: string }[]
  if (result.exitCode === 0) {
    const updated = all.every((status, index) => status.flag === updatedFlag(participants[index]))
    return updated
      ? { kind: "acknowledged" }
      : { detail: `the push succeeded without updating every ref (${detail})`, kind: "unknown" }
  }
  const client = all.every(
    (status) =>
      status.flag === "!" &&
      (CLIENT_STALE.test(status.summary) || CLIENT_ATOMIC.test(status.summary)),
  )
  const server = all.every(
    (status) => status.flag === "!" && status.summary.startsWith("[remote rejected] ("),
  )
  if (!client && !server) {
    return { detail: `the push report is mixed or incomplete (${detail})`, kind: "unknown" }
  }
  if (client) {
    return all.some((status) => CLIENT_STALE.test(status.summary))
      ? { detail, kind: "conflict" }
      : {
          detail: `the client refused the push without naming a stale lease (${detail})`,
          kind: "unknown",
        }
  }
  const leaseLost = participants.some((participant) => {
    const quoted = participant.ref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    return (
      new RegExp(
        `cannot lock ref '${quoted}': (?:is at [0-9a-f]+ but expected|reference already exists|unable to resolve reference)`,
      ).test(result.stderr) ||
      /\(incorrect old value provided\)/.test(statuses.get(participant.ref)?.summary ?? "")
    )
  })
  if (leaseLost) return { detail, kind: "conflict" }
  return {
    kind: "rejected",
    reasons: Object.fromEntries(
      participants.map((participant, index) => [
        participant.ref,
        redactCredentials((all[index] as { summary: string }).summary),
      ]),
    ),
  }
}

/**
 * Classifies the porcelain report of one fenced GitHub group push. GitHub's
 * per-ref report is not reliable: in every refused atomic push the live probe
 * ran, the refs other than the refused one were reported updated, created or
 * deleted although none landed, so a server-side outcome is never read from
 * it in either direction.
 *
 * - The fence refused (nothing was sent), or the push fence never ran and
 *   every participant was refused by the client with a stale lease: a
 *   definite conflict, decided before anything was sent.
 * - Sent (the fence passed) and exit 0 with exactly one expected flag per
 *   participant (`*` create, ` ` fast-forward, `-` delete) and no other ref:
 *   `verify`, an acknowledgement only once the exact read-back agrees.
 * - Anything else, in particular any nonzero exit after the fence passed
 *   (a lease lost on the server, a policy refusal, an internal error), a
 *   missing, duplicated, extra or unexpected flag: unknown.
 */
export function classifyGitHubGroupPush(
  result: { readonly exitCode: number; readonly stderr: string; readonly stdout: Buffer },
  participants: readonly GitDbGroupParticipantAttempt[],
  fence: PushFenceResult,
): GroupPushOutcome | { readonly kind: "verify" } {
  const stderr = redactCredentials(result.stderr.trim())
  const detail = `exit ${result.exitCode}${stderr === "" ? "" : `: ${stderr}`}`
  if (fence === "refused" && result.exitCode !== 0) {
    return {
      detail: `the push fence refused it before anything was sent: not every participant would have been sent with its exact lease (exit ${result.exitCode})`,
      kind: "conflict",
    }
  }
  const statuses = new Map<string, { flag: string; summary: string }>()
  for (const line of result.stdout.toString("utf8").split("\n")) {
    const [flag, refs, summary] = line.split("\t")
    if (flag?.length !== 1 || refs === undefined) continue
    const destination = refs.slice(refs.indexOf(":") + 1)
    if (statuses.has(destination)) {
      return { detail: `the report lists ${destination} twice (${detail})`, kind: "unknown" }
    }
    statuses.set(destination, { flag, summary: summary ?? "" })
  }
  const reported = participants.map((participant) => statuses.get(participant.ref))
  if (fence === null) {
    if (result.exitCode === 0) {
      return { detail: "the push succeeded without its push fence running", kind: "unknown" }
    }
    const client =
      reported.every(
        (status) =>
          status !== undefined &&
          status.flag === "!" &&
          (CLIENT_STALE.test(status.summary) || CLIENT_ATOMIC.test(status.summary)),
      ) && reported.some((status) => CLIENT_STALE.test(status?.summary ?? ""))
    return client
      ? { detail, kind: "conflict" }
      : {
          detail: `the push failed without its push fence running and without a client-side stale lease for every ref (${detail})`,
          kind: "unknown",
        }
  }
  if (result.exitCode !== 0) {
    return {
      detail: `GitHub did not accept the group (${detail}); a server-side refusal and its per-ref report are never taken as proof that nothing changed`,
      kind: "unknown",
    }
  }
  const extra = [...statuses.keys()].filter(
    (ref) => !participants.some((participant) => participant.ref === ref),
  )
  if (extra.length > 0) {
    return {
      detail: `the push reported refs that are not participants (${extra.join(", ")})`,
      kind: "unknown",
    }
  }
  const unexpected = participants.filter(
    (participant, index) => reported[index]?.flag !== updatedFlag(participant),
  )
  if (unexpected.length > 0) {
    return {
      detail: `the push succeeded without reporting every participant updated (${unexpected
        .map(
          (participant) =>
            `${participant.ref}: ${statuses.get(participant.ref)?.flag ?? "missing"}`,
        )
        .join(", ")})`,
      kind: "unknown",
    }
  }
  return { kind: "verify" }
}

/**
 * An acknowledgement of a GitHub group only when the exact server read-back
 * shows every participant at its candidate (absent for a deletion); any
 * disagreement, or a read-back that failed, is unknown: never promoted,
 * never settled as acknowledged.
 */
export function verifyGitHubReadBack(
  read: ReadonlyMap<string, string | null> | undefined,
  participants: readonly GitDbGroupParticipantAttempt[],
): GroupPushOutcome {
  if (read === undefined) {
    return {
      detail:
        "the push was reported applied, but GitHub's refs could not be read back exactly; nothing is taken as acknowledged",
      kind: "unknown",
    }
  }
  const disagree = participants.filter(
    (participant) => (read.get(participant.ref) ?? null) !== participant.candidateRevision,
  )
  if (disagree.length > 0) {
    return {
      detail: `the push was reported applied, but the exact read-back disagrees (${disagree
        .map(
          (participant) =>
            `${participant.ref} is ${read.get(participant.ref) ?? "(absent)"}, expected ${participant.candidateRevision ?? "(absent)"}`,
        )
        .join("; ")})`,
      kind: "unknown",
    }
  }
  return { kind: "acknowledged" }
}

/** The porcelain flag of a participant that was applied: deleted `-`, created `*`, fast-forward ` `. */
function updatedFlag(participant: GitDbGroupParticipantAttempt | undefined): string {
  if (participant === undefined) return "?"
  if (participant.candidateRevision === null) return "-"
  return participant.expectedRevision === null ? "*" : " "
}

/**
 * The #29 typed conflict for the whole participant set, observed once after
 * the definite refusal through the certified endpoint itself (one batched
 * exact-ref fetch). When the endpoint no longer resolves to the repository
 * the push was sent to, nothing is fetched and every participant is
 * reported `unavailable`, never observed in another repository.
 */
async function groupConflict(
  target: { readonly cacheDir: string; readonly remote: string; readonly gitBinary: string },
  attempt: NativeGitGroupAttempt,
  message: string,
  detail: string,
): Promise<GitDbMultiRefConflictError> {
  const participants = attempt.participants.map((participant) => ({
    expectedRevision: participant.expectedRevision,
    prefix: participant.prefix,
    ref: participant.ref,
  }))
  const cause = new GitDbStorageError(`atomic group push refused: ${detail}`)
  let observations: ReadonlyMap<string, GitDbObservedRevision> | undefined
  if ("kind" in attempt.endpoint) {
    const canonical = attempt.endpoint.url
    // Use the URL whose TLS and redirect settings were certified. Keep the
    // repository key from the attempt so the conflict matches existing handles.
    if (await reachesGitHubEndpoint(target, canonical)) {
      const observed = await observeRefsAfterRejection({
        cacheDir: target.cacheDir,
        gitBinary: target.gitBinary,
        gitConfig: githubNetworkConfig(canonical),
        refs: participants.map((participant) => participant.ref),
        remote: canonical,
      })
      if (await reachesGitHubEndpoint(target, canonical)) {
        observations = observed.observations
      }
    }
  } else {
    const endpoint = await currentEndpoint(target, attempt.repository)
    if (endpoint !== null) {
      try {
        return (
          await observeMultiRefConflict({
            cacheDir: target.cacheDir,
            cause,
            gitBinary: target.gitBinary,
            message,
            participants,
            remote: endpoint,
            repository: attempt.repository,
          })
        ).conflict
      } catch (error: unknown) {
        if (!(error instanceof ConfigError)) throw error
      }
    }
  }
  const unknown: GitDbObservedRevision = {
    reason:
      "the remote's endpoint no longer resolves to the repository the publication was sent to; nothing was observed",
    status: "unknown",
  }
  return new GitDbMultiRefConflictError(
    message,
    {
      participants: participants.map((participant) => ({
        ...participant,
        observed: observations?.get(participant.ref) ?? unknown,
      })),
      repository: attempt.repository,
    },
    { cause },
  )
}

/** The endpoint the remote resolves to now, if it is still the repository the group was pushed to. */
async function currentEndpoint(
  target: { readonly cacheDir: string; readonly remote: string; readonly gitBinary: string },
  repository: string,
): Promise<string | null> {
  const resolved = await resolveRemoteRepository(target)
  return resolved.status === "verified" && resolved.key === repository ? resolved.endpoint : null
}

registerGroupPublisher((_participants, stores) =>
  stores.length > 0 && stores.every((store) => store instanceof NativeGitPlaintextStore)
    ? new NativeGitGroupPublisher()
    : null,
)
