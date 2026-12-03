// Issue #41: Phase 4 effect. Git processes and wall time of one cross-database
// transaction (`transactAcross`, one atomic push) over `--refs` remote-
// authoritative databases on one cache and a hermetic reftable bare remote.
// Each participant runs the downstream-style head lookup and append.
//
// Usage: node scripts/process-overhead/profile-groups.mjs [--dist <checkout>]
//   [--refs 2] [--rows 100] [--writes 10] [--warmup 2] [--git-binary default|exec-path]
//   [--out path.json]
import { execFileSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { cpus, platform, release, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { GitSpawnRecorder } from "../compare/git-recorder.mjs"

const { values: args } = parseArgs({
  options: {
    dist: { type: "string" },
    "git-binary": { default: "default", type: "string" },
    out: { type: "string" },
    refs: { default: "2", type: "string" },
    rows: { default: "100", type: "string" },
    warmup: { default: "2", type: "string" },
    writes: { default: "10", type: "string" },
  },
})
const distIndex =
  args.dist === undefined
    ? new URL("../../dist/src/index.js", import.meta.url).href
    : pathToFileURL(resolve(args.dist, "dist/src/index.js")).href
const { GitDb, NativeGitPlaintextStore, transactAcross } = await import(distIndex)
const refCount = Number(args.refs)
const rows = Number(args.rows)
const writes = Number(args.writes)
const warmup = Number(args.warmup)
const execPathGit = `${execFileSync("git", ["--exec-path"]).toString().trim()}/git`
const gitBinary = args["git-binary"] === "exec-path" ? execPathGit : undefined
const git = (argv, input) =>
  execFileSync("git", argv, { input, stdio: ["pipe", "pipe", "pipe"] })
    .toString()
    .trim()

const recorder = await GitSpawnRecorder.create()
const scratch = await mkdtemp(join(tmpdir(), "gitdb-perf-groups-"))
const remote = join(scratch, "remote.git")
git(["init", "--bare", "-q", "--ref-format=reftable", "-b", "main", remote])
const tree = git(["--git-dir", remote, "mktree"], "")
const base = git(["--git-dir", remote, "commit-tree", tree, "-m", "base"], "")
const refs = Array.from({ length: refCount }, (_, i) => `refs/gitdb-data/runs/r${i}`)
for (const ref of refs) git(["--git-dir", remote, "update-ref", ref, base])
const cacheDir = join(scratch, "cache.git")
const store = (ref) =>
  new NativeGitPlaintextStore({
    cacheDir,
    identity: { email: "gitdb-perf@example.invalid", name: "gitdb-perf" },
    publication: "remoteAuthoritative",
    ref,
    remote: pathToFileURL(remote).href,
    ...(gitBinary === undefined ? {} : { gitBinary }),
  })
const dbs = []
for (const ref of refs) {
  const db = await GitDb.open({ initialize: "ifMissing", store: store(ref) })
  await db.execute("CREATE TABLE logs (id STRING, seq NUMBER, body STRING)")
  await db.transaction(async (tx) => {
    for (let i = 1; i <= rows; i += 1)
      await tx.execute(`INSERT INTO logs VALUES ('s${i}', ${i}, 'seed')`)
  })
  dbs.push(db)
}
const participants = Object.fromEntries(dbs.map((db, i) => [`p${i}`, db]))
recorder.install()
const samples = []
for (let i = 0; i < warmup + writes; i += 1) {
  const mark = recorder.mark()
  const t0 = performance.now()
  await transactAcross(participants, async (tx) => {
    for (const alias of Object.keys(tx)) {
      const head = (await tx[alias].execute("SELECT seq FROM logs ORDER BY seq DESC LIMIT 1")).rows
      await tx[alias].execute(
        `INSERT INTO logs VALUES ('g${i}', ${Number(head[0]?.seq ?? 0) + 1}, 'group')`,
      )
    }
  })
  const ms = performance.now() - t0
  const events = recorder.since(mark)
  if (i < warmup) continue
  const byCommand = {}
  for (const e of events) byCommand[e.command] = (byCommand[e.command] ?? 0) + 1
  samples.push({
    byCommand,
    childProcessMsSum: events.reduce((s, e) => s + e.ms, 0),
    fetches: events.filter((e) => e.command === "fetch").length,
    ms,
    processes: events.length,
    pushes: events.filter((e) => e.command === "push").length,
  })
}
recorder.uninstall()
const sorted = (values) => [...values].sort((a, b) => a - b)
const q = (values, p) =>
  sorted(values)[Math.min(values.length - 1, Math.ceil(p * values.length) - 1)]
const report = {
  environment: {
    cpus: cpus().length,
    dist: args.dist === undefined ? "this checkout" : "--dist checkout",
    git: execFileSync(gitBinary ?? "git", ["--version"])
      .toString()
      .trim(),
    gitBinary: gitBinary ?? "git (PATH)",
    node: process.version,
    os: `${platform()} ${release()}`,
    // Set by run-matched.sh for each side; never inferred from a directory.
    revision: process.env.GITDB_PERF_REVISION ?? "(unknown)",
  },
  plan: { refs: refCount, rows, warmup, writes },
  summary: {
    ms: {
      p50: q(
        samples.map((s) => s.ms),
        0.5,
      ),
      p95: q(
        samples.map((s) => s.ms),
        0.95,
      ),
    },
    processes: {
      p50: q(
        samples.map((s) => s.processes),
        0.5,
      ),
    },
  },
  samples,
}
console.log(
  `groups refs=${refCount} rows=${rows}: p50 ${report.summary.ms.p50.toFixed(1)} ms p95 ${report.summary.ms.p95.toFixed(1)} ms; processes ${report.summary.processes.p50} (push ${samples.at(-1).pushes}, fetch ${samples.at(-1).fetches})`,
)
console.log(JSON.stringify(samples.at(-1).byCommand))
if (args.out) await writeFile(args.out, `${JSON.stringify(report, null, 2)}\n`)
await rm(scratch, { force: true, recursive: true })
