// Markdown tables for docs/structured-journal/VERIFICATION.md (#38), computed
// only from the raw evidence of scripts/structured-journal/run-verification.sh.
//
//   node scripts/structured-journal/summarize-verification.mjs [evidence/structured-journal/verification]
import { readFile } from "node:fs/promises"
import { join } from "node:path"

const dir = process.argv[2] ?? "evidence/structured-journal/verification"
const load = async (name) => {
  try {
    return JSON.parse(await readFile(join(dir, name), "utf8"))
  } catch {
    return null
  }
}
const f1 = (value) => (value === null || value === undefined ? "—" : value.toFixed(1))
const ms = (s) => `${f1(s.median)} / ${f1(s.p95)}`
const int = (value) => Math.round(value).toLocaleString("en-US")
const out = []

const replay = await load("replay-local.json")
if (replay !== null) {
  out.push(
    `### Replay: warm open and isolated replay (\`replay-local.json\`, rev \`${replay.revision.slice(0, 7)}\`)`,
    "",
  )
  out.push(
    "| Rows | Segments | Journal / policy | n | Open ms | Layout | Retrieval | Engine | Isolated ms | Rows restored/s | Engine ×SQL | Isolated ×SQL | Open ×SQL | Read bytes | Git procs | Network procs | Peak RSS MiB |",
    "| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | ---: |",
  )
  for (const entry of replay.fixtures) {
    const sql = replay.fixtures.find(
      (other) =>
        other.journal === "sql" && other.rows === entry.rows && other.segments === entry.segments,
    )
    const o = entry.open.summary
    const i = entry.isolated.summary
    const ratio = (a, b) => (entry.journal === "sql" ? "—" : `${(a / b).toFixed(2)}×`)
    const totalBytes = Object.values(entry.bytes).reduce((sum, value) => sum + value, 0)
    out.push(
      `| ${int(entry.rows)} | ${int(entry.segments)} | ${entry.journal} / ${entry.policy} | ${entry.open.samples.length} | ${ms(o.openMs)} | ${f1(o.layoutMs.median)} | ${f1(o.retrievalMs.median)} | ${ms(o.engineMs)} | ${ms(i.totalMs)} | ${int((entry.rows * 1000) / i.totalMs.median)} | ${ratio(sql.open.summary.engineMs.median, o.engineMs.median)} | ${ratio(sql.isolated.summary.totalMs.median, i.totalMs.median)} | ${ratio(sql.open.summary.openMs.median, o.openMs.median)} | ${entry.journal === "sql" ? int(totalBytes) : (o.structuredBytes ?? []).map(int).join(",")} | ${o.gitProcesses.join(",")} | ${(o.networkProcesses ?? []).join(",")} | ${f1(o.peakRssMiB.median)} |`,
    )
  }
  out.push("")
}

for (const [name, title] of [
  ["capture-path-never-local.json", "PATH `git`, snapshot policy never (#34/#35 policy)"],
  ["capture-execpath-never-100-local.json", "direct Git (`git --exec-path` binary), never"],
  [
    "capture-execpath-everymutation-100-local.json",
    "direct Git, `everyMutation` (Phase 2 p1-small policy, store default)",
  ],
  ["capture-path-everymutation-local.json", "PATH `git`, `everyMutation`"],
]) {
  const capture = await load(name)
  if (capture === null) continue
  out.push(
    `### Local-first write: ${title} (\`${name}\`, rev \`${capture.revision.slice(0, 7)}\`)`,
    "",
  )
  out.push(
    "| Rows | Rows/tx | n | SQL ack ms | Structured ack ms | Δ median | SQL CPU ms | Str. CPU ms | SQL journal B | Envelope B | Checkpoint B | Git procs SQL / str. | Network procs | Peak RSS MiB SQL / str. | Capture-only +ms (median / p95) |",
    "| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | --- | ---: |",
  )
  for (const write of capture.writes) {
    const sql = write.sql.summary
    const str = write.structured.summary
    const cap = capture.capture.find(
      (entry) => entry.rows === write.rows && entry.mutations === write.mutations,
    )
    out.push(
      `| ${int(write.rows)} | ${write.mutations} | ${sql.localAckMs.n} | ${ms(sql.localAckMs)} | ${ms(str.localAckMs)} | ${(write.overheadMedian * 100).toFixed(1)} % | ${f1(sql.cpuMs.median)} | ${f1(str.cpuMs.median)} | ${int(sql.journalBytes.median)} | ${int(str.journalBytes.median)} | ${int(str.checkpointBytes?.median ?? 0)} | ${(sql.gitProcesses ?? []).join(",")} / ${(str.gitProcesses ?? []).join(",")} | ${sql.networkProcesses.join(",")} / ${str.networkProcesses.join(",")} | ${f1(write.sql.rssPeakKiB / 1024)} / ${f1(write.structured.rssPeakKiB / 1024)} | ${cap === undefined ? "—" : `${cap.summary.captureOverheadMs.median.toFixed(3)} / ${cap.summary.captureOverheadMs.p95.toFixed(3)}`} |`,
    )
  }
  out.push("")
}

process.stdout.write(`${out.join("\n")}\n`)
