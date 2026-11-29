// Durable group recovery benchmark (#32), hermetic.
//
//   corepack pnpm build && node scripts/multi-ref/bench-group-recovery.mjs \
//     [--refs 2,5,10] [--samples 15] [--warmup 2] [--out evidence/multi-ref]
//
// Transport: Git's local transport (file://) to a temporary bare remote with
// reftable ref storage, the only group transport GitDB certifies (#31). No
// live GitHub run: GitHub groups are refused before anything is recorded.
//
// Fixture: per participant count N, one remote with N database refs
// `refs/gitdb-bench/recovery/r<i>` (each initialized by GitDB with an
// `items` table and 20 seed rows, default snapshot policy) plus 200 refs that
// are never touched, and one shared cache for the N handles.
//
// Per sample (paths in this order; handles refreshed outside the timings):
// - publish: one successful `transactAcross` (one row per participant): the
//   whole transaction including the durable group record, the one atomic
//   push and the settlement (the #32 recording cost in context).
// - publishUnrecorded: the same transaction through the same publisher with
//   the #31 no-op recorder (nothing durable), as the matched baseline.
// - healthy: a `transactAcross` whose acknowledgement is lost after the push
//   landed (a `gitBinary` wrapper exits 128 after the real push), then the
//   timed `resolveGroupPublication`: one batched fetch of exactly the N
//   participant refs, ancestry checks, the committed settlement (outcome,
//   N confirmed revisions, N blocks and the attempt ref).
// - unavailable: the same lost acknowledgement, then the timed resolution
//   while every fetch fails (the wrapper exits 128 for `fetch`): unknown,
//   nothing settled. An untimed resolution afterwards settles it.
//
// Per sample: milliseconds, Git processes, network operations and pushes
// counted by the logging wrapper for the timed call only.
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
const REFS = option("--refs", "2,5,10")
  .split(",")
  .map((item) => Number.parseInt(item, 10))
const SAMPLES = Number.parseInt(option("--samples", "15"), 10)
const WARMUP = Number.parseInt(option("--warmup", "2"), 10)
const outDir = resolve(repoRoot, option("--out", "evidence/multi-ref"))
const UNTOUCHED_REFS = 200

const dist = resolve(repoRoot, "dist")
const {
  defineTable,
  GitDb,
  GitDbGroupPublicationUncertainError,
  NativeGitPlaintextStore,
  resolveGroupPublication,
  transactAcross,
} = await import(`${dist}/src/index.js`)
const { stageCrossDatabaseTransaction } = await import(`${dist}/src/gitdb/cross-database.js`)
const { NativeGitGroupPublisher } = await import(
  `${dist}/src/native-git/native-git-group-publication.js`
)
/** The #31 baseline: the same publisher with the no-op recorder (nothing durable). */
const UNRECORDED = { record: async () => undefined, settle: async () => undefined }

const Item = defineTable({
  columns: { id: "STRING", n: "INT", payload: "STRING" },
  name: "items",
  primaryKey: "id",
  row: z.object({ id: z.string(), n: z.number(), payload: z.string() }),
})

Object.assign(process.env, {
  GIT_AUTHOR_EMAIL: "bench@gitdb.invalid",
  GIT_AUTHOR_NAME: "GitDB bench",
  GIT_COMMITTER_EMAIL: "bench@gitdb.invalid",
  GIT_COMMITTER_NAME: "GitDB bench",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
})

