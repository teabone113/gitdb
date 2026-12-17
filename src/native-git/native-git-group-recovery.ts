import { join } from "node:path"
import {
  ConfigError,
  type GitDbGroupParticipantAttempt,
  GitDbGroupTransportUnsupportedError,
  type GitDbObservedRevision,
  GitDbStorageError,
} from "../errors.js"
import { runGitAllowFailure } from "./git-cli.js"
import {
  type NativeGitLockTimeouts,
  type ResolvedNativeGitLockTimeouts,
  resolveLockTimeouts,
  validateGitBinary,
  validateRemote,
} from "./native-git-config.js"
import { githubNetworkConfig, reachesGitHubEndpoint } from "./native-git-github-atomic.js"
import {
  acquireGroupFence,
  groupGuardRef,
  NativeGitGroupExclusionRefusedError,
  type NativeGitGroupHistoryViolation,
  NativeGitGroupJournal,
  type NativeGitGroupPublicationOutcome,
  type NativeGitPendingGroupPublication,
} from "./native-git-group-journal.js"
import {
  assertNoGitHubCollisions,
  certifyGroupTransport,
  containsAt,
  type NativeGitCertifiedTransport,
  type NativeGitLocalTransport,
  physicalEndpoint,
  pushGroup,
  readRefsAt,
  samePhysical,
  stillReaches,
} from "./native-git-group-publication.js"
import { acquireLifecycleFence, assertLifecycleRefReady } from "./native-git-lifecycle-readiness.js"
import {
  lockRefAt,
  NativeGitLocalRefConflictError,
  type RefLock,
  readCommitRef,
} from "./native-git-publication.js"
import { nativeGitRevisionRefs } from "./native-git-recovery.js"
import { resolveDatabaseRef } from "./native-git-ref.js"
import { observeRefsPinned } from "./native-git-ref-observation.js"

/**
 * Explicit recovery of cross-database group publications (#32), the group
 * counterpart of the single-ref `readPendingPublication()` /
 * `resolvePendingPublication()` (#12). See docs/multi-ref/RECOVERY.md.
 *
 * A group is resolved only as a whole: never one ref at a time, never by
 * re-running its callback or SQL, never by pushing a subset of its
 * candidates. Evidence comes from one batched fetch of exactly the
 * participant refs through the certified endpoint of the recorded physical
 * repository.
 */

/**
 * The environment of ancestry checks: no graft file (a path that never
 * exists in the cache) and no replace-ref base from the caller.
 */
const NO_GRAFTS = (cacheDir: string): NodeJS.ProcessEnv => ({
  GIT_GRAFT_FILE: join(cacheDir, "gitdb-no-grafts"),
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_REPLACE_REF_BASE: undefined,
})

export type NativeGitReadPendingGroupsInput = {
  readonly cacheDir: string
  readonly gitBinary?: string
}

/**
 * Every durably recorded group attempt of the cache whose bookkeeping is not
 * finished, including ones whose outcome is recorded but whose cleanup was
 * interrupted (`outcome` set). Local only: no network operation, no change.
 */
export async function readPendingGroupPublications(
  input: NativeGitReadPendingGroupsInput,
): Promise<readonly NativeGitPendingGroupPublication[]> {
  return await journalOf(input).list()
}

export type NativeGitResolveGroupInput = {
  readonly cacheDir: string
  /**
   * The remote to verify and observe through. It must certify (#31) to the
   * very physical repository the group was recorded for (real path, device
   * and inode); a different repository, or one that cannot be certified
   * now, leaves the group unknown and fetches nothing.
   */
  readonly remote: string
  readonly transactionId: string
  /**
   * When verified evidence shows EVERY participant ref still at its expected
   * revision, push exactly the recorded candidate set once more, as one
   * atomic push with every original lease. Never for mixed or partial
   * evidence. Default `false`: resolution only observes.
   */
  readonly retry?: boolean
  readonly gitBinary?: string
  /**
   * Required to resolve a group recorded for GitHub: exactly the
   * `githubAtomicRefPrefix` the group was recorded with (the same value as
   * on its stores). The remote must then be the exact recorded canonical
   * endpoint; otherwise nothing is fetched or pushed and the group stays
   * unknown. Ignored for groups recorded through Git's local transport.
   */
  readonly githubAtomicRefPrefix?: string
  /**
   * Shorthand per-lock wait (milliseconds) for every configurable lock taken
   * during standalone group recovery (`recoveryGuardMs`, `groupFenceMs`,
   * `lifecycleFenceMs`, plus validated `authoritativeRefLockMs`). Defaults to
   * `60_000`. `0` performs one immediate attempt without waiting. Overridden
   * by individual fields in `lockTimeouts`.
   */
  readonly lockTimeoutMs?: number
  /**
   * Per-lock wait overrides (milliseconds) for standalone group recovery;
   * each set field overrides `lockTimeoutMs`, then the 60,000 ms default.
   * Snapshotted at entry and preserved across retries and re-entry.
   */
  readonly lockTimeouts?: NativeGitLockTimeouts
}

/** What one participant ref showed in a verified observation. */
export type NativeGitGroupParticipantEvidence = GitDbGroupParticipantAttempt & {
  readonly observed: GitDbObservedRevision
  readonly state: /** The candidate is the tip or in its verified history. */
    | "landed"
    /** The ref still holds the expected revision (still absent, for a create-only lease). */
    | "atExpected"
    /** The ref advanced append-only past the expected revision without the candidate. */
    | "excluded"
    /** The ref was deleted (it had to hold a candidate). */
    | "deleted"
    /**
     * The ref of a leased deletion (#39) is absent: consistent with the
     * deletion having landed, but absence alone never proves it (another
     * writer may have deleted the ref).
     */
    | "absent"
    /** The ref no longer descends from its expected or confirmed revision and lacks the candidate. */
    | "rewritten"
    /** The ref could not be observed. */
    | "unavailable"
    /** The fetched history could not be verified completely. */
    | "incomplete"
}

