// Issue #41: Markdown tables from the run-matched.sh evidence directory.
// Usage: node scripts/process-overhead/summarize.mjs <evidence dir>
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"

const dir = process.argv[2]
if (dir === undefined) throw new Error("usage: summarize.mjs <evidence dir>")
const load = async (name) => JSON.parse(await readFile(join(dir, name), "utf8"))
const files = (await readdir(dir)).filter((name) => name.endsWith(".json")).sort()
const f1 = (value) => (value === null || value === undefined ? "—" : value.toFixed(1))
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil(0.5 * sorted.length) - 1)]
}
const pct = (base, head) => `${(((head - base) / base) * 100).toFixed(1)} %`

const lines = []
const writeConfigs = new Map()
for (const name of files) {
  const match = /^write-(base|head)-(default|exec-path)-r(\d+)(-structured)?\.json$/.exec(name)
  if (match === null) continue
  const key = `${match[2]}|${match[3]}|${match[4] === undefined ? "sql" : "structured"}`
  const entry = writeConfigs.get(key) ?? {}
  entry[match[1]] = await load(name)
  writeConfigs.set(key, entry)
}
lines.push(
  "| Git | Rows | Journal | Mode | Measure | Base p50 / p95 | Head p50 / p95 | Δ p50 |",
  "| --- | ---: | --- | --- | --- | ---: | ---: | ---: |",
)
const processes = [
  "| Git | Rows | Journal | Mode | Operation | Base processes | Head processes | Δ | Network (base → head) |",
  "| --- | ---: | --- | --- | --- | ---: | ---: | ---: | --- |",
]
const extra = [
  "| Git | Rows | Journal | Mode | Base child-process ms sum / Node CPU ms (p50) | Head child-process ms sum / Node CPU ms (p50) |",
  "| --- | ---: | --- | --- | ---: | ---: |",
]
for (const [key, { base, head }] of writeConfigs) {
  if (base === undefined || head === undefined) continue
  const [git, rows, journal] = key.split("|")
  for (const mode of Object.keys(head.modes)) {
    const b = base.modes[mode]
    const h = head.modes[mode]
    if (b === undefined) continue
    const row = (measure, bs, hs) =>
      lines.push(
        `| ${git} | ${rows} | ${journal} | ${mode} | ${measure} | ${f1(bs.p50)} / ${f1(bs.p95)} | ${f1(hs.p50)} / ${f1(hs.p95)} | ${pct(bs.p50, hs.p50)} |`,
      )
    row("write ack", b.write.ackMs, h.write.ackMs)
    if (mode === "localFirst")
      row("write ack + flush (remote confirmation)", b.write.confirmMs, h.write.confirmMs)
    for (const variant of Object.keys(h.reopen)) {
      row(`reopen ${variant}`, b.reopen[variant].ms, h.reopen[variant].ms)
    }
    const net = (samples) => {
      const last = samples.at(-1)
      return `${last.pushes ?? 0} push / ${last.fetches ?? 0} fetch`
    }
    processes.push(
      `| ${git} | ${rows} | ${journal} | ${mode} | write${mode === "localFirst" ? " + flush" : ""} | ${b.write.processes.p50} | ${h.write.processes.p50} | ${pct(b.write.processes.p50, h.write.processes.p50)} | ${net(b.write.samples)} → ${net(h.write.samples)} |`,
    )
    if (mode === "localFirst") {
      processes.push(
        `| ${git} | ${rows} | ${journal} | ${mode} | write ack only | ${median(b.write.samples.map((s) => s.ackProcesses))} | ${median(h.write.samples.map((s) => s.ackProcesses))} | ${pct(median(b.write.samples.map((s) => s.ackProcesses)), median(h.write.samples.map((s) => s.ackProcesses)))} | 0 → 0 (ack) |`,
      )
    }
    for (const variant of Object.keys(h.reopen)) {
      const fetches = (list) => median(list.samples.map((s) => s.fetches))
      processes.push(
        `| ${git} | ${rows} | ${journal} | ${mode} | reopen ${variant} | ${b.reopen[variant].processes.p50} | ${h.reopen[variant].processes.p50} | ${pct(b.reopen[variant].processes.p50, h.reopen[variant].processes.p50)} | ${fetches(b.reopen[variant])} fetch → ${fetches(h.reopen[variant])} fetch |`,
      )
    }
    extra.push(
      `| ${git} | ${rows} | ${journal} | ${mode} | ${f1(median(b.write.samples.map((s) => s.childProcessMsSum)))} / ${f1(median(b.write.samples.map((s) => s.nodeCpuMs)))} | ${f1(median(h.write.samples.map((s) => s.childProcessMsSum)))} / ${f1(median(h.write.samples.map((s) => s.nodeCpuMs)))} |`,
    )
  }
}
const groups = [
  "| Git | Refs | Base p50 / p95 ms | Head p50 / p95 ms | Δ p50 | Base processes | Head processes | Network (head) |",
  "| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
]
for (const git of ["default", "exec-path"]) {
  const name = (side) => `groups-${side}-${git}-r100.json`
  if (!files.includes(name("base")) || !files.includes(name("head"))) continue
  const b = await load(name("base"))
  const h = await load(name("head"))
  const last = h.samples.at(-1)
  groups.push(
    `| ${git} | ${h.plan.refs} | ${f1(b.summary.ms.p50)} / ${f1(b.summary.ms.p95)} | ${f1(h.summary.ms.p50)} / ${f1(h.summary.ms.p95)} | ${pct(b.summary.ms.p50, h.summary.ms.p50)} | ${b.summary.processes.p50} | ${h.summary.processes.p50} | ${last.pushes} push / ${last.fetches} fetch |`,
  )
}
console.log("### Latency (ms)\n")
console.log(lines.join("\n"))
console.log("\n### Git processes per operation (median)\n")
console.log(processes.join("\n"))
console.log("\n### Child-process time sum and Node CPU per write (median, ms)\n")
console.log(
  "The child-process sum adds the wall time of every Git process (including the two lock holders that stay open across the push), so it exceeds elapsed time and is not a latency.\n",
)
console.log(extra.join("\n"))
console.log("\n### Phase 4 cross-database transaction (2 refs, 100 rows each)\n")
console.log(groups.join("\n"))
