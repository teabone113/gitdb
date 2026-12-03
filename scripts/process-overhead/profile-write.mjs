// Issue #41: per-call-site Git process profile of native store operations on a
// hermetic bare remote. Records, for every Git process the store spawns, the
// subcommand, wall duration, exit code and the first store source frame that
// spawned it (file:function:line within dist/src). Arguments, environment and
// URLs are never recorded.
//
// Usage: node scripts/process-overhead/profile-write.mjs [--rows 100] [--writes 10]
//   [--modes sync,localFirst,remoteAuthoritative] [--git-binary default|exec-path]
//   [--out path.json]
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { cpus, platform, release, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { GitSpawnRecorder } from "../compare/git-recorder.mjs"

const { values: args } = parseArgs({
  options: {
    "git-binary": { default: "default", type: "string" },
    journal: { default: "sql", type: "string" },
    snapshot: { default: "every", type: "string" },
    modes: { default: "sync,localFirst,remoteAuthoritative", type: "string" },
    // A built checkout to measure (for matched base/head runs); default: this one.
    dist: { type: "string" },
    out: { type: "string" },
    rows: { default: "100", type: "string" },
    warmup: { default: "2", type: "string" },
    writes: { default: "10", type: "string" },
  },
})
const distIndex =
  args.dist === undefined
    ? new URL("../../dist/src/index.js", import.meta.url).href
    : pathToFileURL(resolve(args.dist, "dist/src/index.js")).href
const { GitDb, NativeGitPlaintextStore } = await import(distIndex)
const rows = Number(args.rows)
const writes = Number(args.writes)
const warmup = Number(args.warmup)
const modes = args.modes.split(",")
const execPathGit = `${execFileSync("git", ["--exec-path"]).toString().trim()}/git`
const gitBinary = args["git-binary"] === "exec-path" ? execPathGit : undefined
// "every" (the default policy) or "interval:<n>".
const snapshotPolicy =
  args.snapshot === "every"
    ? undefined
    : { mode: "interval", mutations: Number(args.snapshot.split(":")[1]) }
const openExtra = snapshotPolicy === undefined ? {} : { snapshotPolicy }
const IDENTITY = { email: "gitdb-perf@example.invalid", name: "gitdb-perf" }

Error.stackTraceLimit = 60
const WRAPPERS = new Set([
  "#git",
  "gitInCache",
  "#checked",
  "runGit",
  "runGitAllowFailure",
  "?",
  "#readNullable",
])
// The first two store frames above the generic Git wrappers, e.g.
// "native-git-plaintext-store.js:#readTreeFile:1234 < #readVisible:2345".
function callSite() {
  const stack = new Error().stack?.split("\n") ?? []
  const frames = []
  for (const line of stack) {
    const match =
      /at (?:async )?(?:[\w$.]*?\.)?([#\w$]+)? ?\(?(?:file:\/\/)?[^\s()]*\/dist\/src\/([^\s():]+):(\d+):\d+\)?$/.exec(
        line.trim(),
      )
    if (!match) continue
    const fn = match[1] ?? "?"
    const file = match[2].split("/").at(-1)
    if (file === "git-cli.js" || file === "git-blob-batch.js") continue
    if (WRAPPERS.has(fn) && frames.length === 0) continue
    frames.push(`${file.replace(".js", "")}:${fn}:${match[3]}`)
    if (frames.length === Number(process.env.FRAMES ?? 2)) break
  }
  return frames.join(" < ") || "(unknown)"
}

// The revision the measured build came from: GITDB_PERF_REVISION (set per
// side by run-matched.sh), else this checkout's HEAD marked "+dirty" when its
// sources differ from it. A --dist checkout without the variable is unknown:
// an archive has no Git metadata, and a parent repository's HEAD would be wrong.
function revisionOf(dir) {
  if (process.env.GITDB_PERF_REVISION) return process.env.GITDB_PERF_REVISION
  if (dir !== undefined) return "(unknown)"
  const root = new URL("../..", import.meta.url).pathname
  try {
    const git = (argv) =>
      execFileSync("git", argv, { cwd: root, stdio: ["ignore", "pipe", "ignore"] })
        .toString()
        .trim()
    const head = git(["rev-parse", "HEAD"])
    const dirty = git(["status", "--porcelain", "--untracked-files=no", "--", "src", "scripts"])
    return dirty === "" ? head : `${head}+dirty`
  } catch {
    return "(unknown)"
  }
}

const recorder = await GitSpawnRecorder.create({ origin: callSite })
const scratch = await mkdtemp(join(tmpdir(), "gitdb-perf-"))
const git = (argv, cwd) => execFileSync("git", argv, { cwd, stdio: ["ignore", "pipe", "pipe"] })

function storeFor(mode, remote, cacheDir, extra = {}) {
  return new NativeGitPlaintextStore({
    branch: "main",
    cacheDir,
    identity: IDENTITY,
    publication: mode,
    remote,
    ...(mode === "localFirst" ? { bootstrap: "remote" } : {}),
    ...(gitBinary === undefined ? {} : { gitBinary }),
    ...(args.journal === "sql" ? {} : { journal: args.journal }),
    ...extra,
  })
}

function summarize(events) {
  const byCommand = {}
  const bySite = {}
  for (const event of events) {
    byCommand[event.command] ??= { count: 0, ms: 0 }
    const c = byCommand[event.command]
    c.count += 1
    c.ms += event.ms
    const key = `${event.command} @ ${event.origin}`
    bySite[key] ??= { count: 0, ms: 0 }
    const s = bySite[key]
    s.count += 1
    s.ms += event.ms
  }
  return { byCommand, bySite, processes: events.length }
}

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const q = (p) => sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]
  return { n: sorted.length, p50: q(0.5), p95: q(0.95), min: sorted[0], max: sorted.at(-1) }
}