/** Why a group resolution could not establish a terminal outcome. */
export type NativeGitGroupUnknownReason =
  /**
   * Every ref is at its expected revision. That does not show the group was
   * never sent (an orphaned push may still land): it stays unresolved.
   */
  | "remoteAtExpected"
  /** Some ref could not be observed (fetch failed, the endpoint cannot be certified now). */
  | "remoteUnavailable"
  /** The remote now resolves to another physical repository than the recorded one; nothing was fetched. */
  | "repositoryChanged"
  /** Some ref's history could not be verified completely (for example a shallow cache). */
  | "historyIncomplete"
  /** An explicit retry was refused by the remote while an earlier push may still land. */
  | "retryRejected"
  /** An explicit retry reported no definite outcome. */
  | "retryUncertain"
  /**
   * A lifecycle group (#39) whose observed refs are consistent with it
   * having landed (deleted sources absent, a moved revision at its
   * destination), or with other writers' changes, but no participant holds a
   * candidate unique to this transaction that would prove it: absence or an
   * identical revision is never attributed to the group. It stays unresolved,
   * pinned and blocking; nothing is retried automatically.
   */
  | "lifecycleUnattributed"

export type NativeGitGroupResolution =
  /** Terminal: durably recorded; repeated resolution returns the same outcome. */
  | NativeGitGroupPublicationOutcome
  /** No terminal outcome; the group stays recorded, its candidates pinned and its refs blocked. */
  | {
      readonly status: "unknown"
      readonly group: NativeGitPendingGroupPublication
      readonly reason: NativeGitGroupUnknownReason
      /** Per participant, in group order; empty when nothing was observed. */
      readonly participants: readonly NativeGitGroupParticipantEvidence[]
      /** Whether this resolution pushed the original candidate set again. */
      readonly retried: boolean
      readonly detail: string
    }
  /**
   * Mixed candidate evidence, or a deleted or rewritten ref without its
   * candidate (or such a violation recorded earlier and the remote still
   * lacks some candidate). The group stays recorded with the violation
   * recorded durably; only every candidate on the remote settles it.
   */
  | {
      readonly status: "historyViolation"
      readonly group: NativeGitPendingGroupPublication
      readonly violation: NativeGitGroupHistoryViolation
      readonly participants: readonly NativeGitGroupParticipantEvidence[]
      readonly detail: string
    }
  /** `transactionId` is neither unresolved nor settled in this cache. */
  | { readonly status: "notFound"; readonly transactionId: string }

/**
 * Resolves one recorded group attempt as a whole:
 *
 * - an outcome already recorded (bookkeeping interrupted) is finished and
 *   returned; a settled group returns its outcome (idempotent);
 * - a record that was never armed was never sent: `notCommitted`
 *   (`notSent`), decided under every participant's publication guard with
 *   no network operation;
 * - otherwise one batched fetch of exactly the participant refs through the
 *   certified endpoint, then:
 *   - every candidate at its tip or in its verified history (including later
 *     advances): `committed` (`remoteHistory`); every participant's
 *     confirmed revision advances to its candidate;
 *   - some candidates landed and others not, or a deleted/rewritten ref
 *     without its candidate: `historyViolation`, recorded durably;
 *   - every ref at its expected revision and no recorded violation:
 *     `unknown` (`remoteAtExpected`), or with `retry: true` the exact group retry;
 *   - no candidate landed and at least one ref advanced append-only past its
 *     lease (the others at expected or advanced too): `notCommitted`
 *     (`excluded`), decided only under the guards on a second observation
 *     and only if no violation is recorded;
 *   - anything unobservable or incomplete: `unknown`.
 *
 * The retry runs under the guards, after re-certifying the transport and
 * re-observing every ref at its expected revision: one atomic push of the
 * recorded candidates with every original lease. An acknowledgement settles
 * `committed`; a stale lease is observed and classified again (no further
 * push); anything else stays `unknown`. Never for a mixed group: Git treats
 * a ref already at its candidate as up to date without checking its lease.
 */
export async function resolveGroupPublication(
  input: NativeGitResolveGroupInput,
): Promise<NativeGitGroupResolution> {
  const gitBinary = validateGitBinary(input.gitBinary ?? "git")
  const remote = validateRemote(input.remote)
  const lockTimeouts = resolveLockTimeouts({
    lockTimeoutMs: input.lockTimeoutMs,
    lockTimeouts: input.lockTimeouts,
  })
  const journal = journalOf({ cacheDir: input.cacheDir, gitBinary })
  const context: Context = {
    cacheDir: input.cacheDir,
    gitBinary,
    githubAtomicRefPrefix: input.githubAtomicRefPrefix ?? null,
    journal,
    lockTimeouts,
    remote,
  }
  const group = await journal.read(input.transactionId)
  if (group === null) {
    const outcome = await journal.readOutcome(input.transactionId)
    return outcome ?? { status: "notFound", transactionId: input.transactionId }
  }
  if (group.outcome !== null) {
    await journal.finish(group, group.outcome)
    return group.outcome
  }
  if (!group.armed) {
    return await underGuards(context, group, async (current) => {
      if (current.armed) return await decideObserved(context, current, false)
      return await journal.settle(current, { evidence: "notSent", observed: null })
    })
  }
  if (group.participants.some((participant) => participant.operation !== undefined)) {
    // A verified absence is sticky for lifecycle recovery. Keep observing
    // and recording that evidence under the same guards as an exact retry.
    return await underGuards(context, group, async (current) =>
      input.retry === true
        ? await retry(context, current)
        : await decideObserved(context, current, false),
    )
  }
  const found = await observe(context, group)
  if (found.kind === "unknown" && found.reason === "remoteAtExpected" && input.retry === true) {
    return await underGuards(context, group, async (current) => await retry(context, current))
  }
  if (found.kind === "excluded") {
    return await underGuards(
      context,
      group,
      async (current) => await decideObserved(context, current, false),
    )
  }
  if (found.kind === "violation" && group.historyViolation === null) {
    // Record new violations under the same guards as a retry. The guarded
    // reread before sending then sees every violation recorded so far.
    return await underGuards(
      context,
      group,
      async (current) => await conclude(context, current, found, false),
    )
  }
  return await conclude(context, group, found, false)
}

