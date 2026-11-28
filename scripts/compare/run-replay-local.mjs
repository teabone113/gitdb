// Local, hermetic before/after benchmark for native journal replay (#23).
//
//   node scripts/compare/run-replay-local.mjs \
//     --before <checkout>/dist --before-rev <sha> \
//     --after dist --after-rev <sha> \
//     [--sizes 10,100,1000] [--samples 15,11,7] [--fixtures <dir>] [--out <file.json>]
//
// Each size is a fixture of 100 rows written as N journal segments (the #3
// commit plan) with no visible snapshot, so every open replays the whole
// journal. It is committed once to a temporary bare remote reached over
// file://. Both implementations open the same remote through the same primed
// bare cache, with the same snapshot policy. Samples alternate which
// implementation goes first. No network remote, credential or user Git
// configuration is involved.
//
// Every Git process is recorded with the store method in progress, so the
// fetch (the only transport and pack step) is reported separately from local
// object retrieval in readMutations and from the engine's replay work.
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises"
import { arch, cpus, platform, release, tmpdir, totalmem } from "node:os"
import { join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { commitPlan } from "../baseline/profiles.mjs"
import { summarize } from "../baseline/stats.mjs"
import { writeJson } from "../benchmark-utils.mjs"
import { pairOrder } from "./compare-stats.mjs"
import { GitSpawnRecorder } from "./git-recorder.mjs"

const run = promisify(execFile)
const ROWS = 100
// Never persist a visible snapshot, so every open replays the journal.
const SNAPSHOT_POLICY = { mode: "interval", mutations: 1_000_000_000 }

const args = parseArgs(process.argv.slice(2))
const sizes = (args.sizes ?? "10,100,1000").split(",").map(Number)
const sampleCounts = (args.samples ?? "15,11,7").split(",").map(Number)
if (sampleCounts.length !== sizes.length) {
  throw new Error("--samples needs one count per --sizes entry")
}
const variants = [
  { dist: required("before"), name: "before", revision: required("before-rev") },
  { dist: required("after"), name: "after", revision: required("after-rev") },
]

applyHermeticGitEnv()
for (const variant of variants) {
  const root = pathToFileURL(`${resolve(variant.dist)}/src/`)
  variant.GitDb = (await import(new URL("index.js", root))).GitDb
  variant.Store = (
    await import(new URL("native-git/native-git-plaintext-store.js", root))
  ).NativeGitPlaintextStore
}
const { LocalPlaintextStore } = await import(
  new URL("storage/local-plaintext-store.js", pathToFileURL(`${resolve(variants[1].dist)}/src/`))
)
const { GitDb: SeedGitDb } = variants[1]

const workRoot = args.fixtures
  ? resolve(args.fixtures)
  : await mkdtemp(join(tmpdir(), "gitdb-replay-bench-"))
await mkdir(workRoot, { recursive: true })
const recorder = await GitSpawnRecorder.create()

const evidence = {
  // Absolute paths are replaced so local directory names never reach evidence.
  command: [
    "node",
    "scripts/compare/run-replay-local.mjs",
    ...process.argv.slice(2).map((arg) => (arg.startsWith("/") ? "<path>" : arg)),
  ],
  environment: await environment(),
  sizes: [],
  snapshotPolicy: SNAPSHOT_POLICY,
  variants: variants.map(({ name, revision }) => ({ name, revision })),
}

for (const [index, segments] of sizes.entries()) {
  const samples = sampleCounts[index]
  const remote = await fixtureRemote(segments)
  const cacheDir = join(workRoot, `cache-${segments}.git`)
  await rm(cacheDir, { force: true, recursive: true })
  // Prime once: the cold fetch is not part of any sample.
  await new variants[1].Store({ cacheDir, remote: remote.url }).readManifest()
  const result = { fixture: remote.fixture, samples, segments, variants: {} }
  for (const variant of variants) result.variants[variant.name] = { samples: [], warmup: [] }
  recorder.install()
  try {
    for (let sample = -1; sample < samples; sample += 1) {
      const order =
        pairOrder(Math.max(sample, 0))[0] === "rest" ? variants : [...variants].reverse()
      for (const variant of order) {
        const measured = await replayOpen(variant, { cacheDir, remote: remote.url })
        result.variants[variant.name][sample < 0 ? "warmup" : "samples"].push(measured)
      }
    }
  } finally {
    recorder.uninstall()
  }
  for (const variant of variants) {
    const entry = result.variants[variant.name]
    entry.summary = summaryOf(entry.samples)
  }
  evidence.sizes.push(result)
  printSize(result)
}

await writeJson(resolve(args.out ?? join(workRoot, "replay-local.json")), evidence)
if (!args.fixtures) await rm(workRoot, { force: true, recursive: true })

async function replayOpen(variant, config) {
  const store = new variant.Store(config)
  const methodMs = {}
  for (const method of ["readManifest", "readVisibleSnapshot", "readMutations"]) {
    const original = store[method].bind(store)
    store[method] = async (...input) => {
      const previous = recorder.storeMethod
      recorder.storeMethod = method
      const startedAt = performance.now()
      try {
        return await original(...input)
      } finally {
        methodMs[method] = (methodMs[method] ?? 0) + performance.now() - startedAt
        recorder.storeMethod = previous
      }
    }
  }
  const mark = recorder.mark()
  const startedAt = performance.now()
  const db = await variant.GitDb.open({ snapshotPolicy: SNAPSHOT_POLICY, store })
  const openMs = performance.now() - startedAt
  const events = recorder.since(mark)
  const rows = await recorder.paused(async () => {
    const [{ n }] = await db.query("SELECT COUNT(*) AS n FROM items")
    return n
  })
  if (rows !== ROWS) throw new Error(`${variant.name} replay restored ${rows} rows, not ${ROWS}`)
  const fetchEvents = events.filter((event) => event.command === "fetch")
  const objectEvents = events.filter((event) => event.storeMethod === "readMutations")
  const storeMs = Object.values(methodMs).reduce((sum, ms) => sum + ms, 0)
  return {
    // Transport and pack work: the single `git fetch` against an unchanged ref.
    fetchMs: sum(fetchEvents.map((event) => event.ms)),
    fetchProcesses: fetchEvents.length,
    // Local object retrieval for replay: wall time of readMutations.
    objectReadMs: methodMs.readMutations ?? 0,
    objectReadProcesses: objectEvents.length,
    objectReadProcessesByCommand: countBy(objectEvents),
    openMs,
    // Engine work: applying the replayed mutations and building indexes.
    engineMs: openMs - storeMs,
    gitProcesses: events.length,
    gitProcessesByCommand: countBy(events),
    readManifestMs: methodMs.readManifest ?? 0,
    readVisibleSnapshotMs: methodMs.readVisibleSnapshot ?? 0,
    rows,
  }
}

function summaryOf(samples) {
  const fields = ["openMs", "objectReadMs", "fetchMs", "engineMs", "readManifestMs"]
  const out = {}
  for (const field of fields) out[field] = summarize(samples.map((sample) => sample[field]))
  out.objectReadProcesses = [...new Set(samples.map((sample) => sample.objectReadProcesses))]
  out.gitProcesses = [...new Set(samples.map((sample) => sample.gitProcesses))]
  out.fetchProcesses = [...new Set(samples.map((sample) => sample.fetchProcesses))]
  return out
}

async function fixtureRemote(segments) {
  const directory = join(workRoot, `fixture-${segments}`)
  const bare = join(workRoot, `remote-${segments}.git`)
  await rm(directory, { force: true, recursive: true })
  await rm(bare, { force: true, recursive: true })
  await mkdir(directory, { recursive: true })
  const db = await SeedGitDb.open({
    snapshotPolicy: SNAPSHOT_POLICY,
    store: new LocalPlaintextStore({ root: directory }),
  })
  for (const sql of commitPlan({ commits: segments, rows: ROWS })) await db.execute(sql)
  const files = (await readdir(join(directory, "gitdb", "v1"))).sort()
  if (files.join(",") !== "log,manifest.json") {
    throw new Error(`fixture ${segments} unexpectedly contains ${files.join(", ")}`)
  }
  const logFiles = await readdir(join(directory, "gitdb", "v1", "log"))
  if (logFiles.length !== segments) {
    throw new Error(`fixture ${segments} has ${logFiles.length} journal segments`)
  }
  const date = "1780000000 +0000"
  const env = { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }
  await git(["init", "--quiet", "--initial-branch=main", directory])
  await git(["-C", directory, "add", "gitdb"])
  await git(["-C", directory, "commit", "--quiet", "--no-verify", "-m", `fixture ${segments}`], env)
  await git(["clone", "--bare", "--quiet", directory, bare])
  const commit = (await git(["--git-dir", bare, "rev-parse", "refs/heads/main"])).trim()
  const tree = (await git(["--git-dir", bare, "rev-parse", "refs/heads/main^{tree}"])).trim()
  return {
    fixture: { commit, journalSegments: logFiles.length, rows: ROWS, tree },
    url: pathToFileURL(bare).href,
  }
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
    GIT_AUTHOR_EMAIL: "gitdb-replay@example.invalid",
    GIT_AUTHOR_NAME: "gitdb-replay",
    GIT_COMMITTER_EMAIL: "gitdb-replay@example.invalid",
    GIT_COMMITTER_NAME: "gitdb-replay",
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

function printSize(result) {
  for (const variant of variants) {
    const { summary, samples } = result.variants[variant.name]
    const ms = (stats) => `${stats.median.toFixed(1)} / ${stats.p95.toFixed(1)}`
    console.log(
      `${result.segments} segments ${variant.name}: open ${ms(summary.openMs)} ms, object read ${ms(summary.objectReadMs)} ms, fetch ${ms(summary.fetchMs)} ms, engine ${ms(summary.engineMs)} ms (median / p95, n=${samples.length}); object-read processes ${summary.objectReadProcesses.join(",")}, git processes ${summary.gitProcesses.join(",")}`,
    )
  }
}

function countBy(events) {
  const out = {}
  for (const event of events) out[event.command] = (out[event.command] ?? 0) + 1
  return out
}

function sum(values) {
  return values.reduce((total, value) => total + value, 0)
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
