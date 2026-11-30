// Structured journal replay benchmark (#36): structured replay against the
// Phase 4 SQL journal on matched #34 fixtures.
//
//   corepack pnpm build
//   node scripts/structured-journal/run-replay.mjs --rev <sha> \
//     [--rows 100,10000,100000] [--segments 10,100,1000] \
//     [--open-samples 7,7,5] [--isolated-iterations 9,7,3] \
//     [--policies never,checkpoint,tail] \
//     [--out evidence/structured-journal/replay-<date>-local.json]
//
// Method:
// - Fixtures: the #3/#34 commit plan (`commitPlan({ rows, commits })`, the
//   keyless `items` table) for every rows x segments pair. The SQL journal is
//   written exactly as #34 does (`seedSqlJournal`: one segment per
//   statement, fixed timestamps). The structured journal runs the same
//   statements through GitDb in structured mode, one write call (one
//   envelope, one sequence) per statement, so both journals cover sequences
//   1..segments. Each is committed once to its own temporary bare remote
//   reached over file://. Every replay must reproduce the plan's logical
//   state digest, computed without any SQL engine (`plannedState`).
// - Snapshot policies (structured): `never` (no checkpoint: full journal
//   replay, the #34 policy), `checkpoint` (interval = segments: one
//   checkpoint at the last sequence, no tail; what `everyMutation` leaves at
//   the head) and `tail` (interval = 90 % of segments: a checkpoint plus a
//   10 % tail). SQL mode is measured with `never` only: its visible snapshot
//   has no types or keys, so it is not a replay base (the #34 baseline policy).
// - Open: a native Git `sync` store opens the remote through a cache primed by
//   a discarded warm-up, one fresh process per sample (peak RSS is that
//   sample's). Phases: layout/manifest read, Git object retrieval (SQL: the
//   whole `readMutations`, which also decodes), decoding, replay, index build.
// - Isolated: the fixture's stored bytes replayed from memory with no Git and
//   no store, `iterations` times in one process after a discarded warm-up.
// No network remote, credential or user Git configuration is involved.
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises"
import { arch, cpus, platform, release, tmpdir, totalmem } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { commitPlan } from "../baseline/profiles.mjs"
import { summarize } from "../baseline/stats.mjs"
import { writeJson } from "../benchmark-utils.mjs"
import { plannedState, SNAPSHOT_POLICY, seedSqlJournal } from "./fixture.mjs"
import { stateDigest } from "./logical-state.mjs"

const run = promisify(execFile)
const here = fileURLToPath(new URL(".", import.meta.url))
const args = parseArgs(process.argv.slice(2))
const dist = resolve(args.dist ?? "dist")
const revision = required("rev")
const rowSizes = list(args.rows ?? "100,10000,100000")
const segmentCounts = list(args.segments ?? "10,100,1000")
const openSamples = list(args["open-samples"] ?? "7,7,5")
const isolatedIterations = list(args["isolated-iterations"] ?? "9,7,3")
const policies = (args.policies ?? "never,checkpoint,tail").split(",")
if (openSamples.length !== rowSizes.length || isolatedIterations.length !== rowSizes.length) {
  throw new Error("--open-samples and --isolated-iterations need one count per --rows entry")
}

/** The #35 legacy structured store seam, in memory (see tests/support/structured-journal.ts). */
class MemoryStructuredStore {
  capabilities = {
    atomicLocal: true,
    atomicVisibleSnapshots: true,
    compaction: false,
    encrypted: false,
    locks: false,
    remote: false,
    structuredJournal: true,
    treeCommits: false,
    visibleSnapshots: false,
  }
  files = new Map()

  async readStructuredLayout() {
    const files = new Map(this.files)
    return {
      manifest: files.get("manifest.json") ?? null,
      readFiles: async (paths) => paths.map((path) => files.get(path) ?? null),
    }
  }

  async commitStructured(publication) {
    const current = this.files.get("manifest.json")
    const sequence = current === undefined ? null : JSON.parse(current).sequence
    if (sequence !== publication.expectedSequence) throw new Error("compare-and-swap failed")
    for (const file of publication.files) this.files.set(file.path, file.content)
    for (const path of publication.removals ?? []) this.files.delete(path)
    this.files.set("manifest.json", publication.manifest)
  }

  // SQL-journal methods a structured store never serves.
  async readManifest() {
    throw new Error("structured store")
  }
  async readMutations() {
    throw new Error("structured store")
  }
  async appendMutation() {
    throw new Error("structured store")
  }
  async writeManifest() {
    throw new Error("structured store")
  }
}