type Context = {
  readonly cacheDir: string
  readonly gitBinary: string
  /** The caller's GitHub opt-in (see `NativeGitResolveGroupInput.githubAtomicRefPrefix`). */
  readonly githubAtomicRefPrefix: string | null
  readonly journal: NativeGitGroupJournal
  readonly lockTimeouts: ResolvedNativeGitLockTimeouts
  readonly remote: string
}

type GroupEvidence =
  | {
      readonly kind: "committed"
      readonly participants: readonly NativeGitGroupParticipantEvidence[]
    }
  | {
      readonly kind: "excluded"
      readonly participants: readonly NativeGitGroupParticipantEvidence[]
    }
  | {
      readonly kind: "violation"
      readonly violation: "mixed" | "deleted" | "rewritten" | "recreated"
      readonly participants: readonly NativeGitGroupParticipantEvidence[]
      readonly detail: string
    }
  | {
      readonly kind: "unknown"
      readonly reason: NativeGitGroupUnknownReason
      readonly participants: readonly NativeGitGroupParticipantEvidence[]
      readonly detail: string
    }

function journalOf(input: { readonly cacheDir: string; readonly gitBinary?: string }) {
  return new NativeGitGroupJournal({
    cacheDir: input.cacheDir,
    gitBinary: validateGitBinary(input.gitBinary ?? "git"),
  })
}

/**
 * The certified transport of the recorded physical repository, or why it
 * cannot be used now. Local only.
 */
async function transportOf(
  context: Context,
  group: NativeGitPendingGroupPublication,
): Promise<
  | {
      /** The certification of the given remote spelling. */
      readonly transport: NativeGitCertifiedTransport
      /** The same, with the canonical URL of the physical repository as its endpoint. */
      readonly physical: NativeGitCertifiedTransport
    }
  | { readonly reason: NativeGitGroupUnknownReason; readonly detail: string }
> {
  const recorded = group.endpoint
  try {
    if ("kind" in recorded) {
      // A GitHub group: the caller must opt in with the recorded namespace,
      // and every participant is checked against it again.
      if (context.githubAtomicRefPrefix !== recorded.refPrefix) {
        return {
          detail: `cross-database transaction ${group.transactionId} was recorded for GitHub under githubAtomicRefPrefix ${recorded.refPrefix}; resolve it with exactly that githubAtomicRefPrefix (got ${context.githubAtomicRefPrefix ?? "none"}); nothing was fetched or pushed`,
          reason: "remoteUnavailable",
        }
      }
      const transport = await certifyGroupTransport({
        cacheDir: context.cacheDir,
        gitBinary: context.gitBinary,
        githubAtomicRefPrefixes: group.participants.map(() => context.githubAtomicRefPrefix),
        refs: group.participants.map((entry) => entry.ref),
        remote: context.remote,
      })
      if (transport.kind !== "github" || transport.endpoint !== recorded.url) {
        return {
          detail: `the remote now resolves to ${transport.kind === "github" ? transport.endpoint : "a repository that is not GitHub"}, not the recorded GitHub endpoint ${recorded.url}; nothing was fetched`,
          reason: "repositoryChanged",
        }
      }
      // Observations and retries go to the canonical endpoint itself.
      return { physical: transport, transport }
    }
    const transport = await certifyGroupTransport({
      cacheDir: context.cacheDir,
      gitBinary: context.gitBinary,
      refs: group.participants.map((entry) => entry.ref),
      remote: context.remote,
    })
    if (transport.kind !== "local") {
      return {
        detail: `the remote now resolves to ${transport.endpoint}, not the recorded local repository ${recorded.path}; nothing was fetched`,
        reason: "repositoryChanged",
      }
    }
    if (!samePhysical(transport, recorded)) {
      return {
        detail: `the remote now reaches ${transport.path} (device ${transport.device}, inode ${transport.inode}), not the recorded repository ${recorded.path} (device ${recorded.device}, inode ${recorded.inode}); nothing was fetched`,
        reason: "repositoryChanged",
      }
    }
    // Recovery fetches and retries through the physical location itself (the
    // canonical file:// URL of the certified real path), never through the
    // given spelling: a symlink or rewrite re-pointed after this
    // certification cannot route it to another repository. That URL must not
    // be rewritten itself.
    const physical: NativeGitLocalTransport = {
      ...transport,
      endpoint: physicalEndpoint(transport),
    }
    if (!(await stillReaches({ ...context, remote: physical.endpoint }, physical))) {
      return {
        detail: `the recorded repository's own location ${transport.path} is rewritten by the cache's URL configuration (insteadOf) or no longer reaches it; nothing was fetched`,
        reason: "repositoryChanged",
      }
    }
    return { physical, transport }
  } catch (error: unknown) {
    if (!(error instanceof GitDbGroupTransportUnsupportedError || error instanceof ConfigError)) {
      throw error
    }
    const requirement =
      error instanceof GitDbGroupTransportUnsupportedError ? error.requirement : "configuration"
    return {
      detail: `the remote cannot be certified as the recorded repository now (${requirement}): ${error.message}`,
      reason: requirement === "shallow" ? "historyIncomplete" : "remoteUnavailable",
    }
  }
}

