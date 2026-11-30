// Structured capture benchmark (#35): matched SQL-journal and structured-journal
// writes on the #34 fixtures, local and hermetic.
//
//   corepack pnpm build
//   node scripts/structured-journal/run-capture.mjs --rev <sha> \
//     [--rows 100,10000,100000] [--mutations 1,10,100] [--write-samples 9] \
//     [--capture-samples 9] [--git-binary default|exec-path] [--policy never|everyMutation] \
//     [--out evidence/structured-journal/<file>.json]
//
// `--policy everyMutation` (#38) opens both modes with the store default
// snapshot policy (the Phase 2 p1-small benchmark policy), so every measured
// transaction also writes its visible snapshot and, in structured mode, a
// checkpoint. The default (`never`, #34) is unchanged.
//
// `--git-binary exec-path` (#38) gives every measured store the Git binary in
// `git --exec-path` through the supported `gitBinary` option, as the Phase 2
// harness does (docs/local-first/README.md: on macOS PATH `git` is the xcrun
// shim). The default (`default`, PATH `git`) is unchanged.
//
// Method:
// - Fixture: the #34 write fixture of each row count (the shared #3 commit
//   plan with 10 commits: CREATE TABLE and 9 multi-row INSERTs of the keyless
//   `items` table), written through `GitDb` in the measured journal mode on a
//   native Git local-first store (manual synchronization) bootstrapped from a
//   fresh temporary bare remote over file://. Both modes build it the same
//   way, because a structured database can be neither bootstrapped from the
//   SQL fixture (mixed history is refused) nor reopened before #36. Each
//   build is checked against the plan's canonical state digest.
// - Writes: transactions of 1/10/100 single-row UPDATEs (the #3 workload),
//   one discarded warm-up, then the samples, in one fresh process per
//   rows x mutations x mode cell (so peak RSS is that cell's). Local ack is
//   the API call's latency; CPU is the process user+system time during it;
//   journal bytes are what the publication hands the store; network
//   processes count fetch/push/ls-remote/clone during the call.
// - Capture only: the same transactions on a staged copy of the same state
//   without Git or a store, as SQL mode records them (execute + encode) and
//   through structured capture (capture while executing + canonical envelope
//   and manifest); their difference is the capture cost.
// - Snapshot policy: never (interval 10^9), as #34: no checkpoint or visible
//   snapshot is written by any measured transaction.
import { execFile } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { arch, cpus, platform, release, tmpdir, totalmem } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { summarize } from "../baseline/stats.mjs"
import { writeJson } from "../benchmark-utils.mjs"

const run = promisify(execFile)
const here = fileURLToPath(new URL(".", import.meta.url))
const args = parseArgs(process.argv.slice(2))
const dist = resolve(args.dist ?? "dist")
const revision = required("rev")
const rowSizes = list(args.rows ?? "100,10000,100000")
const mutationCounts = list(args.mutations ?? "1,10,100")
const writeSamples = Number(args["write-samples"] ?? 9)
const captureSamples = Number(args["capture-samples"] ?? 9)
const policyChoice = args.policy ?? "never"
if (policyChoice !== "never" && policyChoice !== "everyMutation") {
  throw new Error("--policy must be never or everyMutation")
}
const snapshotPolicy =
  policyChoice === "never"
    ? { mode: "interval", mutations: 1_000_000_000 }
    : { mode: "everyMutation" }
const gitBinaryChoice = args["git-binary"] ?? "default"
if (gitBinaryChoice !== "default" && gitBinaryChoice !== "exec-path") {
  throw new Error("--git-binary must be default or exec-path")
}
const gitBinary =
  gitBinaryChoice === "exec-path"
    ? `${(await run("git", ["--exec-path"])).stdout.trim()}/git`
    : undefined