const scratch = await mkdtemp(join(tmpdir(), "gitdb-group-recovery-bench-"))
const log = join(scratch, "git.log")
const wrapper = join(scratch, "git-wrapper.sh")
const lostAck = join(scratch, "lost-ack")
const noFetch = join(scratch, "no-fetch")
const realGit = (await run("sh", ["-c", "command -v git"])).stdout.trim()
await writeFile(
  wrapper,
  [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> '${log}'`,
    `if [ -e '${noFetch}' ]; then case " $* " in *" fetch "*) exit 128 ;; esac; fi`,
    `'${realGit}' "$@"`,
    "status=$?",
    `if [ -e '${lostAck}' ]; then case " $* " in *" push --atomic "*) exit 128 ;; esac; fi`,
    'exit "$status"',
    "",
  ].join("\n"),
)
await chmod(wrapper, 0o755)
const NETWORK = /(?:^| )(fetch|push|ls-remote)(?: |$)/

async function logLines() {
  try {
    return (await readFile(log, "utf8")).split("\n").filter(Boolean)
  } catch {
    return []
  }
}

async function git(gitArgs) {
  return (await run(realGit, gitArgs, { maxBuffer: 64 * 1024 * 1024 })).stdout.trim()
}

async function counted(fn) {
  const before = (await logLines()).length
  const started = performance.now()
  const value = await fn()
  const ms = performance.now() - started
  const lines = (await logLines()).slice(before)
  return {
    gitProcesses: lines.length,
    ms,
    network: lines.filter((line) => NETWORK.test(line)).length,
    pushes: lines.filter((line) => / ?push /.test(` ${line} `)).length,
    fetches: lines.filter((line) => / fetch /.test(` ${line} `)).length,
    value,
  }
}

async function fixture(n) {
  const root = join(scratch, `n${n}`)
  await mkdir(root, { recursive: true })
  const remoteDir = join(root, "remote.git")
  await git([
    "init",
    "--bare",
    "--quiet",
    "--initial-branch=main",
    "--ref-format=reftable",
    remoteDir,
  ])
  const work = join(root, "seed")
  await git(["init", "--quiet", "--initial-branch=main", work])
  await writeFile(join(work, "README.md"), "# fixture\n")
  await git(["-C", work, "add", "."])
  await git(["-C", work, "commit", "--quiet", "-m", "initial"])
  await git(["-C", work, "push", "--quiet", remoteDir, "main"])
  const initial = await git(["--git-dir", remoteDir, "rev-parse", "refs/heads/main"])
  const refs = Array.from({ length: n }, (_, i) => `refs/gitdb-bench/recovery/r${i}`)
  for (const ref of refs) await git(["--git-dir", remoteDir, "update-ref", ref, initial])
  for (let i = 0; i < UNTOUCHED_REFS; i += 1) {
    await git(["--git-dir", remoteDir, "update-ref", `refs/gitdb-bench/other/o${i}`, initial])
  }
  const url = `file://${remoteDir}`
  const cacheDir = join(root, "cache.git")
  const dbs = []
  for (const ref of refs) {
    const db = await GitDb.open({
      initialize: "ifMissing",
      store: new NativeGitPlaintextStore({
        cacheDir,
        gitBinary: wrapper,
        publication: "remoteAuthoritative",
        ref,
        remote: url,
      }),
      syncSchema: true,
      tables: [Item],
    })
    await db.transaction(async (tx) => {
      for (let i = 0; i < 20; i += 1) {
        await tx.execute(
          `INSERT INTO items (id, n, payload) VALUES ('seed-${i}', ${i}, 'seed ${i}')`,
        )
      }
    })
    dbs.push(db)
  }
  return { cacheDir, dbs, refs, remoteDir, url }
}

let rowId = 0
async function transaction(f, unrecorded = false) {
  const id = `row-${rowId++}`
  const work = async (tx) => {
    for (const alias of Object.keys(tx)) {
      await tx[alias].execute(`INSERT INTO items (id, n, payload) VALUES ('${id}', 1, 'x')`)
    }
  }
  const handles = Object.fromEntries(f.dbs.map((db, index) => [`p${index}`, db]))
  return unrecorded
    ? await stageCrossDatabaseTransaction(handles, work, {
        publisher: new NativeGitGroupPublisher({ recorder: UNRECORDED }),
      })
    : await transactAcross(handles, work)
}

async function lostTransaction(f) {
  await writeFile(lostAck, "")
  try {
    await transaction(f)
    throw new Error("expected an unknown outcome")
  } catch (error) {
    if (!(error instanceof GitDbGroupPublicationUncertainError)) throw error
    return error.transactionId
  } finally {
    await rm(lostAck, { force: true })
  }
}