/** One batched observation of exactly the participant refs, classified as a group. */
async function observe(
  context: Context,
  group: NativeGitPendingGroupPublication,
): Promise<GroupEvidence> {
  const certified = await transportOf(context, group)
  if (!("transport" in certified)) {
    return { detail: certified.detail, kind: "unknown", participants: [], reason: certified.reason }
  }
  const refs = group.participants.map((entry) => entry.ref)
  const observed = await observeRefsPinned({
    cacheDir: context.cacheDir,
    // GIT_NAMESPACE was refused by the certification; never passed on.
    env: { GIT_NAMESPACE: undefined },
    gitBinary: context.gitBinary,
    refs,
    remote: certified.physical.endpoint,
    ...(certified.physical.kind === "github"
      ? { gitConfig: githubNetworkConfig(certified.physical.endpoint) }
      : {}),
  })
  try {
    // Nothing observed is attributed to the recorded repository unless,
    // after the fetch, the given remote and the physical URL still resolve
    // to it unrewritten, and every fetched tip is exactly what the recorded
    // repository itself holds, read directly at its real path (no transport,
    // remote name or URL involved).
    const changed = await bindingChanged(context, group, certified, observed.observations)
    if (changed !== null) {
      return { detail: changed, kind: "unknown", participants: [], reason: "repositoryChanged" }
    }
    const confirmed = await confirmedRevisions(context, group)
    const participants: NativeGitGroupParticipantEvidence[] = []
    for (const participant of group.participants) {
      const seen = observed.observations.get(participant.ref) as GitDbObservedRevision
      participants.push({
        ...participant,
        observed: seen,
        state: await classify(context, participant, seen, confirmed.get(participant.ref) ?? null),
      })
    }
    // A deleted source verified absent is durable evidence (#39): from now
    // on, the ref found present again is a recreation, never the original
    // ref still at its lease (see `decideLifecycle`).
    const absent = participants
      .filter(
        (entry) =>
          entry.candidateRevision === null &&
          entry.state === "absent" &&
          !group.observedAbsent.some((recorded) => recorded.ref === entry.ref),
      )
      .map((entry) => entry.ref)
    const evidence =
      absent.length === 0
        ? group
        : { ...group, observedAbsent: await context.journal.recordAbsences(group, absent) }
    return decide(evidence, participants)
  } finally {
    await observed.release()
  }
}

/**
 * Why an observation through `certified` cannot be attributed to the
 * recorded repository, or `null` when it can (see `observe`). Local only.
 */
async function bindingChanged(
  context: Context,
  group: NativeGitPendingGroupPublication,
  certified: {
    readonly transport: NativeGitCertifiedTransport
    readonly physical: NativeGitCertifiedTransport
  },
  observations: ReadonlyMap<string, GitDbObservedRevision>,
): Promise<string | null> {
  const { transport, physical } = certified
  const recorded = group.endpoint
  if (transport.kind === "github" || physical.kind === "github" || "kind" in recorded) {
    // GitHub: no physical location to read directly. The fetch went to the
    // canonical endpoint with no redirect followed; the given remote must
    // still be exactly that endpoint, unrewritten, after it.
    if (!("kind" in recorded) || transport.kind !== "github") {
      return "the recorded repository and the certified transport are not both GitHub; nothing observed is attributed to it"
    }
    return (await reachesGitHubEndpoint(context, recorded.url))
      ? null
      : "the remote was re-pointed or rewritten while the recorded GitHub repository was observed; nothing observed is attributed to it"
  }
  if (!(await stillReaches(context, transport))) {
    return "the remote was re-pointed or rewritten while the recorded repository was observed; nothing observed is attributed to it"
  }
  if (!(await stillReaches({ ...context, remote: physical.endpoint }, physical))) {
    return "the recorded repository was replaced, moved or rewritten while it was observed; nothing observed is attributed to it"
  }
  const direct = await readRefsAt(
    context,
    recorded.path,
    group.participants.map((entry) => entry.ref),
  )
  if (direct === undefined) {
    return "the recorded repository's refs cannot be read at its real path; nothing observed is attributed to it"
  }
  for (const [ref, seen] of observations) {
    if (seen.status === "observed" && direct.get(ref) !== seen.revision) {
      return `the fetch served ${ref} at ${seen.revision ?? "(absent)"}, but the recorded repository holds ${direct.get(ref) ?? "(absent)"} at its real path; nothing observed is attributed to it (resolve again)`
    }
  }
  // The direct read must still have been the recorded repository.
  if (!(await stillReaches({ ...context, remote: physical.endpoint }, physical))) {
    return "the recorded repository was replaced while it was observed; nothing observed is attributed to it"
  }
  return null
}

/** Each participant authority's confirmed revision on the cache (local). */
async function confirmedRevisions(
  context: Context,
  group: NativeGitPendingGroupPublication,
): Promise<ReadonlyMap<string, string>> {
  const names = new Map(
    group.participants.map((entry) => [
      nativeGitRevisionRefs(group.remoteKey, entry.prefix, resolveDatabaseRef({ ref: entry.ref }))
        .confirmed,
      entry.ref,
    ]),
  )
  const listed = await runGitAllowFailure(
    [
      "--git-dir",
      context.cacheDir,
      "for-each-ref",
      "--format=%(refname) %(objectname)",
      ...names.keys(),
    ],
    { gitBinary: context.gitBinary },
  )
  const values = new Map<string, string>()
  for (const line of listed.stdout.toString("utf8").split("\n")) {
    const [name, oid] = line.split(" ")
    const ref = name === undefined ? undefined : names.get(name)
    if (ref !== undefined && oid !== undefined) values.set(ref, oid)
  }
  return values
}