applyHermeticGitEnv()
const workRoot = await mkdtemp(join(tmpdir(), "gitdb-structured-capture-"))
const evidence = {
  capture: [],
  command: [
    "node",
    "scripts/structured-journal/run-capture.mjs",
    ...process.argv.slice(2).map((arg) => (arg.startsWith("/") ? "<path>" : arg)),
  ],
  environment: await environment(),
  method: {
    capture:
      "in-process, no Git: staged copy of the fixture state; SQL = execute + encode entries; structured = capture while executing + canonical envelope and manifest",
    fixture: "#34 10-commit write fixture per row count, built through GitDb in the measured mode",
    gitBinary: gitBinaryChoice === "default" ? "git (PATH)" : "git --exec-path binary",
    snapshotPolicy,
    writes:
      "native Git local-first store, manual synchronization, fresh process per cell, one discarded warm-up",
  },
  revision,
  writes: [],
}

try {
  for (const rows of rowSizes) {
    for (const mutations of mutationCounts) {
      const cell = {}
      for (const journal of ["sql", "structured"]) {
        const bare = join(workRoot, `remote-${rows}-${mutations}-${journal}.git`)
        await git(["init", "--bare", "--quiet", "--initial-branch=main", bare])
        await seedReadme(bare)
        const measured = await child([
          "write",
          dist,
          pathToFileURL(bare).href,
          join(workRoot, `cache-${rows}-${mutations}-${journal}.git`),
          String(rows),
          String(mutations),
          String(writeSamples),
          journal,
        ])
        cell[journal] = { ...measured, summary: writeSummary(measured.samples) }
        await rm(bare, { force: true, recursive: true })
      }
      const overhead =
        cell.structured.summary.localAckMs.median / cell.sql.summary.localAckMs.median - 1
      const entry = { mutations, overheadMedian: overhead, rows, ...cell }
      evidence.writes.push(entry)
      printWrite(entry)
      const capture = await child([
        "capture",
        dist,
        String(rows),
        String(mutations),
        String(captureSamples),
      ])
      const captureEntry = { mutations, rows, ...capture, summary: captureSummary(capture.samples) }
      evidence.capture.push(captureEntry)
      printCapture(captureEntry)
    }
  }
  await writeJson(
    resolve(args.out ?? join("evidence", "structured-journal", `capture-${revision}.json`)),
    evidence,
  )
} finally {
  await rm(workRoot, { force: true, recursive: true })
}

async function seedReadme(bare) {
  const blob = (
    await git(["--git-dir", bare, "hash-object", "-w", "--stdin"], "# fixture\n")
  ).trim()
  const tree = (await git(["--git-dir", bare, "mktree"], `100644 blob ${blob}\tREADME.md\n`)).trim()
  const commit = (
    await git(["--git-dir", bare, "commit-tree", tree, "-m", "Initial commit"], undefined, {
      GIT_AUTHOR_DATE: "1780000000 +0000",
      GIT_COMMITTER_DATE: "1780000000 +0000",
    })
  ).trim()
  await git(["--git-dir", bare, "update-ref", "refs/heads/main", commit])
}

async function child(argv) {
  const { stdout } = await run(process.execPath, [join(here, "capture-child.mjs"), ...argv], {
    env: {
      ...process.env,
      GITDB_BENCH_SNAPSHOT_POLICY: JSON.stringify(snapshotPolicy),
      ...(gitBinary === undefined ? {} : { GITDB_BENCH_GIT_BINARY: gitBinary }),
    },
    maxBuffer: 64 * 1024 * 1024,
  })
  return JSON.parse(stdout.trim().split("\n").at(-1))
}

function writeSummary(samples) {
  return {
    checkpointBytes: summarize(samples.map((sample) => sample.checkpointBytes ?? 0)),
    cpuMs: summarize(samples.map((sample) => sample.cpuMs)),
    gitProcesses: [...new Set(samples.map((sample) => sample.gitProcesses))],
    journalBytes: summarize(samples.map((sample) => sample.journalBytes)),
    localAckMs: summarize(samples.map((sample) => sample.localAckMs)),
    manifestBytes: summarize(samples.map((sample) => sample.manifestBytes)),
    networkProcesses: [...new Set(samples.map((sample) => sample.networkProcesses))],
    segmentsPerTransaction: [...new Set(samples.map((sample) => sample.segments))],
    storeMs: summarize(samples.map((sample) => sample.storeMs)),
    visibleSnapshots: samples.filter((sample) => sample.visibleSnapshot).length,
  }
}

