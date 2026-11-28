// Turns raw REST vs native comparison evidence into Markdown tables.
//
//   node scripts/compare/summarize-compare.mjs --in evidence/compare --out docs/compare/RESULTS.md
import { readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { summarize } from "../baseline/stats.mjs"
import { publications, relativeSpeed, timeSplit } from "./compare-stats.mjs"

const isOk = (sample) => sample !== undefined && sample.ok !== false && sample.error == null

function transport(sample) {
  if (sample.http != null) {
    return {
      decodedDown: sample.http.responseBytes,
      decodedUp: sample.http.requestBytes,
      localGit: null,
      network: sample.http.requests,
      publicationCalls: sample.http.publicationCalls,
      refAdvances: sample.http.refAdvances,
    }
  }
  if (sample.git != null) {
    return {
      decodedDown: null,
      decodedUp: null,
      localGit: sample.git.commands - sample.git.networkCommands,
      network: sample.git.networkCommands,
      publicationCalls: sample.git.publicationCalls,
      refAdvances: sample.git.refAdvances,
    }
  }
  return {}
}

function medianOf(values) {
  const present = values.filter((value) => typeof value === "number")
  return present.length === 0 ? null : summarize(present).median
}

function rangeOf(values) {
  const present = values.filter((value) => typeof value === "number")
  if (present.length === 0) return null
  const min = Math.min(...present)
  const max = Math.max(...present)
  return min === max ? `${min}` : `${min}–${max}`
}

// One row per store for a list of open/write samples.
export function sampleStats(samples) {
  const ok = samples.filter(isOk)
  const timing = summarize(ok.map((sample) => sample.ms))
  const t = ok.map(transport)
  const split = ok.map(timeSplit)
  return {
    ...timing,
    attempted: samples.length,
    decodedDown: medianOf(t.map((x) => x.decodedDown)),
    decodedUp: medianOf(t.map((x) => x.decodedUp)),
    engineMs: medianOf(split.map((x) => x.engineMs)),
    error: samples.find((sample) => !isOk(sample))?.error ?? null,
    localGit: rangeOf(t.map((x) => x.localGit)),
    localGitMs: medianOf(split.map((x) => x.localGitMs)),
    network: rangeOf(t.map((x) => x.network)),
    networkMs: medianOf(split.map((x) => x.networkMs)),
    publicationCalls: rangeOf(t.map((x) => x.publicationCalls)),
    refAdvances: rangeOf(t.map((x) => x.refAdvances)),
    snapshotErrors: samples.filter((sample) => sample.snapshotError != null).length,
    snapshotWrites: rangeOf(ok.map((sample) => publications(sample).snapshotWrites)),
    storeOtherMs: medianOf(split.map((x) => x.storeOtherMs)),
  }
}

export function workloadGroups(evidence) {
  const groups = []
  const sides = evidence.sides
  const add = (label, pick) => {
    const rest = pick(sides.rest)
    const native = pick(sides.native)
    if (rest === undefined && native === undefined) return
    groups.push({ label, native: native ?? [], rest: rest ?? [] })
  }
  add("cold open (new process; native: empty cache)", (side) => side.coldOpen?.samples)
  add("warm reopen (same process, ref unchanged)", (side) => side.warmReopen?.samples)
  add("replay open (snapshot bypassed)", (side) => side.replayOpen?.samples)
  for (const mutations of [1, 10, 100]) {
    add(
      mutations === 1 ? "single write (1 mutation)" : `batched write (${mutations} mutations)`,
      (side) => side.writes?.samples?.filter((sample) => sample.mutations === mutations),
    )
  }
  add("ref-advancing write (1 mutation)", (side) =>
    side.advanceReopen?.samples?.map((sample) => sample.advance),
  )
  add("warm reopen after ref advance", (side) =>
    side.advanceReopen?.samples?.map((sample) => sample.reopen),
  )
  add("post-write reopen", (side) => side.postWriteReopen?.samples)
  return groups
}

const fmt = (value, digits = 0) =>
  value === null || value === undefined
    ? "—"
    : typeof value === "number"
      ? value.toLocaleString("en-US", {
          maximumFractionDigits: digits,
          minimumFractionDigits: digits,
        })
      : String(value)

const kib = (bytes) => (bytes === null ? "—" : `${fmt(bytes / 1024, 1)} KiB`)

function speedCell(rest, native) {
  const speed = relativeSpeed(
    rest.filter(isOk).map((sample) => sample.ms),
    native.filter(isOk).map((sample) => sample.ms),
  )
  if (speed.claim === null) return `no claim: ${speed.reason}`
  return `${fmt(speed.medianRatio, 2)}× (paired median ${fmt(speed.pairedRatio.median, 2)}×, n=${speed.pairedRatio.n})`
}

export function profileMarkdown(evidence) {
  const fixture = evidence.fixture
  const lines = []
  lines.push(`## ${fixture.id}: ${fmt(fixture.rows)} rows, ${fmt(fixture.commits)} commits`)
  lines.push("")
  lines.push(
    `Run \`${evidence.run.runId}\`, ${evidence.run.startedAt} → ${evidence.run.finishedAt}. Fixture commit \`${evidence.equality.fixtureCommit}\` (${fixture.source}), manifest sequence ${evidence.equality.history.manifestSequence}, ${evidence.equality.history.commits} commits. Refs \`${evidence.remote.branches.rest}\` and \`${evidence.remote.branches.native}\` both created at that commit.`,
  )
  lines.push("")
  lines.push(
    "| Workload | Store | ok/n | Median ms | p95 ms | Min–max ms | Network ops | Local git cmds | Publications (calls / confirmed) | Snapshot writes | REST decoded down / up | REST ÷ native median |",
  )
  lines.push("| --- | --- | ---: | ---: | ---: | --- | ---: | ---: | --- | ---: | --- | --- |")
  for (const group of workloadGroups(evidence)) {
    for (const side of ["rest", "native"]) {
      const samples = group[side]
      const s = sampleStats(samples)
      const errorNote = s.error === null ? "" : ` ⚠ ${s.error.slice(0, 90)}`
      lines.push(
        `| ${side === "rest" ? group.label : ""} | ${side}${errorNote} | ${s.n}/${s.attempted} | ${fmt(s.median)} | ${fmt(s.p95)} | ${s.n === 0 ? "—" : `${fmt(s.min)}–${fmt(s.max)}`} | ${fmt(s.network)} | ${fmt(s.localGit)} | ${s.publicationCalls === null ? "—" : `${s.publicationCalls} / ${s.refAdvances}`} | ${fmt(s.snapshotWrites)}${s.snapshotErrors > 0 ? ` (${s.snapshotErrors} failed)` : ""} | ${side === "rest" && s.decodedDown !== null ? `${kib(s.decodedDown)} / ${kib(s.decodedUp)}` : "—"} | ${side === "rest" ? speedCell(group.rest, group.native) : ""} |`,
      )
    }
  }
  lines.push("")

  lines.push(
    "Time split (medians, ms): network = REST request time or native `git fetch`/`git push`; local git = other native Git processes; store other = decode/encode inside store calls; engine = outside store calls.",
  )
  lines.push("")
  lines.push("| Workload | Store | Total | Network | Local git | Store other | Engine |")
  lines.push("| --- | --- | ---: | ---: | ---: | ---: | ---: |")
  for (const group of workloadGroups(evidence)) {
    let first = true
    for (const side of ["rest", "native"]) {
      const s = sampleStats(group[side])
      if (s.n === 0) continue
      const label = first ? group.label : ""
      first = false
      lines.push(
        `| ${label} | ${side} | ${fmt(s.median)} | ${fmt(s.networkMs)} | ${fmt(s.localGitMs)} | ${fmt(s.storeOtherMs)} | ${fmt(s.engineMs)} |`,
      )
    }
  }
  lines.push("")

  lines.push("Hot queries on an open database (no network on either side):")
  lines.push("")
  lines.push("| Query | Store | n | Median ms | p95 ms | Rows | Network ops |")
  lines.push("| --- | --- | ---: | ---: | ---: | ---: | ---: |")
  for (const [key] of Object.entries(
    evidence.sides.rest.hotQueries?.queries ?? evidence.sides.native.hotQueries?.queries ?? {},
  )) {
    let first = true
    for (const side of ["rest", "native"]) {
      const query = evidence.sides[side].hotQueries?.queries?.[key]
      if (query === undefined) continue
      const label = first ? key : ""
      first = false
      const s = summarize(query.timingsMs)
      const network = query.http?.requests ?? query.git?.networkCommands ?? null
      lines.push(
        `| ${label} | ${side} | ${s.n} | ${fmt(s.median, 4)} | ${fmt(s.p95, 4)} | ${query.resultRows} | ${fmt(network)} |`,
      )
    }
  }
  lines.push("")

  const diag = evidence.sides.native.transferDiagnostics
  if (diag !== undefined && diag.error === undefined) {
    lines.push(
      "Native transfer diagnostics (`transferDiagnostics: true`, pack copied to a temp file; separate from the timed samples above). Pack bytes are the Git pack as transferred; REST bytes above are decoded response bodies, so the two are not the same unit.",
    )
    lines.push("")
    lines.push(
      "| Case | Fetch received objects | Received pack bytes | Cache objects before → after | Open ms (diagnostic) | Fetch ms |",
    )
    lines.push("| --- | ---: | ---: | --- | ---: | ---: |")
    for (const [key, label] of [
      ["coldCache", "cold cache (empty bare cache)"],
      ["warmUnchanged", "warm cache, ref unchanged"],
      ["warmAfterAdvance", "warm cache after 1-mutation ref advance"],
    ]) {
      const entry = diag[key]
      const fetch = entry?.fetches?.[0]
      if (fetch === undefined) continue
      lines.push(
        `| ${label} | ${fmt(fetch.receivedObjects)} | ${kib(fetch.receivedPackBytes)} | ${fmt(fetch.cachedObjectsBefore)} → ${fmt(fetch.cachedObjectsAfter)} | ${fmt(entry.sample.ms)} | ${fmt(entry.sample.git?.byCommand?.fetch?.ms ?? null)} |`,
      )
    }
    lines.push("")
  }

  const fresh = ["rest", "native"].map((side) => {
    const samples = evidence.sides[side].advanceReopen?.samples ?? []
    return `${side} ${samples.filter((sample) => sample.fresh).length}/${samples.length}`
  })
  if (evidence.sides.rest.advanceReopen !== undefined) {
    lines.push(
      `Freshness after ref advance (reopened state holds the just-published revision): ${fresh.join(", ")}.`,
    )
    lines.push("")
  }

  lines.push("| Check | REST | native |")
  lines.push("| --- | --- | --- |")
  const verification = (side) => {
    const v = evidence.sides[side].postWriteReopen?.verification
    return v === undefined
      ? "—"
      : `${v.checkedRows} rows checked, ${v.mismatches.length} mismatches`
  }
  const audit = (side) => {
    const a = evidence.audit?.[side]
    if (a === undefined) return "—"
    if (a.error !== undefined) return `error: ${a.error}`
    return `${a.remoteCommits} commits on ref vs ${a.instrumentedRefAdvances} instrumented confirmed publications (${a.matches ? "match" : "MISMATCH"}); ${a.writeTransactions} write transactions, ${a.writeTransactionsFailed} failed; merges ${a.merges}; REST ref view ${a.restViewMatches ? "matches" : "differs"}`
  }
  lines.push(`| Post-write committed state | ${verification("rest")} | ${verification("native")} |`)
  lines.push(`| Remote publication audit | ${audit("rest")} | ${audit("native")} |`)
  lines.push(
    `| Final ref head | \`${evidence.audit?.rest?.head ?? "—"}\` | \`${evidence.audit?.native?.head ?? "—"}\` |`,
  )
  lines.push("")
  return lines.join("\n")
}

export function overviewMarkdown(all) {
  const lines = []
  lines.push(
    "| Profile | Workload | REST median / p95 ms | Native median / p95 ms | REST ÷ native |",
  )
  lines.push("| --- | --- | --- | --- | --- |")
  for (const evidence of all) {
    for (const group of workloadGroups(evidence)) {
      if (group.label.startsWith("post-write")) continue
      const rest = sampleStats(group.rest)
      const native = sampleStats(group.native)
      const cell = (s) =>
        s.n === 0
          ? `fails${s.error ? ` (${s.error.slice(0, 60)})` : ""}`
          : `${fmt(s.median)} / ${fmt(s.p95)}`
      lines.push(
        `| ${evidence.fixture.id} | ${group.label} | ${cell(rest)} | ${cell(native)} | ${speedCell(group.rest, group.native)} |`,
      )
    }
  }
  return lines.join("\n")
}

async function main() {
  const args = {}
  const argv = process.argv.slice(2)
  for (let index = 0; index + 1 < argv.length; index += 2) {
    args[argv[index].replace(/^--/, "")] = argv[index + 1]
  }
  const dir = args.in ?? "evidence/compare"
  const files = (await readdir(dir)).filter((name) => name.endsWith(".json")).sort()
  const all = []
  for (const file of files) all.push(JSON.parse(await readFile(join(dir, file), "utf8")))
  const env = all[0]?.environment ?? {}
  const out = [
    "# REST vs native Git comparison results (generated)",
    "",
    "Generated by `corepack pnpm benchmark:native-compare:summary` from",
    `[\`evidence/compare/\`](../../evidence/compare/) (${files.length} files). Method and findings: [README.md](README.md).`,
    "",
    `Environment: Node ${env.node}, ${env.git}, ${env.cpu} × ${env.cpuCount}, ${env.platform} ${env.release}, harness commit \`${env.gitHead}\`, production code matches \`${all[0]?.run?.integratedSha}\`: ${env.productionCodeMatchesIntegrated}.`,
    "",
    'p95 is nearest-rank; with fewer than 20 samples it is the worst observed sample. "REST ÷ native" > 1 means native was faster.',
    "",
    "## Overview",
    "",
    overviewMarkdown(all),
    "",
    ...all.map(profileMarkdown),
  ]
  await writeFile(args.out ?? "docs/compare/RESULTS.md", `${out.join("\n").trimEnd()}\n`)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main()
}
