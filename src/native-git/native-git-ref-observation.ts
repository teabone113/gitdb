import { randomBytes } from "node:crypto"
import { ConfigError, type GitDbObservedRevision } from "../errors.js"
import { GitDbMultiRefConflictError } from "../multi-ref/conflict.js"
import { runGitAllowFailure } from "./git-cli.js"
import {
  redactCredentials,
  remoteIdentityKey,
  validateGitBinary,
  validateRemote,
} from "./native-git-config.js"
import { validateDatabaseRef } from "./native-git-ref.js"
import { resolveRemoteRepository } from "./native-git-remote-identity.js"

/**
 * Private cache namespace for post-rejection observation pins. It is disjoint
 * from every store bookkeeping namespace (`refs/gitdb/local/`,
 * `refs/gitdb/revisions/`, `refs/gitdb/remotes/`), so an observation never
 * moves a tracking, confirmed or pending ref of any store sharing the cache.
 */
const OBSERVATION_NAMESPACE = "refs/gitdb/observations"

export type NativeGitRefObservationInput = {
  /** An existing bare cache (for example a participating store's `cacheDir`). Only private pins are written to it. */
  readonly cacheDir: string
  readonly remote: string
  /** The exact full refs to observe; duplicates are observed once. No prefix listing is run. */
  readonly refs: readonly string[]
  readonly gitBinary?: string
  /**
   * Internal: `-c <key>=<value>` arguments for the fetch (a GitHub group's
   * observation never follows a redirect).
   */
  readonly gitConfig?: readonly string[]
}

export type NativeGitRefObservations = {
  /** One Phase 3 observation per distinct requested ref, in request order. */
  readonly observations: ReadonlyMap<string, GitDbObservedRevision>
  /** Remote operations run (`git fetch` invocations). */
  readonly networkOperations: number
}

/**
 * Observes exactly the given refs once, after a publication was refused, and
 * reports each one with the single-ref observation model: `observed` with the
 * verified commit the remote served (or `null` when the remote reported the
 * ref absent), or `unknown` when it could not be observed.
 *
 * All refs are fetched together into private pins of the cache in one `git
 * fetch`; each pin is read back and accepted only if it points directly to a
 * commit. A ref the remote reports missing is recorded as absent and the
 * fetch is repeated for the remaining refs, so the common case is one network
 * operation and the worst case one per ref. Any other failure leaves every
 * still-unobserved ref `unknown`. The pins are deleted afterwards.
 *
 * Every observation is evidence of its ref at the moment it was fetched
 * only: never of the ref at the refusal, and never consistent across refs.
 * Never throws for remote or cache failures (they become `unknown`); invalid
 * input is a `ConfigError`. Run it only after a refusal: a successful
 * publication never needs it.
 */
export async function observeRefsAfterRejection(
  input: NativeGitRefObservationInput,
): Promise<NativeGitRefObservations> {
  const pinned = await observeRefsPinned(input)
  await pinned.release()
  return { networkOperations: pinned.networkOperations, observations: pinned.observations }
}

/**
 * `observeRefsAfterRejection`, keeping each observed commit pinned in the
 * cache until `release()` (the group recovery of #32 walks the fetched
 * history before it lets go). `env` adjusts the fetch's environment.
 */