async function classify(
  context: Context,
  participant: GitDbGroupParticipantAttempt,
  seen: GitDbObservedRevision,
  confirmed: string | null,
): Promise<NativeGitGroupParticipantEvidence["state"]> {
  if (seen.status !== "observed") return "unavailable"
  const tip = seen.revision
  const { candidateRevision: candidate, expectedRevision: expected } = participant
  // Ancestry of the original objects only: replace refs and grafts of the
  // cache (or the environment) never make a candidate look landed.
  const git = (args: readonly string[]) =>
    runGitAllowFailure(["--no-replace-objects", "--git-dir", context.cacheDir, ...args], {
      env: NO_GRAFTS(context.cacheDir),
      gitBinary: context.gitBinary,
    })
  const ancestor = async (commit: string, descendant: string): Promise<boolean | null> => {
    const result = await git(["merge-base", "--is-ancestor", commit, descendant])
    return result.exitCode === 0 ? true : result.exitCode === 1 ? false : null
  }
  if (candidate === null) {
    // A leased deletion (#39): absence is only consistent with it.
    if (tip === null) return "absent"
  } else if (tip !== null) {
    if (tip === candidate) return "landed"
    const contains = await ancestor(candidate, tip)
    if (contains === null) return "incomplete"
    if (contains) return "landed"
  }
  if (tip === null) {
    return expected === null && confirmed === null ? "atExpected" : "deleted"
  }
  for (const base of [expected, confirmed]) {
    if (base === null || base === tip) continue
    const extends_ = await ancestor(base, tip)
    if (extends_ === null) return "incomplete"
    if (!extends_) return "rewritten"
  }
  if (tip === expected) return "atExpected"
  // Append-only past the lease without the candidate: the walk down to the
  // expected revision must be complete in the cache.
  const walk = await git([
    "rev-list",
    "--count",
    tip,
    ...(expected === null ? [] : [`^${expected}`]),
    "--",
  ])
  return walk.exitCode === 0 ? "excluded" : "incomplete"
}

/** The group decision from per-participant evidence (see `resolveGroupPublication`). */
function decide(
  group: NativeGitPendingGroupPublication,
  participants: readonly NativeGitGroupParticipantEvidence[],
): GroupEvidence {
  if (group.participants.some((entry) => entry.operation !== undefined)) {
    return decideLifecycle(group, participants)
  }
  const count = (state: NativeGitGroupParticipantEvidence["state"]) =>
    participants.filter((entry) => entry.state === state).length
  const landed = count("landed")
  const summary = participants.map((entry) => `${entry.ref}: ${entry.state}`).join(", ")
  if (landed === participants.length) return { kind: "committed", participants }
  const missing = participants.length - landed - count("unavailable") - count("incomplete")
  if (landed > 0 && missing > 0) {
    return {
      detail: `some candidates are on the remote and others are not (${summary}); one atomic push never applies part of a group, so a ref was rewritten or the transport was not all-or-nothing`,
      kind: "violation",
      participants,
      violation: "mixed",
    }
  }
  const broken = participants.find(
    (entry) => entry.state === "deleted" || entry.state === "rewritten",
  )
  if (broken !== undefined) {
    return {
      detail: `${broken.ref} was ${broken.state} without its candidate (${summary})`,
      kind: "violation",
      participants,
      violation: broken.state as "deleted" | "rewritten",
    }
  }
  if (count("unavailable") > 0) {
    return {
      detail: `some refs could not be observed (${summary})`,
      kind: "unknown",
      participants,
      reason: "remoteUnavailable",
    }
  }
  if (count("incomplete") > 0) {
    return {
      detail: `some refs' history could not be verified completely (${summary})`,
      kind: "unknown",
      participants,
      reason: "historyIncomplete",
    }
  }
  const recorded = recordedViolation(group, participants, summary)
  if (recorded !== null) return recorded
  if (count("atExpected") === participants.length) {
    return {
      detail:
        "every participant ref still holds its expected revision; an earlier push may still land",
      kind: "unknown",
      participants,
      reason: "remoteAtExpected",
    }
  }
  return { kind: "excluded", participants }
}

function recordedViolation(
  group: NativeGitPendingGroupPublication,
  participants: readonly NativeGitGroupParticipantEvidence[],
  summary: string,
): GroupEvidence | null {
  if (group.historyViolation === null) return null
  return {
    detail: `a history violation (${group.historyViolation.kind}) was recorded for this group at ${group.historyViolation.detectedAt} (${summary}); the group stays unresolved until its publication is verified`,
    kind: "violation",
    participants,
    violation: group.historyViolation.kind,
  }
}

/**
 * Whether a participant's candidate is unique to this transaction, so that
 * finding it on the remote attributes the whole group (one atomic push): an
 * ordinary candidate or a move destination's staged candidate carries the
 * group's `GitDB-Transaction` trailer. A deletion has no candidate, and a
 * move without writes recreates the source's own revision at its
 * destination, which anyone could have pushed there (#39).
 */
