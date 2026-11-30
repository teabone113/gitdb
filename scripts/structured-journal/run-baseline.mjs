// SQL-journal baseline for the structured mutation journal (#34): matched
// fixtures and metrics that #35-#38 compare structured mode against.
//
//   corepack pnpm build
//   node scripts/structured-journal/run-baseline.mjs --rev <sha> \
//     [--rows 100,10000,100000] [--segments 10,100,1000] \
//     [--replay-samples 7,7,5] [--write-samples 9] [--mutations 1,10,100] \
//     [--out evidence/structured-journal/<file>.json]
//
// Method (shared with the #23 replay benchmark, docs/compare/REPLAY.md):
// - Fixtures: the #3 commit plan (`commitPlan({ rows, commits })`, the shared
//   `items` table) for every rows x segments pair, written as GitDB's SQL
//   journal (one segment per statement, no visible snapshot) through
//   LocalPlaintextStore, committed once to a temporary bare remote reached
//   over file://. Journal bytes are reproducible (fixed timestamps).
// - Logical state: the canonical digest (docs/structured-journal/SPEC.md) of
//   the plan computed without any SQL engine; every replay must reproduce it.
// - Replay: a native Git store (sync) opens the remote through a cache primed
//   once, with the same never-snapshot policy, in a fresh process per sample
//   so peak RSS is that sample's. Time is split into fetch, object read
//   (journal retrieval and decoding) and engine (SQL replay and indexes).
// - Writes: local-first native store on the 10-segment fixture of each row
//   count; transactions of 1/10/100 single-row UPDATEs (the #3 workload).
//   Local acknowledgement latency, journal bytes the transaction adds, SQL
//   capture/encode time, and network Git processes on the critical path.
// No network remote, credential or user Git configuration is involved.
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises"
import { arch, cpus, platform, release, tmpdir, totalmem } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { gzipSync } from "node:zlib"
import { summarize } from "../baseline/stats.mjs"
import { writeJson } from "../benchmark-utils.mjs"
import { plannedState, seedSqlJournal } from "./fixture.mjs"
import { stateDigest } from "./logical-state.mjs"

const run = promisify(execFile)
const here = fileURLToPath(new URL(".", import.meta.url))
const args = parseArgs(process.argv.slice(2))
const dist = resolve(args.dist ?? "dist")
const revision = required("rev")
const rowSizes = list(args.rows ?? "100,10000,100000")
const segmentCounts = list(args.segments ?? "10,100,1000")
const replaySamples = list(args["replay-samples"] ?? "7,7,5")
const writeSamples = Number(args["write-samples"] ?? 9)
const mutationCounts = list(args.mutations ?? "1,10,100")
if (replaySamples.length !== rowSizes.length) {
  throw new Error("--replay-samples needs one count per --rows entry")
}

applyHermeticGitEnv()
const { LocalPlaintextStore } = await import(
  new URL("storage/local-plaintext-store.js", pathToFileURL(`${dist}/src/`))
)
const fixtureCache = new Map()
const workRoot = await mkdtemp(join(tmpdir(), "gitdb-structured-baseline-"))
const evidence = {
  command: [
    "node",
    "scripts/structured-journal/run-baseline.mjs",
    ...process.argv.slice(2).map((arg) => (arg.startsWith("/") ? "<path>" : arg)),
  ],
  environment: await environment(),
  fixtures: [],
  method: {
    replay:
      "native Git sync store, primed file:// cache, fresh process per sample, one discarded warm-up",
    snapshotPolicy: { mode: "interval", mutations: 1_000_000_000 },
    writes:
      "native Git local-first store (manual synchronization), one discarded warm-up per process",
  },
  revision,
  writes: [],
}

try {
  for (const [rowIndex, rows] of rowSizes.entries()) {
    for (const segments of segmentCounts) {
      const fixture = await buildFixture(rows, segments)
      const cacheDir = join(workRoot, `cache-${rows}-${segments}.git`)
      const samples = []
      for (let sample = -1; sample < replaySamples[rowIndex]; sample += 1) {
        const measured = await child(["replay", dist, fixture.url, cacheDir, String(rows)])
        if (measured.stateDigest !== fixture.stateDigest) {
          throw new Error(`replay of ${rows}x${segments} produced ${measured.stateDigest}`)
        }
        if (sample >= 0) samples.push(measured)
      }
      const entry = { ...fixture.record, replay: { samples, summary: replaySummary(samples) } }
      evidence.fixtures.push(entry)
      printFixture(entry)
    }
    const fixture = evidence.fixtures.find(
      (item) => item.rows === rows && item.segments === segmentCounts[0],
    )
    for (const mutations of mutationCounts) {
      const url = (await buildFixture(rows, segmentCounts[0])).url
      const cacheDir = join(workRoot, `write-${rows}-${mutations}.git`)
      const measured = await child([
        "write",
        dist,
        url,
        cacheDir,
        String(rows),
        String(mutations),
        String(writeSamples),
      ])
      const entry = {
        baseFixture: { rows, segments: segmentCounts[0], stateDigest: fixture?.stateDigest },
        mutations,
        rows,
        ...measured,
        summary: writeSummary(measured.samples),
      }
      evidence.writes.push(entry)
      printWrite(entry)
    }
  }
  await writeJson(
    resolve(args.out ?? join("evidence", "structured-journal", `baseline-${revision}.json`)),
    evidence,
  )
} finally {
  await rm(workRoot, { force: true, recursive: true })
}

