// Cross-database transaction preparation benchmark (#30).
//
//   corepack pnpm build && node --expose-gc scripts/multi-ref/bench-group-staging.mjs \
//     [--refs 1,2,5,10] [--mutations 1,10,100] [--samples 15] [--warmup 2] [--out evidence/multi-ref]
//     [--dist <built dist directory>]
//
// `--dist` runs against another build (for example of the revision before
// #30); when that build has no cross-database staging, only the single-ref
// baseline cells (R = 1) are measured.
//
// Hermetic: one temporary bare remote over file://, one shared bare cache.
//
// Fixture: 10 database refs `refs/gitdb-bench/staging/r<i>`, each starting
// at the default branch commit (README and two unrelated files, one under
// the database prefix) and initialized by GitDB (remoteAuthoritative,
// initialize "ifMissing"), with the `items` table and 20 seed rows written in
// one transaction. Snapshot policy `everyMutation` (the default), so every
// candidate carries its due visible snapshot. 200 further refs on the remote
// are never touched (preparation runs no network operation).
//
// Workload per cell (R refs, M mutations): one transaction that inserts M
// new rows (unique ids per sample) into each of the R participants.
//
// Measured: preparation, from the call until the candidates are staged,
// read back and checked (the moment a group publication would push):
// - group: `stageCrossDatabaseTransaction` over R handles with a publisher
//   that records the time and refuses, so nothing is published, every
//   candidate is discarded and the fixture never changes;
// - baseline (R = 1 only): the ordinary single-ref `db.transaction` on a
//   matched handle of the same ref and cache, through a store wrapper whose
//   staged `publish()` records the time and refuses the same way.
// Group and baseline alternate which runs first in each sample.
//
// Per sample: wall time (ms), Git processes spawned (a logging `gitBinary`
// wrapper), network operations among them, peak heap and RSS above the
// pre-sample level (sampled every 2 ms; GC forced before each sample).
import { execFile } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { arch, cpus, platform, release, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { z } from "zod"
import { summarize } from "../baseline/stats.mjs"

const run = promisify(execFile)
const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)))
const args = process.argv.slice(2)
const option = (name, fallback) => {
  const index = args.indexOf(name)
  return index === -1 ? fallback : args[index + 1]
}
const list = (value) => value.split(",").map((item) => Number.parseInt(item, 10))
const REFS = list(option("--refs", "1,2,5,10"))
const MUTATIONS = list(option("--mutations", "1,10,100"))
const SAMPLES = Number.parseInt(option("--samples", "15"), 10)
const WARMUP = Number.parseInt(option("--warmup", "2"), 10)
const outDir = resolve(repoRoot, option("--out", "evidence/multi-ref"))
const FLEET = Math.max(...REFS)
const UNTOUCHED_REFS = 200

const dist = resolve(repoRoot, option("--dist", "dist"))
const importDist = async (path) => await import(`${dist}/src/${path}`)
const { defineTable, GitDb, NativeGitPlaintextStore } = await importDist("index.js")
const staging = await importDist("gitdb/cross-database.js").catch(() => null)
const participant = await importDist("storage/group-participant.js").catch(() => null)
const stageCrossDatabaseTransaction = staging?.stageCrossDatabaseTransaction ?? null
const GROUP_PARTICIPANT = participant?.GROUP_PARTICIPANT ?? Symbol("absent")
const groupParticipantOf = participant?.groupParticipantOf ?? (() => null)

const Item = defineTable({
  columns: { id: "STRING", n: "INT", payload: "STRING" },
  name: "items",
  primaryKey: "id",
  row: z.object({ id: z.string(), n: z.number(), payload: z.string() }),
})

const env = {
  GIT_AUTHOR_EMAIL: "bench@gitdb.invalid",
  GIT_AUTHOR_NAME: "GitDB bench",
  GIT_COMMITTER_EMAIL: "bench@gitdb.invalid",
  GIT_COMMITTER_NAME: "GitDB bench",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
}
Object.assign(process.env, env)

