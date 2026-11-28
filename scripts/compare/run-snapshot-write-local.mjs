// Local, hermetic before/after benchmark for linear visible-page sizing (#22)
// at the transaction level, complementing the encoder-only timings in
// evidence/linear-page-sizing/.
//
//   node scripts/compare/run-snapshot-write-local.mjs \
//     --before <checkout>/dist --before-rev <sha> \
//     --after <checkout>/dist --after-rev <sha> \
//     [--profiles p1-small,p2-rows] [--samples 15,7] [--out <file.json>]
//
// Each profile is the #3 fixture (seeded with the unmodified commit plan) in a
// temporary bare remote over file://. Both implementations get their own
// branch at the same fixture commit and their own primed writer cache, use
// Phase 1 synchronous publication with `{ mode: "everyMutation" }` snapshots
// and the default 4 MiB page, and run identical single-row UPDATEs, one sample
// at a time with alternating order. The store methods (commitBatch, the
// visible-snapshot write) and every Git process are timed, so the snapshot
// encode, local Git and push are reported apart. No network remote, credential
// or user Git configuration is involved.
import { execFile } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { arch, cpus, platform, release, tmpdir, totalmem } from "node:os"
import { join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { seedFixture } from "../baseline/fixtures.mjs"
import { profileById, TABLE_NAME } from "../baseline/profiles.mjs"
import { summarize } from "../baseline/stats.mjs"
import { writeJson } from "../benchmark-utils.mjs"
import { pairOrder } from "./compare-stats.mjs"
import { GitSpawnRecorder } from "./git-recorder.mjs"

const run = promisify(execFile)
const SNAPSHOT_POLICY = { mode: "everyMutation" }

const args = parseArgs(process.argv.slice(2))
const profiles = (args.profiles ?? "p1-small,p2-rows").split(",").map((id) => profileById(id))
const sampleCounts = (args.samples ?? "15,7").split(",").map(Number)
if (sampleCounts.length !== profiles.length) {
  throw new Error("--samples needs one count per --profiles entry")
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

const workRoot = await mkdtemp(join(tmpdir(), "gitdb-snapshot-write-bench-"))
const recorder = await GitSpawnRecorder.create()
const evidence = {
  command: [
    "node",
    "scripts/compare/run-snapshot-write-local.mjs",
    ...process.argv.slice(2).map((arg) => (arg.startsWith("/") ? "<path>" : arg)),
  ],
  environment: await environment(),
  pageSizeBytes: "store default (4 MiB) on both",
  profiles: [],
  publication: "sync (Phase 1)",
  snapshotPolicy: SNAPSHOT_POLICY,
  variants: variants.map(({ name, revision }) => ({ name, revision })),
}

try {
  for (const [index, profile] of profiles.entries()) {
    const samples = sampleCounts[index]
    const fixtureDir = join(workRoot, `fixture-${profile.id}`)
    const seeded = await seedFixture({ directory: fixtureDir, profile })
    const remoteDir = join(workRoot, `remote-${profile.id}.git`)
    await git(["init", "--bare", "--quiet", remoteDir])
    const result = {
      fixture: {
        commitCount: seeded.commitCount,
        manifestSequence: seeded.manifestSequence,
        profile: profile.id,
        rows: profile.rows,
      },
      samples,
      variants: {},
    }
    const writers = {}
    for (const variant of variants) {
      const branch = `bench/${profile.id}/${variant.name}`
      await git([
        "-C",
        fixtureDir,
        "push",
        "--quiet",
        remoteDir,
        `${seeded.commitSha}:refs/heads/${branch}`,
      ])
      const store = new variant.Store({
        branch,
        cacheDir: join(workRoot, `cache-${profile.id}-${variant.name}.git`),
        remote: pathToFileURL(remoteDir).href,
      })
      const methodMs = instrument(store)
      const db = await variant.GitDb.open({ snapshotPolicy: SNAPSHOT_POLICY, store })
      writers[variant.name] = { db, methodMs }
      result.variants[variant.name] = { samples: [], warmup: [] }
    }
    recorder.install()
    try {
      let revision = 3_000_000
      for (let sample = -1; sample < samples; sample += 1) {
        const order =
          pairOrder(Math.max(sample, 0))[0] === "rest" ? variants : [...variants].reverse()
        const target = `p${(sample + 1) % profile.rows}`
        revision += 1
        for (const variant of order) {
          const measured = await writeOnce(writers[variant.name], target, revision)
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
    evidence.profiles.push(result)
    print(result)
  }
} finally {
  await rm(workRoot, { force: true, recursive: true })
}
await writeJson(resolve(required("out")), evidence)

function instrument(store) {
  const methodMs = {}
  for (const method of ["commitBatch", "writeVisibleSnapshot", "readManifest"]) {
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
  return methodMs
}

async function writeOnce(writer, id, revision) {
  for (const key of Object.keys(writer.methodMs)) writer.methodMs[key] = 0
  const mark = recorder.mark()
  const startedAt = performance.now()
  await writer.db.execute(`UPDATE ${TABLE_NAME} SET revision = ${revision} WHERE id = '${id}'`)
  const ms = performance.now() - startedAt
  const events = recorder.since(mark)
  const snapshotEvents = events.filter((event) => event.storeMethod === "writeVisibleSnapshot")
  const snapshotGitMs = sum(snapshotEvents.map((event) => event.ms))
  const snapshotMs = writer.methodMs.writeVisibleSnapshot ?? 0
  const error = writer.db.getEngine().getLastVisibleSnapshotError()
  if (error !== undefined) throw new Error(`visible snapshot write failed: ${error.message}`)
  return {
    commitBatchMs: writer.methodMs.commitBatch ?? 0,
    gitProcesses: events.length,
    ms,
    pushMs: sum(events.filter((event) => event.command === "push").map((event) => event.ms)),
    pushes: events.filter((event) => event.command === "push").length,
    // Snapshot work outside Git processes: encoding pages, indexes and checkpoint.
    snapshotEncodeMs: Math.max(0, snapshotMs - snapshotGitMs),
    snapshotGitMs,
    snapshotWriteMs: snapshotMs,
  }
}

function summaryOf(samples) {
  const out = {}
  for (const field of [
    "ms",
    "commitBatchMs",
    "snapshotWriteMs",
    "snapshotEncodeMs",
    "snapshotGitMs",
    "pushMs",
  ]) {
    out[field] = summarize(samples.map((sample) => sample[field]))
  }
  out.gitProcesses = [...new Set(samples.map((sample) => sample.gitProcesses))]
  out.pushes = [...new Set(samples.map((sample) => sample.pushes))]
  return out
}

function print(result) {
  for (const variant of variants) {
    const { summary } = result.variants[variant.name]
    const ms = (stats) => `${stats.median.toFixed(1)} / ${stats.p95.toFixed(1)}`
    console.log(
      `${result.fixture.profile} ${variant.name}: write ${ms(summary.ms)} ms, snapshot write ${ms(summary.snapshotWriteMs)} ms, of which encode ${ms(summary.snapshotEncodeMs)} ms (median / p95, n=${result.samples})`,
    )
  }
}

async function git(argv) {
  const { stdout } = await run("git", argv, { maxBuffer: 64 * 1024 * 1024 })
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
    GIT_AUTHOR_EMAIL: "gitdb-snapshot-write@example.invalid",
    GIT_AUTHOR_NAME: "gitdb-snapshot-write",
    GIT_COMMITTER_EMAIL: "gitdb-snapshot-write@example.invalid",
    GIT_COMMITTER_NAME: "gitdb-snapshot-write",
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
