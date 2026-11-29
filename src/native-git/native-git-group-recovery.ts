import { stat } from "node:fs/promises"
import {
  ConfigError,
  type GitDbGroupParticipantAttempt,
  GitDbGroupTransportUnsupportedError,
  type GitDbObservedRevision,
  GitDbStorageError,
} from "../errors.js"
import { runGitAllowFailure } from "./git-cli.js"
import { validateGitBinary, validateRemote } from "./native-git-config.js"
import {
  groupGuardRef,
  NativeGitGroupExclusionRefusedError,
  type NativeGitGroupHistoryViolation,
  NativeGitGroupJournal,
  type NativeGitGroupPublicationOutcome,
  type NativeGitPendingGroupPublication,
} from "./native-git-group-journal.js"
import {
  certifyGroupTransport,
  type NativeGitCertifiedTransport,
  pushGroup,
  samePhysical,
} from "./native-git-group-publication.js"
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

/** How long a resolution waits for the participants' same-cache publication guards. */
const GUARD_TIMEOUT_MS = 60_000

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
    /** The ref was deleted. */
    | "deleted"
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
 *   - every ref at its expected revision: `unknown` (`remoteAtExpected`),
 *     or with `retry: true` the exact group retry (below);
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
  const journal = journalOf({ cacheDir: input.cacheDir, gitBinary })
  const context: Context = { cacheDir: input.cacheDir, gitBinary, journal, remote }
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
  return await conclude(context, group, found, false)
}

type Context = {
  readonly cacheDir: string
  readonly gitBinary: string
  readonly journal: NativeGitGroupJournal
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
      readonly violation: "mixed" | "deleted" | "rewritten"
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
  | { readonly transport: NativeGitCertifiedTransport }
  | { readonly reason: NativeGitGroupUnknownReason; readonly detail: string }
> {
  try {
    const transport = await certifyGroupTransport({
      cacheDir: context.cacheDir,
      gitBinary: context.gitBinary,
      refs: group.participants.map((entry) => entry.ref),
      remote: context.remote,
    })
    if (!samePhysical(transport, group.endpoint)) {
      return {
        detail: `the remote now reaches ${transport.path} (device ${transport.device}, inode ${transport.inode}), not the recorded repository ${group.endpoint.path} (device ${group.endpoint.device}, inode ${group.endpoint.inode}); nothing was fetched`,
        reason: "repositoryChanged",
      }
    }
    return { transport }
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
    remote: certified.transport.endpoint,
  })
  try {
    // The repository must still be the recorded one after the fetch, or
    // nothing observed is attributed to it.
    if (!(await stillPhysical(group))) {
      return {
        detail: "the recorded repository was replaced while it was observed",
        kind: "unknown",
        participants: [],
        reason: "repositoryChanged",
      }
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
    return decide(group, participants)
  } finally {
    await observed.release()
  }
}

async function stillPhysical(group: NativeGitPendingGroupPublication): Promise<boolean> {
  try {
    const info = await stat(group.endpoint.path, { bigint: true })
    return (
      info.dev.toString() === group.endpoint.device && info.ino.toString() === group.endpoint.inode
    )
  } catch {
    return false
  }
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
  const git = (args: readonly string[]) =>
    runGitAllowFailure(["--git-dir", context.cacheDir, ...args], { gitBinary: context.gitBinary })
  const ancestor = async (commit: string, descendant: string): Promise<boolean | null> => {
    const result = await git(["merge-base", "--is-ancestor", commit, descendant])
    return result.exitCode === 0 ? true : result.exitCode === 1 ? false : null
  }
  if (tip !== null) {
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
  if (count("atExpected") === participants.length) {
    return {
      detail:
        "every participant ref still holds its expected revision; an earlier push may still land",
      kind: "unknown",
      participants,
      reason: "remoteAtExpected",
    }
  }
  if (group.historyViolation !== null) {
    return {
      detail: `no candidate is on the remote (${summary}), but a history violation (${group.historyViolation.kind}) was recorded for this group at ${group.historyViolation.detectedAt}; it cannot be settled by exclusion`,
      kind: "violation",
      participants,
      violation: group.historyViolation.kind,
    }
  }
  return { kind: "excluded", participants }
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
  const certified = await transportOf(context, group)
  if (!("transport" in certified)) {
    return {
      detail: certified.detail,
      group,
      participants: [],
      reason: certified.reason,
      retried: false,
      status: "unknown",
    }
  }
  const found = await observe(context, group)
  if (found.kind !== "unknown" || found.reason !== "remoteAtExpected") {
    // Anything but every ref verified at its lease is never retried.
    return found.kind === "excluded"
      ? await decideObserved(context, group, false)
      : await conclude(context, group, found, false)
  }
  const pushed = await pushGroup(
    { cacheDir: context.cacheDir, gitBinary: context.gitBinary },
    certified.transport,
    group.participants,
  )
  switch (pushed.kind) {
    case "acknowledged":
      return await context.journal.settle(group, {
        evidence: "acknowledgement",
        observed: Object.fromEntries(
          group.participants.map((entry) => [entry.ref, entry.candidateRevision]),
        ),
      })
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
 * Runs `decide` holding every participant's same-cache publication guard
 * (in group order, the order every publisher uses), with the group as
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
    remote: context.remote,
    transactionId: group.transactionId,
  })
}

/** Locks a guard ref at its current value (it may move between the read and the lock: read again). */
async function lockGuard(context: Context, ref: string): Promise<RefLock> {
  const git = (args: readonly string[]) =>
    runGitAllowFailure(["--git-dir", context.cacheDir, ...args], { gitBinary: context.gitBinary })
  const deadline = Date.now() + GUARD_TIMEOUT_MS
  for (;;) {
    const expected = await readCommitRef(git, ref)
    try {
      return await lockRefAt(
        { args: ["--git-dir", context.cacheDir], gitBinary: context.gitBinary },
        { expected, ref, timeoutMs: Math.max(0, deadline - Date.now()) },
      )
    } catch (error: unknown) {
      if (!(error instanceof NativeGitLocalRefConflictError) || Date.now() >= deadline) {
        throw new GitDbStorageError(
          `native Git could not acquire the publication guard ${ref} to resolve a cross-database group; nothing was decided: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        )
      }
      // The guard moved (a local-first commit) or is held: read and lock again.
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
}
