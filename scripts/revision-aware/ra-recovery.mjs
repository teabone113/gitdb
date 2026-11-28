// Attribution of uncertain and pending publication outcomes in the
// coordination workload (#13 review). No build, no network of its own: it
// only calls the store methods it is given, so the focused harness tests
// drive it with fakes.
//
// Two different errors reach a worker, and only one of them is its own:
//
// - `GitDbPublicationUncertainError` on the worker's own write: its candidate
//   (`candidateRevision`) may or may not be on the remote. The worker resolves
//   exactly that attempt by its attempt ID and attributes the write to itself
//   only when the terminal outcome names that attempt and that candidate.
// - `GitDbPublicationPendingError` (on a write or a refresh): the call was
//   refused before anything was staged or published, because SOME attempt is
//   pending for the cache authority (`attemptId`). On a shared cache that is
//   usually another process's in-flight publication. The worker may help
//   resolve it by that ID, but never counts its outcome as its own claim or
//   completion, unless the ID is one of its own earlier unresolved attempts.
//
// A resolution never retries a push (`retry` is never passed).

export const RESOLVE_ATTEMPTS = 5

const TERMINAL = new Set(["committed", "notCommitted"])

function summarizeResolution(result) {
  if (result === null || typeof result !== "object") return { status: String(result) }
  const out = { status: result.status }
  for (const key of ["attemptId", "candidateRevision", "evidence", "reason", "kind"]) {
    if (result[key] !== undefined) out[key] = result[key]
  }
  if (result.attempt?.attemptId !== undefined) out.attemptId = result.attempt.attemptId
  return out
}

function errorSummary(error) {
  return error instanceof Error
    ? { message: error.message.slice(0, 300), name: error.name }
    : { message: String(error).slice(0, 300), name: "Error" }
}

/**
 * Finds the attempt ID of this worker's own uncertain write from its exact
 * candidate: the cache's pending attempt only if it carries exactly that
 * candidate (another process may have settled ours and recorded its own
 * since), otherwise the candidate's `GitDB-Attempt:` trailer via `attemptIdOf`.
 */
export async function ownAttemptId({ store, candidate, attemptIdOf }) {
  const pending = await store.readPendingPublication()
  if (pending !== null && pending.candidateRevision === candidate) return pending.attemptId
  return await attemptIdOf(candidate)
}

/**
 * Resolves this worker's own attempt `attemptId` (candidate `candidate`) at
 * most `attempts` times, pausing between non-terminal results. Returns
 * `resolution`: `committed` or `notCommitted` only when the terminal outcome
 * names exactly this attempt and candidate; otherwise `unresolved`.
 */
export async function resolveOwnAttempt({
  store,
  attemptId,
  candidate,
  attempts = RESOLVE_ATTEMPTS,
  pause = defaultPause,
}) {
  const resolutions = []
  for (let index = 0; index < attempts; index += 1) {
    if (index > 0) await pause(index)
    let result
    try {
      result = await store.resolvePendingPublication({ attemptId })
    } catch (error) {
      resolutions.push({ error: errorSummary(error) })
      continue
    }
    resolutions.push(summarizeResolution(result))
    if (TERMINAL.has(result.status)) {
      if (result.attemptId === attemptId && result.candidateRevision === candidate) {
        return { attemptId, candidate, resolution: result.status, resolutions }
      }
      return {
        attemptId,
        candidate,
        reason: "the terminal outcome names another attempt or candidate",
        resolution: "unresolved",
        resolutions,
      }
    }
    if (result.status === "none" || result.status === "notFound") {
      return { attemptId, candidate, reason: result.status, resolution: "unresolved", resolutions }
    }
    // `unknown` or `historyViolation`: still pending; observe again later.
  }
  return {
    attemptId,
    candidate,
    reason: `no terminal outcome after ${attempts} resolution(s)`,
    resolution: "unresolved",
    resolutions,
  }
}

/** Attributes this worker's own `GitDbPublicationUncertainError` (exact attempt and candidate). */
export async function attributeOwnUncertain({ store, error, attemptIdOf, attempts, pause }) {
  const candidate = error?.candidateRevision ?? null
  if (typeof candidate !== "string") {
    return { attemptId: null, candidate: null, reason: "no candidate", resolution: "unresolved" }
  }
  let attemptId
  try {
    attemptId = await ownAttemptId({ attemptIdOf, candidate, store })
  } catch (caught) {
    return {
      attemptId: null,
      candidate,
      error: errorSummary(caught),
      reason: "the attempt ID could not be read",
      resolution: "unresolved",
    }
  }
  if (typeof attemptId !== "string") {
    return { attemptId: null, candidate, reason: "no attempt ID", resolution: "unresolved" }
  }
  return await resolveOwnAttempt({ attemptId, attempts, candidate, pause, store })
}

/**
 * Handles a `GitDbPublicationPendingError`: the refused call published
 * nothing. When the pending attempt is one of `own` (this worker's earlier
 * unresolved attempts, by attempt ID) it is resolved and attributed as its
 * own; otherwise it is resolved once to help, with `own: false` and no
 * attribution, whatever its outcome.
 */
export async function handlePending({ store, error, own, attempts, pause }) {
  const attemptId = error?.attemptId
  if (typeof attemptId !== "string") {
    return { attemptId: null, own: false, resolution: null }
  }
  const mine = own.get(attemptId)
  if (mine !== undefined) {
    return {
      own: true,
      ...mine,
      ...(await resolveOwnAttempt({
        attemptId,
        attempts,
        candidate: mine.candidate,
        pause,
        store,
      })),
    }
  }
  try {
    const result = await store.resolvePendingPublication({ attemptId })
    return { attemptId, own: false, resolution: summarizeResolution(result) }
  } catch (caught) {
    return { attemptId, error: errorSummary(caught), own: false, resolution: null }
  }
}

function defaultPause(index) {
  return new Promise((resolve) => setTimeout(resolve, Math.min(250 * 2 ** (index - 1), 2000)))
}