applyHermeticGitEnv()
const { LocalPlaintextStore } = await import(
  new URL("storage/local-plaintext-store.js", pathToFileURL(`${dist}/src/`))
)
const { GitDb } = await import(new URL("index.js", pathToFileURL(`${dist}/src/`)))
const workRoot = await mkdtemp(join(tmpdir(), "gitdb-structured-replay-"))
const evidence = {
  command: [
    "node",
    "scripts/structured-journal/run-replay.mjs",
    ...process.argv.slice(2).map((arg) => (arg.startsWith("/") ? "<path>" : arg)),
  ],
  environment: await environment(),
  fixtures: [],
  method: {
    isolated: "stored bytes replayed from memory, no Git or store, one discarded warm-up",
    open: "native Git sync store, primed file:// cache, fresh process per sample, one discarded warm-up",
    policies: {
      checkpoint: "interval = segments (one checkpoint at the last sequence, no tail)",
      never: SNAPSHOT_POLICY,
      tail: "interval = 0.9 x segments (checkpoint plus a 10% tail)",
    },
  },
  revision,
}

try {
  for (const [rowIndex, rows] of rowSizes.entries()) {
    for (const segments of segmentCounts) {
      const expected = stateDigest(plannedState({ commits: segments, rows })).digest
      const variants = [
        { journal: "sql", policy: "never", snapshotPolicy: SNAPSHOT_POLICY },
        ...policies.map((policy) => ({
          journal: "structured",
          policy,
          snapshotPolicy: policyFor(policy, segments),
        })),
      ]
      for (const variant of variants) {
        const fixture =
          variant.journal === "sql"
            ? await sqlFixture(rows, segments)
            : await structuredFixture(rows, segments, variant.policy, variant.snapshotPolicy)
        const cacheDir = join(
          workRoot,
          `cache-${variant.journal}-${variant.policy}-${rows}-${segments}.git`,
        )
        const samples = []
        for (let sample = -1; sample < openSamples[rowIndex]; sample += 1) {
          const measured = await child([
            "open",
            dist,
            fixture.url,
            cacheDir,
            variant.journal,
            JSON.stringify(variant.snapshotPolicy),
            String(rows),
          ])
          if (measured.stateDigest !== expected) {
            throw new Error(`${variant.journal} ${rows}x${segments} opened ${measured.stateDigest}`)
          }
          if (sample >= 0) samples.push(measured)
        }
        const isolated = await child([
          "isolated",
          dist,
          fixture.directory,
          variant.journal,
          String(rows),
          String(isolatedIterations[rowIndex]),
        ])
        if (isolated.digest !== expected) {
          throw new Error(`isolated ${variant.journal} ${rows}x${segments} gave ${isolated.digest}`)
        }
        const entry = {
          ...fixture.record,
          isolated: { ...isolated, summary: isolatedSummary(isolated.samples) },
          journal: variant.journal,
          open: { samples, summary: openSummary(samples) },
          policy: variant.policy,
          rows,
          segments,
          snapshotPolicy: variant.snapshotPolicy,
          stateDigest: expected,
        }
        evidence.fixtures.push(entry)
        printEntry(entry)
      }
    }
  }
  await writeJson(
    resolve(args.out ?? join("evidence", "structured-journal", `replay-${revision}.json`)),
    evidence,
  )
} finally {
  await rm(workRoot, { force: true, recursive: true })
}

function policyFor(policy, segments) {
  switch (policy) {
    case "never":
      return SNAPSHOT_POLICY
    case "checkpoint":
      return { mode: "interval", mutations: segments }
    case "tail":
      return { mode: "interval", mutations: Math.floor(segments * 0.9) }
    default:
      throw new Error(`unknown policy ${policy}`)
  }
}

async function sqlFixture(rows, segments) {
  const directory = join(workRoot, `fixture-sql-${rows}-${segments}`)
  await mkdir(directory, { recursive: true })
  const startedAt = performance.now()
  const manifest = await seedSqlJournal({
    commits: segments,
    rows,
    store: new LocalPlaintextStore({ root: directory }),
  })
  if (manifest.sequence !== segments) throw new Error("SQL fixture sequence mismatch")
  return await commitFixture(directory, `sql-${rows}-${segments}`, performance.now() - startedAt)
}

/**
 * The plan through GitDb in structured mode on an in-memory structured store
 * (the #35 store seam): every statement is one write call, so one envelope.
 */
async function structuredFixture(rows, segments, policy, snapshotPolicy) {
  const directory = join(workRoot, `fixture-structured-${policy}-${rows}-${segments}`)
  const store = new MemoryStructuredStore()
  const startedAt = performance.now()
  const db = await GitDb.open({ snapshotPolicy, store })
  for (const sql of commitPlan({ commits: segments, rows })) await db.execute(sql)
  const seedMs = performance.now() - startedAt
  for (const [path, content] of store.files) {
    const target = join(directory, "gitdb", "v1", path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content)
  }
  const manifest = JSON.parse(store.files.get("manifest.json"))
  if (manifest.sequence !== segments) throw new Error("structured fixture sequence mismatch")
  return await commitFixture(directory, `structured-${policy}-${rows}-${segments}`, seedMs, {
    checkpoint: manifest.journal.checkpoint,
    listedSegments: manifest.logSegments.length,
  })
}

