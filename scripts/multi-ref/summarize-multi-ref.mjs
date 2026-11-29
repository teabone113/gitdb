// Renders a bench-multi-ref.mjs evidence file as Markdown tables (#28).
//
//   node scripts/multi-ref/summarize-multi-ref.mjs evidence/multi-ref/<stamp>-local-bench.json
import { readFile } from "node:fs/promises"

const file = process.argv[2]
if (file === undefined) throw new Error("usage: summarize-multi-ref.mjs <evidence.json>")
const evidence = JSON.parse(await readFile(file, "utf8"))
const ms = (value) => (value === null || value === undefined ? "-" : value.toFixed(1))
const kib = (bytes) => (bytes / 1024).toFixed(1)
const lines = []

lines.push(
  "| Refs under prefix | Remote refs | Median / p95 (ms) | First run (ms) | Listings | Advertised refs / bytes | Listed / outside prefix / ignored | Heap delta median (KiB) |",
)
lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |")
for (const d of evidence.results.discovery) {
  lines.push(
    `| ${d.population} | ${d.remoteRefs} | ${ms(d.ms.median)} / ${ms(d.ms.p95)} | ${ms(d.first.ms)} | ${d.network.max} | ${d.advertisement.refs} / ${d.advertisement.bytes} | ${d.listed} / ${d.outsidePrefix} / ${d.ignored} | ${kib(d.heapDeltaBytes.median)} |`,
  )
}
lines.push("")
lines.push(
  "| N | K | Path | Fresh median / p95 (ms) | Warm validated median / p95 (ms) | Cached median / p95 (ms) | Network ops fresh / warm / cached | Fresh ms per ref | Fresh pack bytes / objects | Fetch advertisement refs / bytes | Cache after fresh (objects / KiB) | Unselected tips hydrated |",
)
lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |")
for (const cell of evidence.results.open) {
  for (const path of ["batch", "sequential"]) {
    const s = cell.summary[path]
    const first = cell.samples[0][path]
    const objects = first.fresh.cache.looseObjects + first.fresh.cache.packedObjects
    const hydrated = Math.max(
      ...cell.samples.map((sample) => sample[path].fresh.hydratedUnselectedTips),
    )
    lines.push(
      `| ${cell.population} | ${cell.count} | ${path} | ${ms(s.fresh.ms.median)} / ${ms(s.fresh.ms.p95)} | ${ms(s.warm.ms.median)} / ${ms(s.warm.ms.p95)} | ${ms(s.cached.ms.median)} / ${ms(s.cached.ms.p95)} | ${s.fresh.network.max} / ${s.warm.network.max} / ${s.cached.network.max} | ${ms(s.fresh.msPerRef.median)} | ${first.fresh.pack === null ? "-" : `${first.fresh.pack.bytes} / ${first.fresh.pack.objects}`} | ${path === "batch" ? `${cell.fetchAdvertisement.refs} / ${cell.fetchAdvertisement.bytes}` : "-"} | ${objects} / ${first.fresh.cache.diskKiB} | ${hydrated} |`,
    )
  }
}
lines.push("")
lines.push("| N | K | Speedup fresh | Speedup warm validated | Speedup cached |")
lines.push("| --- | --- | --- | --- | --- |")
for (const cell of evidence.results.open) {
  const x = cell.summary.speedup
  lines.push(
    `| ${cell.population} | ${cell.count} | ${x.fresh.toFixed(2)}× | ${x.warm.toFixed(2)}× | ${x.cached.toFixed(2)}× |`,
  )
}
console.log(lines.join("\n"))

// #33 additions (present only in evidence that records them): confirmed
// selected counts, peak RSS of the benchmark process during each open (Git
// subprocesses excluded), warm cache footprint, and every failed attempt.
if (evidence.results.open.some((cell) => cell.summary.batch.fresh.peakRssBytes !== undefined)) {
  const mib = (bytes) =>
    bytes === null || bytes === undefined ? "-" : (bytes / 1048576).toFixed(1)
  const out = []
  out.push("")
  out.push(
    "| N | K | Path | Confirmed selected / at tip (min, every phase) | Peak RSS fresh / warm / cached, median (MiB) | Peak RSS rise fresh / warm / cached, max (MiB) | Warm cache (objects / KiB) | Failed attempts of the cell (ref opens) |",
  )
  out.push("| --- | --- | --- | --- | --- | --- | --- | --- |")
  for (const cell of evidence.results.open) {
    for (const path of ["batch", "sequential"]) {
      const s = cell.summary[path]
      const phases = ["fresh", "warm", "cached"]
      const confirmed = Math.min(...phases.map((phase) => s[phase].confirmedSelected.min))
      const atTip = Math.min(...phases.map((phase) => s[phase].revisionsMatched.min))
      const warm = cell.samples[0][path].warm.cache
      out.push(
        `| ${cell.population} | ${cell.count} | ${path} | ${confirmed} / ${atTip} | ${phases.map((phase) => mib(s[phase].peakRssBytes.median)).join(" / ")} | ${phases.map((phase) => mib(s[phase].peakRssRiseBytes.max)).join(" / ")} | ${warm === undefined ? "-" : `${warm.looseObjects + warm.packedObjects} / ${warm.diskKiB}`} | ${path === "batch" ? `${cell.failedAttempts?.length ?? 0} (${cell.failedRefOpens ?? 0})` : "(same cell)"} |`,
      )
    }
  }
  const failures = evidence.results.open.flatMap((cell) =>
    (cell.failedAttempts ?? []).flatMap((attempt) =>
      attempt.failures.map((failure) => ({
        cell: `N=${cell.population} K=${cell.count}`,
        label: attempt.label,
        ...failure,
      })),
    ),
  )
  out.push("")
  out.push(
    `Failed selected-ref opens (each recorded; only that measurement repeated): ${failures.length}`,
  )
  const byKind = new Map()
  for (const failure of failures) {
    const kind = /refs\/gitdb\/groups\/blocks\/.*unable to create directory/.test(failure.message)
      ? `${failure.name}: cannot lock ref 'refs/gitdb/groups/blocks/<key>': unable to create directory (F1)`
      : `${failure.name}: ${failure.message.slice(0, 160)}`
    byKind.set(kind, (byKind.get(kind) ?? 0) + 1)
  }
  for (const [kind, count] of byKind) out.push(`- ${count} × ${kind}`)
  console.log(out.join("\n"))
}
