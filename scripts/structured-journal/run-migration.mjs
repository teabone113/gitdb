// Migration benchmark (#37): SQL → structured (checkpoint) and structured →
// SQL (reconstruction) on the matched #34 fixtures.
//
//   corepack pnpm build
//   node scripts/structured-journal/run-migration.mjs --rev <sha> \
//     [--rows 100,10000,100000] [--segments 10,100,1000] [--samples 3,3,2] \
//     [--out evidence/structured-journal/migration-<date>-local.json]
//
// Method:
// - Fixture: the #3/#34 commit plan (`commitPlan({ rows, commits })`, the
//   keyless `items` table) as a SQL journal written exactly as #34 does
//   (`seedSqlJournal`, one segment per statement, fixed timestamps), committed
//   once to `refs/heads/main` of a temporary bare remote reached over file://.
//   The expected digest is the plan's engine-free state digest
//   (`plannedState`).
// - Each sample is a fresh process (`migration-child.mjs`) with fresh caches:
//   `toStructured` migrates main to a new ref `refs/gitdb-data/s<n>`, then
//   `toSql` migrates that structured ref to a new ref `refs/gitdb-data/q<n>`.
//   Both are timed end to end (fetch, materialize, build, stage, verify,
//   publish) and by phase (`GitDbMigrationResult.timings`); peak RSS is the
//   process's. The published target is then opened cold by an ordinary
//   reader and its digest must equal the plan's, or the run aborts.
// - Bytes: blob bytes under the database prefix at the source and each
//   target commit (`git ls-tree -r -l`), by kind.
// No network remote, credential or user Git configuration is involved.
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { arch, cpus, platform, release, tmpdir, totalmem } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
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
const sampleCounts = list(args.samples ?? "3,3,2")
if (sampleCounts.length !== rowSizes.length) throw new Error("--samples needs one count per --rows")

applyHermeticGitEnv()
const { LocalPlaintextStore } = await import(
  new URL("storage/local-plaintext-store.js", pathToFileURL(`${dist}/src/`))
)
const workRoot = await mkdtemp(join(tmpdir(), "gitdb-structured-migration-"))
const evidence = {
  command: [
    "node",
    "scripts/structured-journal/run-migration.mjs",
    ...process.argv.slice(2).map((arg) => (arg.startsWith("/") ? "<path>" : arg)),
  ],
  environment: await environment(),
  fixtures: [],
  method: {
    fixture:
      "#34 commit plan as a SQL journal (seedSqlJournal), one commit on a file:// bare remote",
    sample:
      "fresh process and caches; toStructured main -> new ref, then toSql that ref -> new ref",
    verification: "every published target reopened cold; its digest must equal the plan's",
  },
  revision,
}

try {
  for (const [rowIndex, rows] of rowSizes.entries()) {
    for (const segments of segmentCounts) {
      const expected = stateDigest(plannedState({ commits: segments, rows })).digest
      const fixture = await sqlFixture(rows, segments)
      const samples = { toSql: [], toStructured: [] }
      for (let sample = 0; sample < sampleCounts[rowIndex]; sample += 1) {
        const work = join(workRoot, `work-${rows}-${segments}-${sample}`)
        await mkdir(work, { recursive: true })
        const structuredRef = `refs/gitdb-data/s${sample}`
        const sqlRef = `refs/gitdb-data/q${sample}`
        const forward = await child([
          "toStructured",
          dist,
          fixture.url,
          join(work, "forward"),
          "refs/heads/main",
          structuredRef,
        ])
        const back = await child([
          "toSql",
          dist,
          fixture.url,
          join(work, "back"),
          structuredRef,
          sqlRef,
        ])
        for (const [label, measured] of [
          ["toStructured", forward],
          ["toSql", back],
        ]) {
          if (measured.stateDigest !== expected || measured.targetDigest !== expected) {
            throw new Error(
              `${label} ${rows}x${segments}: digests ${measured.stateDigest} / ${measured.targetDigest}, expected ${expected}`,
            )
          }
        }
        forward.targetBytes = await prefixBytes(fixture.bare, forward.targetRevision)
        back.targetBytes = await prefixBytes(fixture.bare, back.targetRevision)
        samples.toStructured.push(forward)
        samples.toSql.push(back)
        await rm(work, { force: true, recursive: true })
      }
      const entry = {
        rows,
        segments,
        source: fixture.record,
        stateDigest: expected,
        toSql: { samples: samples.toSql, summary: summary(samples.toSql) },
        toStructured: { samples: samples.toStructured, summary: summary(samples.toStructured) },
      }
      evidence.fixtures.push(entry)
      printEntry(entry)
    }
  }
  await writeJson(
    resolve(args.out ?? join("evidence", "structured-journal", `migration-${revision}.json`)),
    evidence,
  )
} finally {
  await rm(workRoot, { force: true, recursive: true })
}