function attributes(
  entry: GitDbGroupParticipantAttempt,
  participants: readonly GitDbGroupParticipantAttempt[],
): boolean {
  if (entry.candidateRevision === null) return false
  if (entry.operation !== "moveTo") return true
  const source = participants.find(
    (other) => other.operation === "moveFrom" && other.ref === entry.move?.from,
  )
  return source !== undefined && source.expectedRevision !== entry.candidateRevision
}

/**
 * The decision for a group with lifecycle participants (#39), by joint
 * attribution:
 *
 * - committed only when at least one participant's candidate is unique to
 *   this transaction, every such candidate landed, and every other
 *   participant is consistent with the group having landed (deleted sources
 *   absent, a moved revision at or in its destination's history);
 * - a unique candidate landed while another participant is inconsistent
 *   with that, or a candidate-holding ref deleted or rewritten: a history
 *   violation, recorded;
 * - every ref still at its lease (sources at their exact revision,
 *   destinations absent) with no recorded violation: `remoteAtExpected`
 *   (an orphaned push may land; only an explicit retry pushes again);
 * - no unique candidate landed and some ref advanced append-only past its
 *   lease: excluded (decided under the guards), unless a violation was
 *   recorded;
 * - anything else (in particular deleted sources absent with no unique
 *   candidate to prove the group did it): `lifecycleUnattributed`, kept
 *   unresolved. Absence alone never settles a deletion.
 */
function decideLifecycle(
  group: NativeGitPendingGroupPublication,
  participants: readonly NativeGitGroupParticipantEvidence[],
): GroupEvidence {
  const summary = participants.map((entry) => `${entry.ref}: ${entry.state}`).join(", ")
  const consistent = (entry: NativeGitGroupParticipantEvidence) =>
    entry.state === "landed" || (entry.candidateRevision === null && entry.state === "absent")
  const unique = participants.filter((entry) => attributes(entry, group.participants))
  const uniqueLanded = unique.filter((entry) => entry.state === "landed").length
  const count = (state: NativeGitGroupParticipantEvidence["state"]) =>
    participants.filter((entry) => entry.state === state).length
  if (unique.length > 0 && uniqueLanded === unique.length && participants.every(consistent)) {
    return { kind: "committed", participants }
  }
  const inconsistent = participants.filter(
    (entry) => !consistent(entry) && entry.state !== "unavailable" && entry.state !== "incomplete",
  ).length
  if (uniqueLanded > 0 && inconsistent > 0) {
    return {
      detail: `a candidate unique to this transaction is on the remote while another participant is not in the state the group produces (${summary}); one atomic push never applies part of a group, so a ref was rewritten or the transport was not all-or-nothing`,
      kind: "violation",
      participants,
      violation: "mixed",
    }
  }
  // A deleted source that an earlier verified observation found absent and
  // that is present now (at its exact lease or anywhere else) was recreated:
  // the deletion may have landed before it, so neither an exact retry (it
  // would delete the new incarnation) nor an exclusion may be decided.
  const recreated = participants.filter(
    (entry) =>
      entry.candidateRevision === null &&
      entry.state !== "absent" &&
      entry.state !== "unavailable" &&
      entry.state !== "incomplete" &&
      group.observedAbsent.some((recorded) => recorded.ref === entry.ref),
  )
  if (recreated.length > 0) {
    const at = recreated
      .map((entry) => {
        const seen = group.observedAbsent.find((recorded) => recorded.ref === entry.ref)
        const tip = entry.observed.status === "observed" ? entry.observed.revision : null
        return `${entry.ref} (verified absent at ${seen?.observedAt}, now ${tip ?? "(absent)"}${tip === entry.expectedRevision ? ", exactly its lease" : ""})`
      })
      .join(", ")
    return {
      detail: `a deleted source this group's resolution already verified absent is present again: ${at} (${summary}); it is a recreated ref, not the original one at its lease, so the group is never retried or settled by exclusion from it`,
      kind: "violation",
      participants,
      violation: "recreated",
    }
  }
  const broken = participants.find(
    (entry) => entry.state === "deleted" || entry.state === "rewritten",
  )
  if (broken !== undefined) {
    return {
      detail: `${broken.ref} was ${broken.state} without its candidate (${summary})`,
      kind: "violation",
      participants,
      violation: broken.state as "deleted" | "rewritten",
    }
  }
  if (count("unavailable") > 0) {
    return {
      detail: `some refs could not be observed (${summary})`,
      kind: "unknown",
      participants,
      reason: "remoteUnavailable",
    }
  }
  if (count("incomplete") > 0) {
    return {
      detail: `some refs' history could not be verified completely (${summary})`,
      kind: "unknown",
      participants,
      reason: "historyIncomplete",
    }
  }
  const recorded = recordedViolation(group, participants, summary)
  if (recorded !== null) return recorded
  if (count("atExpected") === participants.length) {
    return {
      detail:
        "every participant ref still holds its expected revision (every deleted source at its exact lease, every destination absent); an earlier push may still land",
      kind: "unknown",
      participants,
      reason: "remoteAtExpected",
    }
  }
  if (uniqueLanded === 0 && count("excluded") > 0) {
    return { kind: "excluded", participants }
  }
  return {
    detail: `the observed refs (${summary}) are consistent with this group having landed or with other writers' changes, but no participant holds a candidate unique to this transaction that proves it (a deletion's absence, or a move without writes whose revision anyone could have pushed, is never attributed to the group); it stays unresolved and nothing is retried automatically`,
    kind: "unknown",
    participants,
    reason: "lifecycleUnattributed",
  }
}