const appendTx = (id) => async (tx) => {
  const head = (await tx.execute("SELECT id, seq FROM logs ORDER BY seq DESC LIMIT 1")).rows
  const seq = (head[0]?.seq ?? 0) + 1
  await tx.execute(`INSERT INTO logs VALUES ('l${id}', ${seq}, 'entry ${id}')`)
}

const report = {
  environment: {
    cpus: cpus().length,
    git: execFileSync(gitBinary ?? "git", ["--version"])
      .toString()
      .trim(),
    gitBinary: gitBinary === undefined ? "git (PATH)" : gitBinary,
    node: process.version,
    os: `${platform()} ${release()}`,
    // A label, not a path, so evidence never records local directories.
    dist: args.dist === undefined ? "this checkout" : "--dist checkout",
    revision: revisionOf(args.dist),
  },
  plan: { journal: args.journal, rows, snapshot: args.snapshot, warmup, writes },
  modes: {},
}

recorder.install()
for (const mode of modes) {
  const dir = join(scratch, mode)
  await mkdir(dir, { recursive: true })
  const remote = join(dir, "remote.git")
  git(["init", "--bare", "-q", "-b", "main", remote])
  // Seed: create the table and `rows` rows through the same mode.
  const seedDb = await recorder.paused(async () => {
    const store = storeFor(
      mode,
      remote,
      join(dir, "seed-cache"),
      mode === "localFirst" ? { bootstrap: "initialize" } : {},
    )
    const db = await GitDb.open({
      store,
      ...openExtra,
      ...(mode === "remoteAuthoritative" ? { initialize: "ifMissing" } : {}),
    })
    await db.execute("CREATE TABLE logs (id STRING, seq NUMBER, body STRING)")
    for (let start = 0; start < rows; start += 50) {
      await db.transaction(async (tx) => {
        for (let i = start; i < Math.min(rows, start + 50); i += 1) {
          await tx.execute(`INSERT INTO logs VALUES ('s${i}', ${i + 1}, 'seed ${i}')`)
        }
      })
    }
    if (mode === "localFirst") await store.flush()
    return db
  })
  void seedDb
  const cacheDir = join(dir, "cache")
  const store = storeFor(mode, remote, cacheDir)
  let mark = recorder.mark()
  let t0 = performance.now()
  const db = await GitDb.open({ store, ...openExtra })
  const coldOpen = { ms: performance.now() - t0, ...summarize(recorder.since(mark)) }
  const samples = []
  for (let i = 0; i < warmup + writes; i += 1) {
    mark = recorder.mark()
    const cpu0 = process.cpuUsage()
    t0 = performance.now()
    await db.transaction(appendTx(`w${i}`))
    const ackMs = performance.now() - t0
    let flushMs = null
    const ackEvents = recorder.since(mark)
    if (mode === "localFirst") {
      const f0 = performance.now()
      const flushed = await store.flush()
      if (flushed.status !== "confirmed") throw new Error(`flush ${flushed.status}`)
      flushMs = performance.now() - f0
    }
    const totalMs = performance.now() - t0
    const cpu = process.cpuUsage(cpu0)
    const events = recorder.since(mark)
    if (i < warmup) continue
    samples.push({
      ackMs,
      ackProcesses: ackEvents.length,
      confirmMs: totalMs,
      flushMs,
      nodeCpuMs: (cpu.user + cpu.system) / 1000,
      childProcessMsSum: events.reduce((sum, e) => sum + e.ms, 0),
      fetches: events.filter((e) => e.command === "fetch").length,
      pushes: events.filter((e) => e.command === "push").length,
      ...summarize(events),
    })
  }
  // Reopen paths.
  const reopen = {}
  const variants = mode === "remoteAuthoritative" ? ["validate", "cached"] : ["default"]
  for (const freshness of variants) {
    const list = []
    for (let i = 0; i < Math.max(3, Math.min(writes, 10)); i += 1) {
      mark = recorder.mark()
      t0 = performance.now()
      const reopened = await GitDb.open({
        store: storeFor(mode, remote, cacheDir),
        ...openExtra,
        ...(freshness === "default" ? {} : { freshness }),
      })
      await reopened.query("SELECT COUNT(*) AS n FROM logs")
      const ms = performance.now() - t0
      const events = recorder.since(mark)
      list.push({
        ms,
        fetches: events.filter((e) => e.command === "fetch").length,
        ...summarize(events),
      })
    }
    reopen[freshness] = list
  }
  report.modes[mode] = {
    coldOpen,
    reopen: Object.fromEntries(
      Object.entries(reopen).map(([k, list]) => [
        k,
        {
          ms: stats(list.map((s) => s.ms)),
          processes: stats(list.map((s) => s.processes)),
          samples: list,
        },
      ]),
    ),
    write: {
      ackMs: stats(samples.map((s) => s.ackMs)),
      confirmMs: stats(samples.map((s) => s.confirmMs)),
      processes: stats(samples.map((s) => s.processes)),
      samples,
    },
  }
  const last = samples.at(-1)
  console.log(
    `${mode}: write ack p50 ${report.modes[mode].write.ackMs.p50.toFixed(1)} confirm p50 ${report.modes[mode].write.confirmMs.p50.toFixed(1)} ms; processes ${last.processes} (push ${last.pushes}, fetch ${last.fetches})`,
  )
  for (const [cmd, v] of Object.entries(last.byCommand).sort((a, b) => b[1].count - a[1].count)) {
    console.log(`   ${cmd.padEnd(14)} ${String(v.count).padStart(3)}  ${v.ms.toFixed(1)} ms`)
  }
  if (process.env.SITES) {
    for (const [site, v] of Object.entries(last.bySite).sort((a, b) => b[1].count - a[1].count)) {
      console.log(`      ${String(v.count).padStart(3)} ${v.ms.toFixed(1).padStart(7)}  ${site}`)
    }
  }
  for (const [k, v] of Object.entries(report.modes[mode].reopen)) {
    console.log(`   reopen ${k}: p50 ${v.ms.p50.toFixed(1)} ms, processes ${v.processes.p50}`)
    if (process.env.SITES) {
      for (const [site, s] of Object.entries(v.samples.at(-1).bySite).sort(
        (a, b) => b[1].count - a[1].count,
      )) {
        console.log(`      ${String(s.count).padStart(3)} ${s.ms.toFixed(1).padStart(7)}  ${site}`)
      }
    }
  }
}
recorder.uninstall()
if (args.out) await writeFile(args.out, `${JSON.stringify(report, null, 2)}\n`)
await rm(scratch, { force: true, recursive: true })