const resolveIt = (f, transactionId) =>
  resolveGroupPublication({
    cacheDir: f.cacheDir,
    gitBinary: wrapper,
    remote: f.url,
    transactionId,
  })

const results = []
for (const n of REFS) {
  const f = await fixture(n)
  const samples = { healthy: [], publish: [], publishUnrecorded: [], unavailable: [] }
  for (let sample = 0; sample < WARMUP + SAMPLES; sample += 1) {
    const keep = sample >= WARMUP
    for (const db of f.dbs) await db.refresh()
    const published = await counted(async () => await transaction(f))
    for (const db of f.dbs) await db.refresh()
    const unrecorded = await counted(async () => await transaction(f, true))
    for (const db of f.dbs) await db.refresh()
    const healthyId = await lostTransaction(f)
    const healthy = await counted(async () => await resolveIt(f, healthyId))
    if (healthy.value.status !== "committed") throw new Error(`healthy: ${healthy.value.status}`)
    for (const db of f.dbs) await db.refresh()
    const darkId = await lostTransaction(f)
    await writeFile(noFetch, "")
    let unavailable
    try {
      unavailable = await counted(async () => await resolveIt(f, darkId))
    } finally {
      await rm(noFetch, { force: true })
    }
    if (
      unavailable.value.status !== "unknown" ||
      unavailable.value.reason !== "remoteUnavailable"
    ) {
      throw new Error(`unavailable: ${JSON.stringify(unavailable.value).slice(0, 200)}`)
    }
    const settled = await resolveIt(f, darkId)
    if (settled.status !== "committed") throw new Error(`settle: ${settled.status}`)
    if (keep) {
      for (const [path, measured] of [
        ["publish", published],
        ["publishUnrecorded", unrecorded],
        ["healthy", healthy],
        ["unavailable", unavailable],
      ]) {
        const { value, ...rest } = measured
        samples[path].push(rest)
      }
    }
  }
  for (const [path, list] of Object.entries(samples)) {
    const pick = (key) => summarize(list.map((entry) => entry[key]))
    results.push({
      fetches: pick("fetches"),
      gitProcesses: pick("gitProcesses"),
      ms: pick("ms"),
      network: pick("network"),
      path,
      pushes: pick("pushes"),
      refs: n,
      samples: list,
    })
  }
}

const revision = (await git(["-C", repoRoot, "rev-parse", "HEAD"])).trim()
const dirty = (await git(["-C", repoRoot, "status", "--porcelain", "--", "src"])).trim() !== ""
const stamp = new Date()
  .toISOString()
  .replace(/[-:]/g, "")
  .replace(/\.\d+Z$/, "Z")
const evidence = {
  command: `node scripts/multi-ref/bench-group-recovery.mjs ${args.join(" ")}`.trim(),
  environment: {
    arch: arch(),
    cpu: cpus()[0]?.model,
    cpus: cpus().length,
    git: await git(["--version"]),
    node: process.version,
    platform: platform(),
    release: release(),
  },
  kind: "gitdb.multiRef.groupRecoveryBenchmark",
  revision: `${revision}${dirty ? " (dirty src)" : ""}`,
  results,
  samples: SAMPLES,
  timestamp: stamp,
  untouchedRefs: UNTOUCHED_REFS,
  warmup: WARMUP,
}
await mkdir(outDir, { recursive: true })
const file = join(outDir, `${stamp}-local-group-recovery.json`)
await writeFile(file, `${JSON.stringify(evidence, null, 2)}\n`)
console.log(`evidence: ${file}`)
console.log("| Refs | Path | Median / p95 (ms) | Fetches | Pushes | Network ops | Git processes |")
console.log("| ---: | --- | ---: | ---: | ---: | ---: | ---: |")
for (const entry of results) {
  console.log(
    `| ${entry.refs} | ${entry.path} | ${entry.ms.median.toFixed(1)} / ${entry.ms.p95.toFixed(1)} | ${entry.fetches.median} | ${entry.pushes.median} | ${entry.network.median} (max ${entry.network.max}) | ${entry.gitProcesses.median} |`,
  )
}
await rm(scratch, { force: true, recursive: true })
