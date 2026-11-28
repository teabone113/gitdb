// Turns raw baseline evidence into Markdown tables.
//
//   node scripts/baseline/summarize.mjs --in evidence/baseline --out docs/baseline/RESULTS.md
import { readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { summarize } from "./stats.mjs"

export function workloadRows(evidence) {
  const rows = []
  const workloads = evidence.workloads ?? {}
  const openKinds = [
    ["coldOpen", "cold open (fresh process)"],
    ["warmReopen", "warm reopen (same process)"],
    ["replayOpen", "replay open (snapshot bypassed)"],
    ["postWriteReopen", "post-write reopen + verify"],
  ]
  for (const [key, label] of openKinds) {
    const workload = workloads[key]
    if (workload === undefined) continue
    if (workload.error !== undefined) {
      rows.push({ error: workload.error, label, mutations: "" })
      continue
    }
    const ok = workload.samples.filter((sample) => sample.ok !== false)
    const failed = workload.samples.find((sample) => sample.ok === false)
    rows.push(sampleRow(label, "", ok, failed?.error))
  }
  const hot = workloads.hotQueries?.queries ?? {}
  for (const [key, query] of Object.entries(hot)) {
    rows.push({
      ...timingStats(query.timingsMs),
      label: `hot query: ${key}`,
      mutations: "",
      network: {
        publicationCalls: 0,
        refAdvances: 0,
        requestBytes: 0,
        requests: query.http?.requests ?? null,
        responseBytes: 0,
      },
      resultRows: query.resultRows,
    })
  }
  const writes = workloads.writes
  if (writes?.error !== undefined) {
    rows.push({ error: writes.error, label: "writes", mutations: "" })
  } else if (writes !== undefined) {
    for (const mutations of [...new Set(writes.samples.map((sample) => sample.mutations))]) {
      const group = writes.samples.filter((sample) => sample.mutations === mutations)
      const ok = group.filter((sample) => sample.error === null)
      const failed = group.find((sample) => sample.error !== null)
      const label = mutations === 1 ? "single write (db.execute)" : "batched write (db.transaction)"
      const row = sampleRow(label, mutations, ok, failed?.error)
      row.snapshotErrors = group.filter((sample) => sample.snapshotError !== null).length
      row.failures = group.length - ok.length
      rows.push(row)
    }
  }
  return rows
}

function sampleRow(label, mutations, samples, error) {
  const http = samples
    .map((sample) => sample.http)
    .filter((value) => value !== null && value !== undefined)
  const median = (pick) => (http.length === 0 ? null : summarize(http.map(pick)).median)
  return {
    ...timingStats(samples.map((sample) => sample.ms)),
    error,
    label,
    mutations,
    network:
      http.length === 0
        ? null
        : {
            publicationCalls: median((value) => value.publicationCalls),
            refAdvances: median((value) => value.refAdvances),
            requestBytes: median((value) => value.requestBytes),
            requests: median((value) => value.requests),
            responseBytes: median((value) => value.responseBytes),
          },
  }
}

function timingStats(values) {
  const stats = summarize(values)
  return { max: stats.max, median: stats.median, min: stats.min, n: stats.n, p95: stats.p95 }
}

export function formatMs(value) {
  if (value === null || value === undefined) return "—"
  if (value < 1) return value.toFixed(4)
  if (value < 100) return value.toFixed(2)
  return value.toFixed(0)
}

function formatBytes(value) {
  if (value === null || value === undefined) return "—"
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(2)} MiB`
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KiB`
  return `${value} B`
}

export function formatEvidence(evidence, fileName) {
  const { fixture, run, remote } = evidence
  const location =
    remote === undefined
      ? "local filesystem copy (reference only, not the REST baseline)"
      : `${remote.fullName}@${remote.branch} (private=${remote.private}, fixture ${remote.refSha})`
  const lines = [
    `### ${run.target} · ${fixture.id} · ${fixture.rows.toLocaleString("en-US")} rows · ${fixture.commits.toLocaleString("en-US")} commits`,
    "",
    `- Raw: [\`${fileName}\`](../../evidence/baseline/${fileName})`,
    `- Store location: ${location}`,
    `- Run ${run.runId}, ${run.startedAt} → ${run.finishedAt ?? "unfinished"}; snapshot policy \`${JSON.stringify(run.snapshotPolicy)}\``,
    "",
    "| Workload | Mutations/txn | n | Median ms | p95 ms | Min ms | Max ms | Requests | Publication calls | Ref advances | Request bytes | Response bytes |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ]
  const notes = []
  for (const row of workloadRows(evidence)) {
    if (row.n === undefined || row.n === 0) {
      lines.push(`| ${row.label} | ${row.mutations} | 0 | failed | | | | | | | | |`)
      if (row.error !== undefined) notes.push(`- ${row.label}: ${row.error}`)
      continue
    }
    const network = row.network
    lines.push(
      [
        row.label,
        row.mutations,
        row.n,
        formatMs(row.median),
        formatMs(row.p95),
        formatMs(row.min),
        formatMs(row.max),
        network?.requests ?? "n/a",
        network?.publicationCalls ?? "n/a",
        network?.refAdvances ?? "n/a",
        network === null ? "n/a" : formatBytes(network.requestBytes),
        network === null ? "n/a" : formatBytes(network.responseBytes),
      ]
        .join(" | ")
        .replace(/^/, "| ")
        .concat(" |"),
    )
    if (row.error !== undefined && row.error !== null) notes.push(`- ${row.label}: ${row.error}`)
    if (row.failures > 0)
      notes.push(`- ${row.label} (${row.mutations}): ${row.failures} failed samples`)
    if (row.snapshotErrors > 0) {
      notes.push(
        `- ${row.label} (${row.mutations}): ${row.snapshotErrors} best-effort snapshot write errors`,
      )
    }
  }
  const verification = evidence.workloads?.postWriteReopen?.verification
  if (verification !== undefined) {
    notes.push(
      `- Post-write verification: ${verification.checkedRows} updated rows checked after reopen, ${verification.mismatches.length} mismatches.`,
    )
  }
  if (notes.length > 0) lines.push("", ...notes)
  lines.push("")
  return lines.join("\n")
}

async function main() {
  const argv = process.argv.slice(2)
  const option = (name) => {
    const index = argv.indexOf(name)
    return index === -1 ? null : (argv[index + 1] ?? null)
  }
  const inDir = option("--in") ?? "evidence/baseline"
  const out = option("--out")
  const files = (await readdir(inDir)).filter((name) => name.endsWith(".json")).sort()
  const sections = [
    "# Baseline results (generated)",
    "",
    "Generated by `node scripts/baseline/summarize.mjs` from the raw JSON in `evidence/baseline/`.",
    "Median and p95 use all successful samples (p95 is nearest-rank, so with n < 20 it equals the max).",
    "Requests, publication calls, ref advances and bytes are per-sample medians. Bytes are decoded",
    "HTTP body bytes measured at `fetch`; TLS, headers and compression are excluded.",
    "",
  ]
  for (const name of files) {
    const evidence = JSON.parse(await readFile(join(inDir, name), "utf8"))
    if (evidence.workloads === undefined) continue
    sections.push(formatEvidence(evidence, name))
  }
  const markdown = `${sections.join("\n")}`
  if (out === null) {
    process.stdout.write(markdown)
  } else {
    await writeFile(out, markdown, "utf8")
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main()
}