/** The resolution for observed evidence; an exclusion only from `decideObserved` under the guards. */
async function conclude(
  context: Context,
  group: NativeGitPendingGroupPublication,
  found: GroupEvidence,
  retried: boolean,
): Promise<NativeGitGroupResolution> {
  const observedMap = (participants: readonly NativeGitGroupParticipantEvidence[]) =>
    Object.fromEntries(
      participants.flatMap((entry) =>
        entry.observed.status === "observed" ? [[entry.ref, entry.observed.revision]] : [],
      ),
    ) as Record<string, string | null>
  switch (found.kind) {
    case "committed":
      return await context.journal.settle(group, {
        evidence: "remoteHistory",
        observed: observedMap(found.participants),
      })
    case "excluded":
      throw new GitDbStorageError(
        `cross-database transaction ${group.transactionId} was not settled by exclusion outside its participants' publication guards`,
      )
    case "unknown":
      return {
        detail: found.detail,
        group,
        participants: found.participants,
        reason: found.reason,
        retried,
        status: "unknown",
      }
    case "violation": {
      const violation = (await context.journal.recordViolation(group, {
        detail: found.detail,
        kind: found.violation,
        observed: observedMap(found.participants),
      })) ??
        group.historyViolation ?? {
          detail: found.detail,
          detectedAt: new Date().toISOString(),
          kind: found.violation,
          observed: observedMap(found.participants),
        }
      return {
        detail: found.detail,
        group: { ...group, historyViolation: violation },
        participants: found.participants,
        status: "historyViolation",
        violation,
      }
    }
  }
}

/**
 * Observes again under the guards and decides, settling an exclusion only
 * if no violation was recorded meanwhile (checked in the outcome's ref
 * transaction).
 */
async function decideObserved(
  context: Context,
  group: NativeGitPendingGroupPublication,
  retried: boolean,
): Promise<NativeGitGroupResolution> {
  const found = await observe(context, group)
  if (found.kind !== "excluded") return await conclude(context, group, found, retried)
  try {
    return await context.journal.settle(group, {
      evidence: "excluded",
      observed: Object.fromEntries(
        found.participants.flatMap((entry) =>
          entry.observed.status === "observed" ? [[entry.ref, entry.observed.revision]] : [],
        ),
      ),
    })
  } catch (error: unknown) {
    if (!(error instanceof NativeGitGroupExclusionRefusedError)) throw error
    return {
      detail: `no candidate is on the remote, but a history violation (${error.violation.kind}) was recorded meanwhile; it cannot be settled by exclusion`,
      group: { ...group, historyViolation: error.violation },
      participants: found.participants,
      status: "historyViolation",
      violation: error.violation,
    }
  }
}

/** The exact group retry, under the guards (see `resolveGroupPublication`). */
async function retry(
  context: Context,
  group: NativeGitPendingGroupPublication,
): Promise<NativeGitGroupResolution> {
  const found = await observe(context, group)
  if (found.kind !== "unknown" || found.reason !== "remoteAtExpected") {
    // Anything but every ref verified at its lease is never retried.
    return found.kind === "excluded"
      ? await decideObserved(context, group, false)
      : await conclude(context, group, found, false)
  }
  // A lifecycle retry deletes or creates refs again: every authority of the
  // cache must be ready for them, as for the first push (#39). Nothing is
  // pushed otherwise; the group stays unresolved.
  for (const participant of group.participants) {
    if (participant.operation === undefined) continue
    await assertLifecycleRefReady(
      context,
      participant.ref,
      `the retry of cross-database transaction ${group.transactionId} was not pushed; the group stays unresolved`,
    )
  }
  // Certified again at the send boundary, after the observation: never a
  // transport captured before it. The push goes to the physical location.
  const certified = await transportOf(context, group)
  if (!("transport" in certified)) {
    return {
      detail: certified.detail,
      group,
      participants: found.participants,
      reason: certified.reason,
      retried: false,
      status: "unknown",
    }
  }
  if (certified.physical.kind === "github") {
    // A GitHub retry is fenced like the first push, and is not sent while a
    // ref it creates collides with an advertised ref (GitHub would refuse
    // it, and its refusal never settles anything).
    try {
      await assertNoGitHubCollisions(
        context,
        certified.physical,
        group.participants,
        group.transactionId,
      )
    } catch (error: unknown) {
      if (
        !(
          error instanceof GitDbGroupTransportUnsupportedError || error instanceof GitDbStorageError
        )
      ) {
        throw error
      }
      return {
        detail: `the retry was not pushed: ${error.message}; remove the colliding ref, then resolve again with retry`,
        group,
        participants: found.participants,
        reason: "remoteAtExpected",
        retried: false,
        status: "unknown",
      }
    }
  }
  const pushed = await pushGroup(
    { cacheDir: context.cacheDir, gitBinary: context.gitBinary },
    certified.physical,
    group.participants,
  )
  switch (pushed.kind) {
    case "acknowledged": {
      // The acknowledgement is attributed to the recorded repository only if
      // it still is the one at the physical location and holds every
      // candidate (read directly, no network operation); otherwise nothing
      // is settled and nothing is pushed again.
      const unattributed = await acknowledgementUnattributed(context, group, certified.physical)
      if (unattributed !== null) {
        return {
          detail: `the retried group push was acknowledged, but ${unattributed}; the group stays unresolved`,
          group,
          participants: found.participants,
          reason: "repositoryChanged",
          retried: true,
          status: "unknown",
        }
      }
      return await context.journal.settle(group, {
        evidence: "acknowledgement",
        observed: Object.fromEntries(
          group.participants.map((entry) => [entry.ref, entry.candidateRevision]),
        ),
      })
    }
    case "conflict":
      // A stale lease settles nothing by itself: observe and classify again,
      // still under the guards, without another push.
      return await decideObserved(context, group, true)
    case "rejected":
    case "unknown":
      return {
        detail: `the retried group push ${pushed.kind === "rejected" ? "was refused" : "has no definite outcome"} (${
          pushed.kind === "rejected"
            ? Object.entries(pushed.reasons)
                .map(([ref, reason]) => `${ref}: ${reason}`)
                .join("; ")
            : pushed.detail
        }); an earlier push may still land, so the group stays unresolved`,
        group,
        participants: found.participants,
        reason: pushed.kind === "rejected" ? "retryRejected" : "retryUncertain",
        retried: true,
        status: "unknown",
      }
  }
}

