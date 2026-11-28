// Pure helpers for the REST vs native comparison (#7). No network, no build.
import { summarize } from "../baseline/stats.mjs"

// Splits one open or write sample into transport time, other store time and
// engine time. REST transport = summed request durations (all requests are
// sequential); native transport = summed network Git commands (fetch, push), and
// local Git plumbing (cat-file, ls-tree, hash-object, ...) is reported apart.
export function timeSplit(sample) {
  const storeMs = (sample.storeCalls ?? []).reduce((sum, call) => sum + call.ms, 0)
  let networkMs = 0
  let localGitMs = 0
  if (sample.http != null) {
    networkMs = (sample.requests ?? []).reduce((sum, event) => sum + event.ms, 0)
  } else if (sample.git != null) {
    networkMs = sample.git.networkMs
    localGitMs = sample.git.localMs
  }
  return {
    engineMs: Math.max(0, sample.ms - storeMs),
    localGitMs,
    networkMs,
    storeOtherMs: Math.max(0, storeMs - networkMs - localGitMs),
    storeMs,
    totalMs: sample.ms,
  }
}

// Per store method: how long the method took and how much of it was transport.
export function methodSplit(sample) {
  const out = {}
  for (const call of sample.storeCalls ?? []) {
    const bucket = out[call.method] ?? { calls: 0, localGitMs: 0, ms: 0, networkMs: 0 }
    bucket.calls += 1
    bucket.ms += call.ms
    out[call.method] = bucket
  }
  const events = sample.requests ?? sample.gitCommands ?? []
  const network = sample.http != null ? null : new Set(["fetch", "push", "ls-remote", "clone"])
  for (const event of events) {
    const bucket = out[event.storeMethod ?? "(none)"]
    if (bucket === undefined) continue
    if (network === null || network.has(event.command)) bucket.networkMs += event.ms
    else bucket.localGitMs += event.ms
  }
  return out
}

// Publication counts for one write sample, whichever transport issued it.
export function publications(sample) {
  const transport = sample.http ?? sample.git ?? null
  return {
    publicationCalls: transport?.publicationCalls ?? null,
    refAdvances: transport?.refAdvances ?? null,
    snapshotWrites: sample.storeSummary?.writeVisibleSnapshot?.count ?? 0,
  }
}

// Relative speed is only claimed when both sides completed at least one sample.
// Paired ratios use samples with the same index (interleaved, same workload).
export function relativeSpeed(restMs, nativeMs) {
  if (restMs.length === 0 || nativeMs.length === 0) {
    return {
      claim: null,
      reason:
        restMs.length === 0 && nativeMs.length === 0
          ? "neither store completed this workload"
          : `${restMs.length === 0 ? "REST" : "native"} store did not complete this workload`,
    }
  }
  const rest = summarize(restMs)
  const native = summarize(nativeMs)
  const pairs = Math.min(restMs.length, nativeMs.length)
  const ratios = []
  for (let index = 0; index < pairs; index += 1) {
    if (nativeMs[index] > 0) ratios.push(restMs[index] / nativeMs[index])
  }
  return {
    claim: "measured",
    medianRatio: native.median > 0 ? rest.median / native.median : null,
    pairedRatio: summarize(ratios),
  }
}

// Compares instrumented confirmed publications with the commits the remote ref
// actually gained since the fixture commit.
export function auditPublications({ instrumentedRefAdvances, remoteCommits }) {
  return {
    instrumentedRefAdvances,
    matches: instrumentedRefAdvances === remoteCommits,
    remoteCommits,
  }
}

// Interleaving order for paired sample `index`: alternate which side goes first.
export function pairOrder(index) {
  return index % 2 === 0 ? ["rest", "native"] : ["native", "rest"]
}