const scratch = await mkdtemp(join(tmpdir(), "gitdb-group-staging-bench-"))
const log = join(scratch, "git.log")
const wrapper = join(scratch, "git-wrapper.sh")
const realGit = (await run("sh", ["-c", "command -v git"])).stdout.trim()
await writeFile(wrapper, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${realGit}' "$@"\n`)
await chmod(wrapper, 0o755)
const NETWORK = /(?:^| )(fetch|push|ls-remote|upload-pack|receive-pack)(?: |$)/

async function logLines() {
  try {
    return (await readFile(log, "utf8")).split("\n").filter(Boolean)
  } catch {
    return []
  }
}

async function git(gitArgs, options = {}) {
  const { stdout } = await run(realGit, gitArgs, { maxBuffer: 64 * 1024 * 1024, ...options })
  return stdout.trim()
}

class Prepared extends Error {}

/** Runs `action` (which must end in `Prepared` once preparation is done) and measures it. */
async function measure(action) {
  const before = (await logLines()).length
  globalThis.gc?.()
  const base = process.memoryUsage()
  let peakHeap = base.heapUsed
  let peakRss = base.rss
  const timer = setInterval(() => {
    const now = process.memoryUsage()
    peakHeap = Math.max(peakHeap, now.heapUsed)
    peakRss = Math.max(peakRss, now.rss)
  }, 2)
  const started = performance.now()
  let preparedAt = null
  try {
    await action((at) => {
      preparedAt = at
    })
    throw new Error("preparation did not reach the publication step")
  } catch (error) {
    if (!(error instanceof Prepared)) throw error
  } finally {
    clearInterval(timer)
  }
  const now = process.memoryUsage()
  peakHeap = Math.max(peakHeap, now.heapUsed)
  peakRss = Math.max(peakRss, now.rss)
  const lines = (await logLines()).slice(before)
  return {
    gitProcesses: lines.length,
    ms: (preparedAt ?? performance.now()) - started,
    network: lines.filter((line) => NETWORK.test(line)).length,
    peakHeapDeltaBytes: peakHeap - base.heapUsed,
    peakRssDeltaBytes: peakRss - base.rss,
  }
}

/** A store wrapper whose staged candidates refuse `publish()` after recording the time. */
function baselineStore(store, onPrepared) {
  const wrap = (pinned) => {
    const stage = pinned.stage
    if (stage === undefined) return pinned
    return {
      ...pinned,
      stage: async (candidate) => {
        const staged = await stage(candidate)
        return {
          ...staged,
          publish: async () => {
            onPrepared.current?.(performance.now())
            throw new Prepared("prepared")
          },
        }
      },
    }
  }
  return {
    [GROUP_PARTICIPANT]: () => groupParticipantOf(store),
    appendMutation: async (mutation) => await store.appendMutation(mutation),
    capabilities: store.capabilities,
    pinRevision: async (input) => wrap(await store.pinRevision(input)),
    readManifest: async () => await store.readManifest(),
    readMutations: async (segments) => await store.readMutations(segments),
    writeManifest: async (manifest) => await store.writeManifest(manifest),
  }
}

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

const remoteDir = join(scratch, "remote.git")
await git(["init", "--bare", "--quiet", "--initial-branch=main", remoteDir])
const blob = async (content) =>
  (
    await new Promise((done, fail) => {
      const child = execFile(
        realGit,
        ["--git-dir", remoteDir, "hash-object", "-w", "--stdin"],
        (error, stdout) => (error ? fail(error) : done(stdout)),
      )
      child.stdin.end(content)
    })
  ).trim()
const mktree = async (lines) =>
  (
    await new Promise((done, fail) => {
      const child = execFile(realGit, ["--git-dir", remoteDir, "mktree"], (error, stdout) =>
        error ? fail(error) : done(stdout),
      )
      child.stdin.end(lines)
    })
  ).trim()
const notice = await mktree(`100644 blob ${await blob("owned by another tool\n")}\tNOTICE\n`)
const docs = await mktree(`100644 blob ${await blob("# Shared notes\n")}\tnotes.md\n`)
const root = await mktree(
  [
    `100644 blob ${await blob("# fixture\n")}\tREADME.md`,
    `040000 tree ${docs}\tdocs`,
    `040000 tree ${notice}\tgitdb`,
    "",
  ].join("\n"),
)
const initial = await git(["--git-dir", remoteDir, "commit-tree", root, "-m", "initial"])
await git(["--git-dir", remoteDir, "update-ref", "refs/heads/main", initial])
const refs = Array.from({ length: FLEET }, (_, i) => `refs/gitdb-bench/staging/r${i}`)
for (const ref of refs) await git(["--git-dir", remoteDir, "update-ref", ref, initial])
for (let i = 0; i < UNTOUCHED_REFS; i += 1) {
  await git(["--git-dir", remoteDir, "update-ref", `refs/gitdb-bench/other/o${i}`, initial])
}
const url = `file://${remoteDir}`
const cacheDir = join(scratch, "cache.git")
const nativeStore = (ref) =>
  new NativeGitPlaintextStore({
    cacheDir,
    gitBinary: wrapper,
    publication: "remoteAuthoritative",
    ref,
    remote: url,
  })
const handles = []
for (const ref of refs) {
  const db = await GitDb.open({
    initialize: "ifMissing",
    store: nativeStore(ref),
    syncSchema: true,
    tables: [Item],
  })
  await db.transaction(async (tx) => {
    for (let i = 0; i < 20; i += 1) {
      await tx.execute(
        `INSERT INTO items (id, n, payload) VALUES ('seed-${i}', ${i}, 'seed payload ${i}')`,
      )
    }
  })
  handles.push(db)
}
const onPrepared = { current: null }
const baseline = await GitDb.open({ store: baselineStore(nativeStore(refs[0]), onPrepared) })

let sampleCounter = 0
const insertions = (mutations) => {
  sampleCounter += 1
  return Array.from(
    { length: mutations },
    (_, i) =>
      `INSERT INTO items (id, n, payload) VALUES ('s${sampleCounter}-${i}', ${i}, 'payload ${sampleCounter} ${i}')`,
  )
}

async function groupSample(refCount, mutations) {
  const participants = Object.fromEntries(handles.slice(0, refCount).map((db, i) => [`p${i}`, db]))
  const statements = insertions(mutations)
  return await measure(async (prepared) => {
    await stageCrossDatabaseTransaction(
      participants,
      async (tx) => {
        for (const participant of Object.values(tx)) {
          for (const sql of statements) await participant.execute(sql)
        }
      },
      {
        publisher: {
          publish: async () => {
            prepared(performance.now())
            throw new Prepared("prepared")
          },
        },
      },
    )
  })
}

async function baselineSample(mutations) {
  const statements = insertions(mutations)
  return await measure(async (prepared) => {
    onPrepared.current = prepared
    try {
      await baseline.transaction(async (tx) => {
        for (const sql of statements) await tx.execute(sql)
      })
    } finally {
      onPrepared.current = null
    }
  })
}

function summary(samples) {
  return {
    gitProcesses: summarize(samples.map((s) => s.gitProcesses)),
    ms: summarize(samples.map((s) => s.ms)),
    network: summarize(samples.map((s) => s.network)),
    peakHeapDeltaBytes: summarize(samples.map((s) => s.peakHeapDeltaBytes)),
    peakRssDeltaBytes: summarize(samples.map((s) => s.peakRssDeltaBytes)),
  }
}

const results = []
for (const mutations of MUTATIONS) {
  for (const refCount of REFS) {
    const withBaseline = refCount === 1
    const withGroup = stageCrossDatabaseTransaction !== null
    if (!withGroup && !withBaseline) continue
    const group = []
    const base = []
    for (let i = 0; i < WARMUP + SAMPLES; i += 1) {
      const order = withBaseline && i % 2 === 1 ? ["baseline", "group"] : ["group", "baseline"]
      for (const which of order) {
        if (which === "group" && withGroup) {
          const sample = await groupSample(refCount, mutations)
          if (i >= WARMUP) group.push(sample)
        } else if (withBaseline) {
          const sample = await baselineSample(mutations)
          if (i >= WARMUP) base.push(sample)
        }
      }
    }
    const cell = {
      mutations,
      refs: refCount,
      samples: { ...(withGroup ? { group } : {}), ...(withBaseline ? { baseline: base } : {}) },
      summary: {
        ...(withGroup ? { group: summary(group) } : {}),
        ...(withBaseline ? { baseline: summary(base) } : {}),
      },
    }
    results.push(cell)
    const line = withGroup
      ? `refs=${refCount} mutations=${mutations}: group ${cell.summary.group.ms.median.toFixed(1)} / ${cell.summary.group.ms.p95.toFixed(1)} ms, git ${cell.summary.group.gitProcesses.median}`
      : `refs=${refCount} mutations=${mutations}:`
    console.error(
      withBaseline
        ? `${line}; baseline ${cell.summary.baseline.ms.median.toFixed(1)} / ${cell.summary.baseline.ms.p95.toFixed(1)} ms, git ${cell.summary.baseline.gitProcesses.median}`
        : line,
    )
  }
}

// The fixture never changed: every candidate was discarded.
for (const ref of refs) {
  const rows = await GitDb.open({ freshness: "cached", store: nativeStore(ref) })
  if ((await rows.query("SELECT * FROM items")).length !== 20) {
    throw new Error(`fixture ref ${ref} changed during the benchmark`)
  }
}
const leftover = (
  await git(["--git-dir", cacheDir, "for-each-ref", "--format=%(refname)", "refs/gitdb/"])
)
  .split("\n")
  .filter((ref) => ref.includes("/candidate/"))

// The revision of the build measured: the checkout holding `dist`.
const sourceRoot = resolve(dist, "..")
const revision = await git(["-C", sourceRoot, "rev-parse", "HEAD"])
const dirty = (await git(["-C", sourceRoot, "status", "--porcelain", "--", "src"])) !== ""
const gitVersion = await git(["--version"])
const stamp = new Date()
  .toISOString()
  .replace(/[-:]/g, "")
  .replace(/\.\d+Z$/, "Z")
await mkdir(outDir, { recursive: true })
const file = join(outDir, `${stamp}-local-group-staging.json`)
await writeFile(
  file,
  `${JSON.stringify(
    {
      command:
        `node --expose-gc scripts/multi-ref/bench-group-staging.mjs ${args.join(" ")}`.trim(),
      dist,
      groupStaging: stageCrossDatabaseTransaction !== null,
      environment: {
        arch: arch(),
        cpu: cpus()[0]?.model,
        cpus: cpus().length,
        git: gitVersion,
        node: process.version,
        os: `${platform()} ${release()}`,
        transport: "file:// local bare remote",
      },
      fixture: {
        participantRefs: FLEET,
        seedRowsPerRef: 20,
        snapshotPolicy: "everyMutation",
        untouchedRemoteRefs: UNTOUCHED_REFS,
      },
      gcExposed: typeof globalThis.gc === "function",
      leftoverCandidateRefs: leftover.length,
      results,
      revision,
      samples: SAMPLES,
      warmup: WARMUP,
      worktreeDirty: dirty,
    },
    null,
    2,
  )}\n`,
)
await rm(scratch, { force: true, recursive: true })
console.log(file)