async function sqlFixture(rows, segments) {
  const directory = join(workRoot, `fixture-sql-${rows}-${segments}`)
  await mkdir(directory, { recursive: true })
  const manifest = await seedSqlJournal({
    commits: segments,
    rows,
    store: new LocalPlaintextStore({ root: directory }),
  })
  if (manifest.sequence !== segments) throw new Error("SQL fixture sequence mismatch")
  const bare = join(workRoot, `remote-${rows}-${segments}.git`)
  const date = "1780000000 +0000"
  const env = { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }
  await git(["init", "--quiet", "--initial-branch=main", directory])
  await git(["-C", directory, "add", "gitdb"])
  await git(["-C", directory, "commit", "--quiet", "--no-verify", "-m", "fixture"], env)
  await git(["clone", "--bare", "--quiet", directory, bare])
  const commit = (await git(["--git-dir", bare, "rev-parse", "refs/heads/main"])).trim()
  return {
    bare,
    record: { bytes: await prefixBytes(bare, commit), commit, sequence: manifest.sequence },
    url: pathToFileURL(bare).href,
  }
}

/** Blob bytes under gitdb/v1 at `commit`, by kind. */
async function prefixBytes(bare, commit) {
  const listed = await git(["--git-dir", bare, "ls-tree", "-r", "-l", commit, "--", "gitdb/v1/"])
  const bytes = { files: 0, total: 0 }
  for (const line of listed.split("\n").filter((entry) => entry !== "")) {
    const [meta, path] = line.split("\t")
    const size = Number(meta.trim().split(/\s+/)[3])
    const relative = path.slice("gitdb/v1/".length)
    const group =
      relative === "manifest.json"
        ? "manifest"
        : relative.startsWith("log/checkpoint")
          ? "checkpoint"
          : relative.startsWith("log/")
            ? "journal"
            : "visibleSnapshot"
    bytes[group] = (bytes[group] ?? 0) + size
    bytes.total += size
    bytes.files += 1
  }
  return bytes
}

function summary(samples) {
  const pick = (read) => summarize(samples.map(read))
  return {
    buildMs: pick((sample) => sample.timings.buildMs),
    documents: [...new Set(samples.map((sample) => sample.documents))],
    peakRssMiB: pick((sample) => sample.rssAfterKiB / 1024),
    publishMs: pick((sample) => sample.timings.publishMs),
    sourceMs: pick((sample) => sample.timings.sourceMs),
    stageMs: pick((sample) => sample.timings.stageMs),
    targetBytes: [...new Set(samples.map((sample) => sample.targetBytes.total))],
    targetSequence: [...new Set(samples.map((sample) => sample.targetSequence))],
    totalMs: pick((sample) => sample.totalMs),
    verifyMs: pick((sample) => sample.timings.verifyMs),
  }
}

function printEntry(entry) {
  const ms = (stats) => `${stats.median.toFixed(0)}/${stats.p95.toFixed(0)}`
  for (const direction of ["toStructured", "toSql"]) {
    const s = entry[direction].summary
    console.log(
      `${direction} ${entry.rows}x${entry.segments}: total ${ms(s.totalMs)} ms (source ${ms(s.sourceMs)}, build ${ms(s.buildMs)}, stage ${ms(s.stageMs)}, verify ${ms(s.verifyMs)}, publish ${ms(s.publishMs)}); bytes ${entry.source.bytes.total} -> ${s.targetBytes.join(",")}; peak RSS ${s.peakRssMiB.median.toFixed(0)} MiB; n=${entry[direction].samples.length}`,
    )
  }
}

async function child(argv) {
  const { stdout } = await run(process.execPath, [join(here, "migration-child.mjs"), ...argv], {
    env: process.env,
    maxBuffer: 256 * 1024 * 1024,
  })
  return JSON.parse(stdout.trim().split("\n").at(-1))
}

async function git(argv, env = {}) {
  const { stdout } = await run("git", argv, {
    env: { ...process.env, ...env },
    maxBuffer: 256 * 1024 * 1024,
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