async function commitFixture(directory, label, seedMs, extra = {}) {
  const base = join(directory, "gitdb", "v1")
  const files = await listFiles(base)
  const bytes = {}
  for (const path of files) {
    const size = (await stat(join(base, path))).size
    const group =
      path === "manifest.json"
        ? "manifest"
        : /^log\/checkpoint/.test(path)
          ? "checkpoint"
          : path.startsWith("log/")
            ? "journal"
            : "visibleSnapshot"
    bytes[group] = (bytes[group] ?? 0) + size
  }
  const journalSizes = []
  for (const path of files.filter((file) => /^log\/[0-9]{20}\./.test(file))) {
    journalSizes.push((await stat(join(base, path))).size)
  }
  const bare = join(workRoot, `remote-${label}.git`)
  const date = "1780000000 +0000"
  const env = { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }
  await git(["init", "--quiet", "--initial-branch=main", directory])
  await git(["-C", directory, "add", "gitdb"])
  await git(["-C", directory, "commit", "--quiet", "--no-verify", "-m", `fixture ${label}`], env)
  await git(["clone", "--bare", "--quiet", directory, bare])
  return {
    directory,
    record: {
      bytes,
      bytesPerSegment: summarize(journalSizes),
      commit: (await git(["--git-dir", bare, "rev-parse", "refs/heads/main"])).trim(),
      files: files.length,
      seedMs,
      ...extra,
    },
    url: pathToFileURL(bare).href,
  }
}

async function listFiles(base, prefix = "") {
  const out = []
  for (const entry of await readdir(join(base, prefix), { withFileTypes: true })) {
    const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) out.push(...(await listFiles(base, path)))
    else out.push(path)
  }
  return out.sort()
}

async function child(argv) {
  const { stdout } = await run(process.execPath, [join(here, "replay-child.mjs"), ...argv], {
    env: process.env,
    maxBuffer: 256 * 1024 * 1024,
  })
  return JSON.parse(stdout.trim().split("\n").at(-1))
}

function openSummary(samples) {
  const pick = (read) => summarize(samples.map(read))
  const diagnostic = (field) => pick((sample) => sample.diagnostics?.[field] ?? 0)
  return {
    decodeMs: diagnostic("decodeMs"),
    digestMs: diagnostic("digestMs"),
    engineMs: pick((sample) => sample.engineMs),
    equalityIndexMs: diagnostic("equalityIndexMs"),
    gitProcesses: [...new Set(samples.map((sample) => sample.gitProcesses))],
    heapUsedMiB: pick((sample) => sample.heapUsedBytes / 1024 ** 2),
    indexMs: diagnostic("indexMs"),
    layoutMs: pick((sample) => sample.layoutMs),
    networkProcesses: [...new Set(samples.map((sample) => sample.networkProcesses ?? null))],
    openMs: pick((sample) => sample.openMs),
    peakRssMiB: pick((sample) => sample.rssAfterOpenKiB / 1024),
    replayMs: diagnostic("replayMs"),
    retrievalMs: pick((sample) => sample.retrievalMs),
    rssBeforeOpenMiB: pick((sample) => sample.rssBeforeKiB / 1024),
    structuredBytes: [...new Set(samples.map((sample) => sample.diagnostics?.bytes ?? null))],
    visibleSnapshotMs: pick((sample) => sample.visibleSnapshotMs),
  }
}

function isolatedSummary(samples) {
  const pick = (read) => summarize(samples.map(read))
  const total = (sample) => sample.totalMs ?? sample.decodeMs + sample.replayMs
  return {
    decodeMs: pick((sample) => sample.decodeMs),
    digestMs: pick((sample) => sample.digestMs ?? 0),
    equalityIndexMs: pick((sample) => sample.equalityIndexMs),
    indexMs: pick((sample) => sample.indexMs ?? 0),
    operationsPerSecond: pick((sample) => (sample.operations * 1000) / total(sample)),
    replayMs: pick((sample) => sample.replayMs),
    totalMs: pick(total),
  }
}

function printEntry(entry) {
  const o = entry.open.summary
  const i = entry.isolated.summary
  const ms = (stats) => `${stats.median.toFixed(1)}/${stats.p95.toFixed(1)}`
  console.log(
    `${entry.journal}/${entry.policy} ${entry.rows}x${entry.segments}: open ${ms(o.openMs)} ms (layout ${ms(o.layoutMs)}, retrieval ${ms(o.retrievalMs)}, engine ${ms(o.engineMs)}); isolated ${ms(i.totalMs)} ms; peak RSS ${o.peakRssMiB.median.toFixed(0)} MiB; n=${entry.open.samples.length}`,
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