export async function observeRefsPinned(
  input: NativeGitRefObservationInput & { readonly env?: NodeJS.ProcessEnv },
): Promise<NativeGitRefObservations & { release(): Promise<void> }> {
  const remote = validateRemote(input.remote)
  const gitBinary = validateGitBinary(input.gitBinary ?? "git")
  if (input.refs.length === 0) {
    throw new ConfigError("observeRefsAfterRejection needs at least one ref")
  }
  const refs = [...new Set(input.refs.map((ref) => validateDatabaseRef(ref)))]
  const config = input.gitConfig ?? []
  const git = (args: readonly string[], stdin?: string) =>
    runGitAllowFailure(
      [...(args[0] === "fetch" ? config : []), "--git-dir", input.cacheDir, ...args],
      {
        gitBinary,
        ...(input.env === undefined ? {} : { env: input.env }),
        ...(stdin === undefined ? {} : { input: stdin }),
      },
    )
  const namespace = `${OBSERVATION_NAMESPACE}/${remoteIdentityKey(remote)}/${Date.now()}-${randomBytes(8).toString("hex")}/`
  const pin = (index: number) => `${namespace}${index}`
  const results = new Map<string, GitDbObservedRevision>()
  let pending = refs.map((ref, index) => ({ index, ref }))
  let networkOperations = 0
  try {
    while (pending.length > 0) {
      networkOperations += 1
      const fetched = await git([
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "--no-auto-maintenance",
        "--quiet",
        "--",
        remote,
        ...pending.map(({ index, ref }) => `+${ref}:${pin(index)}`),
      ])
      if (fetched.exitCode === 0) {
        const listed = await git([
          "for-each-ref",
          "--format=%(objectname) %(objecttype) %(refname)",
          namespace,
        ])
        const pins = new Map<string, { oid: string; type: string }>()
        if (listed.exitCode === 0) {
          for (const line of listed.stdout.toString("utf8").split("\n")) {
            const [oid, type, name] = line.split(" ")
            if (oid && type && name) pins.set(name, { oid, type })
          }
        }
        for (const { index, ref } of pending) {
          const found = pins.get(pin(index))
          results.set(
            ref,
            found?.type === "commit"
              ? { revision: found.oid, status: "observed" }
              : {
                  reason:
                    found === undefined
                      ? `the fetch of ${ref} left no readable pin`
                      : `${ref} does not point directly to a commit (${found.type})`,
                  status: "unknown",
                },
          )
        }
        pending = []
        break
      }
      const missing = new Set(
        fetched.stderr
          .split("\n")
          .map((line) => /^fatal: couldn't find remote ref (.+)$/.exec(line.trim())?.[1])
          .filter((ref): ref is string => ref !== undefined),
      )
      const absent = pending.filter(({ ref }) => missing.has(ref))
      if (absent.length === 0) {
        const reason = `fetch failed: ${redactCredentials(fetched.stderr.trim()) || `exit code ${fetched.exitCode}`}`
        for (const { ref } of pending) results.set(ref, { reason, status: "unknown" })
        pending = []
        break
      }
      for (const { ref } of absent) results.set(ref, { revision: null, status: "observed" })
      pending = pending.filter(({ ref }) => !missing.has(ref))
    }
  } catch (error: unknown) {
    const reason = error instanceof Error ? redactCredentials(error.message) : String(error)
    for (const { ref } of pending) results.set(ref, { reason, status: "unknown" })
  }
  return {
    networkOperations,
    observations: new Map(refs.map((ref) => [ref, results.get(ref) as GitDbObservedRevision])),
    release: async () => await dropPins(git, namespace),
  }
}

async function dropPins(
  git: (args: readonly string[], input?: string) => ReturnType<typeof runGitAllowFailure>,
  namespace: string,
): Promise<void> {
  try {
    const listed = await git(["for-each-ref", "--format=%(refname)", namespace])
    const names = listed.stdout.toString("utf8").split("\n").filter(Boolean)
    if (names.length === 0) return
    await git(["update-ref", "--stdin"], names.map((name) => `delete ${name}\n`).join(""))
  } catch {
    // Pins are private and harmless; a failure to drop them never fails an observation.
  }
}

export type NativeGitMultiRefConflictInput = {
  readonly cacheDir: string
  readonly remote: string
  readonly gitBinary?: string
  /** Every participant of the refused group, in order, with the lease its update carried. */
  readonly participants: readonly {
    readonly ref: string
    readonly prefix: string
    readonly expectedRevision: string | null
  }[]
  readonly message: string
  readonly cause?: unknown
  /** Internal: see `NativeGitRefObservationInput.gitConfig`. */
  readonly gitConfig?: readonly string[]
  /**
   * The verified repository key (`resolveRemoteRepository`) the refused
   * publication was sent to. When given, the observation is refused with
   * `ConfigError` unless `remote` still resolves to exactly that repository.
   */
  readonly repository?: string
}

/**
 * The seam a multi-ref publisher calls once its group publication was
 * definitely refused (never for an unknown outcome, never after a success):
 * observes each distinct participant ref once (`observeRefsAfterRejection`)
 * and returns the typed `GitDbMultiRefConflictError` for the whole group.
 *
 * Its `repository` is the verified key of the one repository the cache's Git
 * fetches from and pushes to for `remote` (`resolveRemoteRepository`: named
 * remote and `insteadOf`/`pushInsteadOf` resolved from the cache's
 * configuration, locally). It is resolved before the observation and again
 * after it: an unverifiable remote, or one not matching `input.repository`,
 * is refused with `ConfigError` before anything is fetched, and if the
 * resolution changed while observing, every observation is reported
 * `unknown`, never attributed to the wrong repository.
 */
export async function observeMultiRefConflict(
  input: NativeGitMultiRefConflictInput,
): Promise<{ readonly conflict: GitDbMultiRefConflictError; readonly networkOperations: number }> {
  const gitBinary = validateGitBinary(input.gitBinary ?? "git")
  const target = { cacheDir: input.cacheDir, gitBinary, remote: validateRemote(input.remote) }
  const refusal = input.cause === undefined ? undefined : { cause: input.cause }
  const before = await resolveRemoteRepository(target)
  if (before.status !== "verified") {
    throw new ConfigError(
      `${input.message}; its conflict cannot be observed: the repository of this native Git remote cannot be verified: ${before.reason}`,
      refusal,
    )
  }
  const repository = before.key
  if (input.repository !== undefined && input.repository !== repository) {
    throw new ConfigError(
      `${input.message}; its conflict cannot be observed: the remote no longer resolves to the repository the publication was sent to; nothing was observed`,
      refusal,
    )
  }
  const observed = await observeRefsAfterRejection({
    cacheDir: input.cacheDir,
    refs: input.participants.map((participant) => participant.ref),
    remote: input.remote,
    ...(input.gitBinary === undefined ? {} : { gitBinary: input.gitBinary }),
    ...(input.gitConfig === undefined ? {} : { gitConfig: input.gitConfig }),
  })
  const after = await resolveRemoteRepository(target)
  const observations =
    after.status === "verified" && after.key === repository
      ? observed.observations
      : new Map(
          [...observed.observations.keys()].map((ref): [string, GitDbObservedRevision] => [
            ref,
            {
              reason:
                "the remote's repository resolution changed while observing; the observation is not attributed to it",
              status: "unknown",
            },
          ]),
        )
  const networkOperations = observed.networkOperations
  const conflict = new GitDbMultiRefConflictError(
    input.message,
    {
      participants: input.participants.map((participant) => ({
        expectedRevision: participant.expectedRevision,
        observed: observations.get(validateDatabaseRef(participant.ref)) as GitDbObservedRevision,
        prefix: participant.prefix,
        ref: participant.ref,
      })),
      repository,
    },
    refusal,
  )
  return { conflict, networkOperations }
}