async function buildFixture(rows, segments) {
  const directory = join(workRoot, `fixture-${rows}-${segments}`)
  const bare = join(
    workRoot,
    `remote-${rows}-${segments}-${Math.random().toString(16).slice(2)}.git`,
  )
  const url = pathToFileURL(bare).href
  const existing = fixtureCache.get(`${rows}x${segments}`)
  if (existing !== undefined) {
    await git(["clone", "--bare", "--quiet", existing.directory, bare])
    return { ...existing, url }
  }
  await rm(directory, { force: true, recursive: true })
  await mkdir(directory, { recursive: true })
  const startedAt = performance.now()
  const manifest = await seedSqlJournal({
    commits: segments,
    rows,
    store: new LocalPlaintextStore({ root: directory }),
  })
  const seedMs = performance.now() - startedAt
  const logDir = join(directory, "gitdb", "v1", "log")
  const files = (await readdir(logDir)).sort()
  if (files.length !== segments || manifest.sequence !== segments) {
    throw new Error(`fixture ${rows}x${segments} has ${files.length} segments`)
  }
  const sizes = []
  let gzipBytes = 0
  for (const file of files) {
    const content = await readFile(join(logDir, file))
    sizes.push(content.length)
    gzipBytes += gzipSync(content).length
  }
  const manifestBytes = (await stat(join(directory, "gitdb", "v1", "manifest.json"))).size
  const date = "1780000000 +0000"
  const env = { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }
  await git(["init", "--quiet", "--initial-branch=main", directory])
  await git(["-C", directory, "add", "gitdb"])
  await git(
    ["-C", directory, "commit", "--quiet", "--no-verify", "-m", `fixture ${rows}x${segments}`],
    env,
  )
  await git(["clone", "--bare", "--quiet", directory, bare])
  const commit = (await git(["--git-dir", bare, "rev-parse", "refs/heads/main"])).trim()
  const tree = (await git(["--git-dir", bare, "rev-parse", "refs/heads/main^{tree}"])).trim()
  const digest = stateDigest(plannedState({ commits: segments, rows })).digest
  const built = {
    directory,
    record: {
      commit,
      journal: {
        bytes: sizes.reduce((total, size) => total + size, 0),
        bytesPerSegment: summarize(sizes),
        gzipBytes,
        manifestBytes,
        segments: files.length,
      },
      rows,
      seedMs,
      segments,
      stateDigest: digest,
      tree,
    },
    stateDigest: digest,
  }
  fixtureCache.set(`${rows}x${segments}`, built)
  return { ...built, url }
}

async function child(argv) {
  const { stdout } = await run(process.execPath, [join(here, "baseline-child.mjs"), ...argv], {
    env: process.env,
    maxBuffer: 64 * 1024 * 1024,
  })
  return JSON.parse(stdout.trim().split("\n").at(-1))
}

function replaySummary(samples) {
  const out = {}
  for (const field of ["openMs", "fetchMs", "objectReadMs", "engineMs", "readManifestMs"]) {
    out[field] = summarize(samples.map((sample) => sample[field]))
  }
  out.peakRssMiB = summarize(samples.map((sample) => sample.rssAfterOpenKiB / 1024))
  out.rssBeforeOpenMiB = summarize(samples.map((sample) => sample.rssBeforeKiB / 1024))
  out.heapUsedMiB = summarize(samples.map((sample) => sample.heapUsedBytes / 1024 ** 2))
  out.gitProcesses = [...new Set(samples.map((sample) => sample.gitProcesses))]
  return out
}

function writeSummary(samples) {
  return {
    captureMs: summarize(samples.map((sample) => sample.captureMs)),
    encodedBytes: summarize(samples.map((sample) => sample.encodedBytes)),
    localAckMs: summarize(samples.map((sample) => sample.localAckMs)),
    networkProcesses: [...new Set(samples.map((sample) => sample.networkProcesses))],
    segmentsPerTransaction: [...new Set(samples.map((sample) => sample.segments))],
  }
}

function printFixture(entry) {
  const s = entry.replay.summary
  const ms = (stats) => `${stats.median.toFixed(1)}/${stats.p95.toFixed(1)}`
  console.log(
    `${entry.rows} rows x ${entry.segments} segments: journal ${entry.journal.bytes} B (gzip ${entry.journal.gzipBytes} B); open ${ms(s.openMs)} ms, object read ${ms(s.objectReadMs)}, engine ${ms(s.engineMs)}; peak RSS ${s.peakRssMiB.median.toFixed(0)} MiB; n=${entry.replay.samples.length}; ${entry.stateDigest}`,
  )
}

function printWrite(entry) {
  const s = entry.summary
  console.log(
    `${entry.rows} rows, ${entry.mutations} rows/transaction: local ack ${s.localAckMs.median.toFixed(1)}/${s.localAckMs.p95.toFixed(1)} ms, ${s.encodedBytes.median} B/transaction, capture ${s.captureMs.median.toFixed(3)} ms, network processes ${s.networkProcesses.join(",")}; peak RSS ${(entry.rssPeakKiB / 1024).toFixed(0)} MiB`,
  )
}

async function git(argv, env = {}) {
  const { stdout } = await run("git", argv, {
    env: { ...process.env, ...env },
    maxBuffer: 64 * 1024 * 1024,
  })
  return stdout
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