function captureSummary(samples) {
  const out = {}
  for (const field of [
    "sqlMs",
    "structuredMs",
    "executeMs",
    "captureOverheadMs",
    "sqlStageMs",
    "stageMs",
    "envelopeBytes",
    "sqlBytes",
    "manifestBytes",
  ]) {
    out[field] = summarize(samples.map((sample) => sample[field]))
  }
  return out
}

function printWrite(entry) {
  const line = (journal) => {
    const cell = entry[journal]
    const s = cell.summary
    return `${journal} ack ${s.localAckMs.median.toFixed(1)}/${s.localAckMs.p95.toFixed(1)} ms cpu ${s.cpuMs.median.toFixed(1)} ms, ${s.journalBytes.median} B journal, network ${s.networkProcesses.join(",")}, peak RSS ${(cell.rssPeakKiB / 1024).toFixed(0)} MiB (+${((cell.heapAfterWritesBytes - cell.heapAfterBuildBytes) / 1024 ** 2).toFixed(1)} MiB heap)`
  }
  console.log(
    `${entry.rows} rows x ${entry.mutations}: ${line("sql")} | ${line("structured")} | overhead ${(entry.overheadMedian * 100).toFixed(1)}%`,
  )
}

function printCapture(entry) {
  const s = entry.summary
  console.log(
    `  capture only: sql ${s.sqlMs.median.toFixed(3)} ms, structured ${s.structuredMs.median.toFixed(3)} ms (capture +${s.captureOverheadMs.median.toFixed(3)}/${s.captureOverheadMs.p95.toFixed(3)} ms), stage ${s.sqlStageMs.median.toFixed(2)} vs ${s.stageMs.median.toFixed(2)} ms, envelope ${s.envelopeBytes.median} B vs sql ${s.sqlBytes.median} B`,
  )
}

async function git(argv, input, env = {}) {
  const child = run("git", argv, {
    env: { ...process.env, ...env },
    maxBuffer: 64 * 1024 * 1024,
  })
  if (input !== undefined) {
    child.child.stdin.end(input)
  }
  return (await child).stdout
}

function applyHermeticGitEnv() {
  const config = [
    ["gc.auto", "0"],
    ["maintenance.auto", "false"],
    ["fetch.writeCommitGraph", "false"],
    ["commit.gpgsign", "false"],
  ]
  Object.assign(process.env, {
    GIT_AUTHOR_EMAIL: "gitdb-structured@example.invalid",
    GIT_AUTHOR_NAME: "gitdb-structured",
    GIT_COMMITTER_EMAIL: "gitdb-structured@example.invalid",
    GIT_COMMITTER_NAME: "gitdb-structured",
    GIT_CONFIG_COUNT: String(config.length),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  })
  for (const [index, [key, value]] of config.entries()) {
    process.env[`GIT_CONFIG_KEY_${index}`] = key
    process.env[`GIT_CONFIG_VALUE_${index}`] = value
  }
}

async function environment() {
  return {
    arch: arch(),
    cpu: cpus()[0]?.model ?? "unknown",
    cpus: cpus().length,
    git: (await git(["--version"])).trim(),
    memoryGiB: Math.round(totalmem() / 1024 ** 3),
    node: process.version,
    os: `${platform()} ${release()}`,
  }
}

function list(text) {
  return text.split(",").map(Number)
}

function required(name) {
  const value = args[name]
  if (value === undefined) throw new Error(`--${name} is required`)
  return value
}

function parseArgs(argv) {
  const out = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith("--")) throw new Error(`unexpected argument ${arg}`)
    out[arg.slice(2)] = argv[index + 1]
    index += 1
  }
  return out
}