/**
 * Why an acknowledged retry cannot be attributed to the recorded repository,
 * or `null`: the physical location must still be the recorded repository,
 * unrewritten, and hold every candidate as its tip or in its history
 * (original objects only). Local only.
 */
async function acknowledgementUnattributed(
  context: Context,
  group: NativeGitPendingGroupPublication,
  physical: NativeGitCertifiedTransport,
): Promise<string | null> {
  const recorded = group.endpoint
  if (physical.kind === "github" || "kind" in recorded) {
    // `pushGroup` acknowledged a GitHub retry only after its exact read-back
    // of the canonical endpoint agreed; the remote must still be it.
    if (!("kind" in recorded) || physical.kind !== "github") {
      return "the recorded repository and the retried transport are not both GitHub"
    }
    return (await reachesGitHubEndpoint(context, recorded.url))
      ? null
      : "the remote was re-pointed or rewritten during the push"
  }
  if (!(await stillReaches({ ...context, remote: physical.endpoint }, physical))) {
    return "the recorded repository was replaced, moved or rewritten during the push"
  }
  const direct = await readRefsAt(
    context,
    recorded.path,
    group.participants.map((entry) => entry.ref),
  )
  if (direct === undefined) return "the recorded repository's refs cannot be read at its real path"
  for (const participant of group.participants) {
    const tip = direct.get(participant.ref) ?? null
    const candidate = participant.candidateRevision
    // A deletion (#39) is applied when its ref is absent right after the
    // acknowledged push of this retry, read directly at the physical path.
    const contains =
      candidate === null
        ? tip === null
        : tip !== null && (await containsAt(context, recorded.path, candidate, tip))
    if (!contains) {
      return `the recorded repository holds ${participant.ref} at ${tip ?? "(absent)"}, without its candidate`
    }
  }
  return null
}

/**
 * Runs `decide` holding every participant's same-cache publication guard
 * and publication fence (in group order, the order every publisher uses), with the group as
 * re-read under them. When another resolver or publisher finished it first,
 * its recorded outcome is returned instead.
 */
async function underGuards(
  context: Context,
  group: NativeGitPendingGroupPublication,
  decideLocked: (current: NativeGitPendingGroupPublication) => Promise<NativeGitGroupResolution>,
): Promise<NativeGitGroupResolution> {
  const locks: RefLock[] = []
  let decided: NativeGitGroupResolution | undefined
  try {
    for (const participant of group.participants) {
      locks.push(await lockGuard(context, groupGuardRef(group.remoteKey, participant.ref)))
      // And the ref's spelling-independent fence (after its guard, as every
      // publisher takes them), so no writer through another remote spelling
      // of this cache pushes the ref while the group is decided or retried.
      locks.push(
        await acquireGroupFence(context, participant.ref, context.lockTimeouts.groupFenceMs),
      )
    }
    // A lifecycle group (#39) may be retried here: its deleted and created
    // refs' lifecycle fences keep local-first commits of them (through any
    // remote spelling of this cache) from landing meanwhile.
    for (const participant of group.participants) {
      if (participant.operation === undefined) continue
      locks.push(
        await acquireLifecycleFence(
          context,
          participant.ref,
          context.lockTimeouts.lifecycleFenceMs,
        ),
      )
    }
    const current = await context.journal.read(group.transactionId)
    if (current?.recordId === group.recordId && current.outcome === null) {
      decided = await decideLocked(current)
    }
  } finally {
    for (const lock of locks.reverse()) await lock.release().catch(() => undefined)
  }
  if (decided !== undefined) return decided
  return await resolveGroupPublication({
    cacheDir: context.cacheDir,
    gitBinary: context.gitBinary,
    lockTimeouts: context.lockTimeouts,
    remote: context.remote,
    transactionId: group.transactionId,
    ...(context.githubAtomicRefPrefix === null
      ? {}
      : { githubAtomicRefPrefix: context.githubAtomicRefPrefix }),
  })
}

/** Locks a guard ref at its current value (it may move between the read and the lock: read again). */
async function lockGuard(context: Context, ref: string): Promise<RefLock> {
  const git = (args: readonly string[]) =>
    runGitAllowFailure(["--git-dir", context.cacheDir, ...args], { gitBinary: context.gitBinary })
  const deadline = Date.now() + context.lockTimeouts.recoveryGuardMs
  for (;;) {
    const expected = await readCommitRef(git, ref)
    try {
      return await lockRefAt(
        { args: ["--git-dir", context.cacheDir], gitBinary: context.gitBinary },
        { expected, ref, timeoutMs: Math.max(0, deadline - Date.now()) },
      )
    } catch (error: unknown) {
      const remaining = deadline - Date.now()
      if (!(error instanceof NativeGitLocalRefConflictError) || remaining <= 0) {
        throw new GitDbStorageError(
          `native Git could not acquire the publication guard ${ref} to resolve a cross-database group; nothing was decided: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        )
      }
      // The guard moved (a local-first commit) or is held: read and lock again
      // within what remains of the configured wait.
      await new Promise((resolve) => setTimeout(resolve, Math.min(20, remaining)))
    }
  }
}
