// Prefix discovery and batched selective open benchmark (#28).
//
//   corepack pnpm build && node --expose-gc scripts/multi-ref/bench-multi-ref.mjs \
//     [--populations 100,1000,10000] [--selections 1,10,100] [--samples 5] [--warmup 1] \
//     [--discovery-samples 21] [--out evidence/multi-ref]
//
// Hermetic: every population is a temporary bare remote reached over file://.
// For a population of N, the remote holds:
// - N database refs `refs/gitdb-bench/pop/<00000..>`, each a distinct commit
//   on one template GitDB database (the `items` table, 20 rows written by
//   GitDB in 4 transactions, default snapshot policy) that adds one marker
//   file outside the database prefix: 4 objects unique to each ref;
// - N/10 unrelated refs `refs/gitdb-bench/other/<i>` (a sibling namespace),
//   one tail-match decoy `refs/decoy/refs/gitdb-bench/pop/x`, the template
//   ref and the default branch.
//
// Discovery: `discoverNativeGitRefs` of `refs/gitdb-bench/pop/` (one
// `ls-remote`), first run and warm samples.
//
// Selective open of K refs spread evenly over the population, all
// `publication: "remoteAuthoritative"`, matched pairs (same refs, same
// remote, same freshness):
// - fresh: a new empty cache per sample; batched (`openNativeGitDatabases`,
//   one fetch per batch of 100) versus sequential (K `GitDb.open`, each
//   validating with its own fetch);
// - warm validated: a primed cache (the K refs confirmed); batched versus
//   sequential validating opens;
// - cached: the primed cache, `freshness: "cached"`; batched versus
//   sequential (both must run zero network operations).
// Batched and sequential alternate which runs first in each sample.
//
// Network operations are counted by a logging `gitBinary` wrapper (fetch,
// push, ls-remote, upload-pack, receive-pack). Received pack bytes and
// objects come from `transferDiagnostics` (GIT_TRACE_PACKFILE). Ref
// advertisement bytes are measured once per cell from a GIT_TRACE_PACKET run:
// the payload of every packet the client read during `ls-refs` (discovery:
// the whole advertisement; fetch: the refs matching its ref-prefixes).
//
// #33 additions (no change to the measured operations): every measurement
// also samples the benchmark process's RSS every 5 ms and reports the peak
// during the operation and its rise over the RSS just before it (the Node
// process only: Git subprocesses are not included), and every open verifies
// that each selected ref opened (`confirmedSelected`) at exactly the remote's
// tip (`revisionsMatched`, from `GitDb.getRevision()`).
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
const POPULATIONS = list(option("--populations", "100,1000,10000"))
const SELECTIONS = list(option("--selections", "1,10,100"))
const SAMPLES = Number.parseInt(option("--samples", "5"), 10)
const WARMUP = Number.parseInt(option("--warmup", "1"), 10)
const DISCOVERY_SAMPLES = Number.parseInt(option("--discovery-samples", "21"), 10)
const outDir = resolve(repoRoot, option("--out", "evidence/multi-ref"))

const {
  defineTable,
  discoverNativeGitRefs,
  GitDb,
  NativeGitPlaintextStore,
  openNativeGitDatabases,
} = await import("../../dist/src/index.js")

const Row = defineTable({
  columns: { id: "STRING", n: "INT", payload: "STRING" },
  name: "items",
  primaryKey: "id",
  row: z.object({ id: z.string(), n: z.number(), payload: z.string() }),
})
const PREFIX = "refs/gitdb-bench/pop/"
const TEMPLATE = "refs/gitdb-bench-template/db"

const env = {
  GIT_AUTHOR_EMAIL: "bench@gitdb.invalid",
  GIT_AUTHOR_NAME: "GitDB bench",
  GIT_COMMITTER_EMAIL: "bench@gitdb.invalid",
  GIT_COMMITTER_NAME: "GitDB bench",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
}
Object.assign(process.env, env)

const scratch = await mkdtemp(join(tmpdir(), "gitdb-multi-ref-bench-"))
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

const gc = () => globalThis.gc?.()

async function measure(action) {
  const before = (await logLines()).length
  gc()
  const startMemory = process.memoryUsage()
  const heapBefore = startMemory.heapUsed
  let peakRss = startMemory.rss
  const sampler = setInterval(() => {
    peakRss = Math.max(peakRss, process.memoryUsage().rss)
  }, 5)
  const started = performance.now()
  let value
  try {
    value = await action()
  } finally {
    clearInterval(sampler)
  }
  const ms = performance.now() - started
  peakRss = Math.max(peakRss, process.memoryUsage().rss)
  gc()
  const memory = process.memoryUsage()
  const lines = (await logLines()).slice(before)
  return {
    gitProcesses: lines.length,
    heapDeltaBytes: memory.heapUsed - heapBefore,
    ms,
    network: lines.filter((line) => NETWORK.test(line)).length,
    peakRssBytes: peakRss,
    peakRssRiseBytes: peakRss - startMemory.rss,
    rssBytes: memory.rss,
    value,
  }
}

async function git(args, options = {}) {
  const { stdout } = await run(realGit, args, { maxBuffer: 256 * 1024 * 1024, ...options })
  return stdout.trim()
}

async function gitInput(args, input) {
  return await new Promise((resolvePromise, reject) => {
    const child = execFile(realGit, args, { maxBuffer: 256 * 1024 * 1024 }, (error, stdout) =>
      error ? reject(error) : resolvePromise(stdout.trim()),
    )
    child.stdin.end(input)
  })
}

async function cacheStats(cache) {
  const counted = await git(["--git-dir", cache, "count-objects", "-v"])
  const field = (name) =>
    Number.parseInt(new RegExp(`^${name}: (\\d+)$`, "m").exec(counted)?.[1] ?? "0", 10)
  const { stdout } = await run("du", ["-sk", cache])
  return {
    diskKiB: Number.parseInt(stdout.split("\t")[0], 10),
    looseObjects: field("count"),
    packedObjects: field("in-pack"),
  }
}

async function hasObject(cache, oid) {
  try {
    await git(["--git-dir", cache, "cat-file", "-e", oid])
    return true
  } catch {
    return false
  }
}

/** Advertisement payload bytes the client read during ls-refs, from a packet trace. */
async function advertisementBytes(traceFile) {
  const text = await readFile(traceFile, "utf8")
  let inLsRefs = false
  let bytes = 0
  let refs = 0
  for (const line of text.split("\n")) {
    const match = /packet:\s+(\S+)([<>]) (.*)$/.exec(line)
    if (match === null) continue
    const [, side, direction, payload] = match
    if (side === "upload-pack") continue
    if (direction === ">" && payload === "command=ls-refs") inLsRefs = true
    else if (direction === ">" && payload.startsWith("command=")) inLsRefs = false
    else if (inLsRefs && direction === "<") {
      if (payload === "0000" || payload === "0001" || payload === "0002") {
        if (payload === "0000") inLsRefs = false
        continue
      }
      bytes += Buffer.byteLength(payload, "utf8") + 4
      if (/^[0-9a-f]{40,64} refs\//.test(payload)) refs += 1
    }
  }
  return { bytes, refs }
}

async function traced(action) {
  const trace = join(scratch, `trace-${Date.now()}-${Math.random().toString(16).slice(2)}.log`)
  process.env["GIT_TRACE_PACKET"] = trace
  try {
    await action()
  } finally {
    delete process.env["GIT_TRACE_PACKET"]
  }
  const result = await advertisementBytes(trace)
  await rm(trace, { force: true })
  return result
}

async function newCache(label) {
  const dir = await mkdtemp(join(scratch, `cache-${label}-`))
  return join(dir, "cache.git")
}

async function seedPopulation(population) {
  const root = await mkdtemp(join(scratch, `remote-${population}-`))
  const gitDir = join(root, "remote.git")
  await git(["init", "--bare", "--quiet", "--initial-branch=main", gitDir])
  const url = `file://${gitDir}`
  // Default branch with one commit, as on GitHub.
  const readme = await gitInput(["--git-dir", gitDir, "hash-object", "-w", "--stdin"], "# bench\n")
  const tree = await gitInput(["--git-dir", gitDir, "mktree"], `100644 blob ${readme}\tREADME.md\n`)
  const initial = await gitInput(["--git-dir", gitDir, "commit-tree", tree], "Initial commit\n")
  await git(["--git-dir", gitDir, "update-ref", "refs/heads/main", initial])
  await git(["--git-dir", gitDir, "update-ref", TEMPLATE, initial])
  // The template database, written by GitDB itself.
  const seedCache = await newCache("seed")
  const db = await GitDb.open({
    store: new NativeGitPlaintextStore({ cacheDir: seedCache, ref: TEMPLATE, remote: url }),
    syncSchema: true,
    tables: [Row],
  })
  for (let commit = 0; commit < 4; commit += 1) {
    await db.transaction(async (transaction) => {
      for (let row = 0; row < 5; row += 1) {
        const n = commit * 5 + row
        await transaction.execute(
          `INSERT INTO items (id, n, payload) VALUES ('item-${String(n).padStart(3, "0")}', ${n}, '${"x".repeat(64)}')`,
        )
      }
    })
  }
  const template = await git(["--git-dir", gitDir, "rev-parse", TEMPLATE])
  const names = Array.from(
    { length: population },
    (_, i) => `${PREFIX}${String(i).padStart(5, "0")}`,
  )
  const stream = names
    .map(
      (ref, i) =>
        `commit ${ref}\ncommitter GitDB bench <bench@gitdb.invalid> 1700000000 +0000\ndata ${`bench ${i}\n`.length}\nbench ${i}\nfrom ${template}\nM 100644 inline bench-marker/${i}.txt\ndata ${`${ref}\n`.length}\n${ref}\n\n`,
    )
    .join("")
  await gitInput(["--git-dir", gitDir, "fast-import", "--quiet"], stream)
  const others = Array.from(
    { length: Math.max(1, population / 10) },
    (_, i) => `create refs/gitdb-bench/other/${i} ${template}\n`,
  ).join("")
  await gitInput(
    ["--git-dir", gitDir, "update-ref", "--stdin"],
    `${others}create refs/decoy/${PREFIX}x ${template}\n`,
  )
  await git(["--git-dir", gitDir, "pack-refs", "--all"])
  await git(["--git-dir", gitDir, "repack", "-adq"])
  const tips = new Map(
    (await git(["--git-dir", gitDir, "for-each-ref", "--format=%(refname) %(objectname)", PREFIX]))
      .split("\n")
      .map((line) => line.split(" ")),
  )
  const totalRefs = (await git(["--git-dir", gitDir, "for-each-ref", "--format=%(refname)"])).split(
    "\n",
  ).length
  return { gitDir, names, root, tips, totalRefs, url }
}

function select(names, count) {
  const step = names.length / count
  return Array.from({ length: count }, (_, i) => names[Math.floor(i * step)])
}

const storeFor = (cache, ref, url) =>
  new NativeGitPlaintextStore({
    cacheDir: cache,
    gitBinary: wrapper,
    publication: "remoteAuthoritative",
    ref,
    remote: url,
  })

class OpenFailure extends Error {
  constructor(failures) {
    super(`${failures.length} selected ref(s) did not open at the remote tip`)
    this.failures = failures
  }
}

const failureRecord = (ref, error) => ({
  message: (error?.message ?? String(error)).replaceAll(scratch, "<tmp>"),
  name: error?.name ?? null,
  ref,
})

async function batchOpen(cache, refs, url, freshness, tips) {
  const result = await openNativeGitDatabases({
    cacheDir: cache,
    freshness,
    gitBinary: wrapper,
    publication: "remoteAuthoritative",
    refs,
    remote: url,
    transferDiagnostics: true,
  })
  const failures = result.entries
    .filter(
      (entry) =>
        entry.status !== "opened" || entry.db.getRevision()?.revision !== tips.get(entry.ref),
    )
    .map((entry) =>
      failureRecord(entry.ref, entry.error ?? new Error(`${entry.status} at ${entry.revision}`)),
    )
  if (failures.length > 0) throw new OpenFailure(failures)
  return { confirmedSelected: result.entries.length, result, revisionsMatched: refs.length }
}

async function sequentialOpen(cache, refs, url, freshness, tips) {
  const failures = []
  for (const ref of refs) {
    try {
      const db = await GitDb.open({ freshness, store: storeFor(cache, ref, url) })
      if (db.getRevision()?.revision !== tips.get(ref)) {
        failures.push(failureRecord(ref, new Error(`opened ${db.getRevision()?.revision}`)))
      }
    } catch (error) {
      failures.push(failureRecord(ref, error))
    }
  }
  if (failures.length > 0) throw new OpenFailure(failures)
  return { confirmedSelected: refs.length, result: null, revisionsMatched: refs.length }
}

/**
 * Runs `action`; a selected ref that did not open (an `OpenFailure`) is
 * recorded in `log` (raw evidence of the #33 red finding, never hidden) and
 * only that measurement is repeated (a fresh open on a new cache), up to
 * `limit` attempts. A failed measurement's timing is not used. Other errors
 * propagate.
 */
async function recorded(log, label, action, limit = 25) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await action()
    } catch (error) {
      if (!(error instanceof OpenFailure) || attempt >= limit) throw error
      log.push({ attempt, failures: error.failures, label })
    }
  }
}

function summary(samples, key) {
  return summarize(samples.map((sample) => sample[key]))
}

const results = { discovery: [], open: [] }
for (const population of POPULATIONS) {
  console.error(`seeding ${population} refs`)
  const remote = await seedPopulation(population)
  // Discovery.
  const first = await measure(
    async () =>
      await discoverNativeGitRefs({ gitBinary: wrapper, prefix: PREFIX, remote: remote.url }),
  )
  const samples = []
  for (let i = 0; i < DISCOVERY_SAMPLES; i += 1) {
    samples.push(
      await measure(
        async () =>
          await discoverNativeGitRefs({ gitBinary: wrapper, prefix: PREFIX, remote: remote.url }),
      ),
    )
  }
  const discovered = first.value
  if (discovered.refs.length !== population || discovered.outsidePrefix !== 1) {
    throw new Error(`discovery of ${population} refs found ${discovered.refs.length}`)
  }
  const discoveryAdvertisement = await traced(
    async () => await discoverNativeGitRefs({ prefix: PREFIX, remote: remote.url }),
  )
  results.discovery.push({
    advertisement: discoveryAdvertisement,
    first: { ms: first.ms, network: first.network },
    heapDeltaBytes: summary(samples, "heapDeltaBytes"),
    ignored: discovered.ignored.length,
    listed: discovered.refs.length,
    msRaw: samples.map((sample) => sample.ms),
    ms: summary(samples, "ms"),
    network: summary(samples, "network"),
    peakRssRiseBytes: summary(samples, "peakRssRiseBytes"),
    outsidePrefix: discovered.outsidePrefix,
    population,
    remoteRefs: remote.totalRefs,
    rssBytes: summary(samples, "rssBytes"),
  })
  console.error(`discovery ${population}: median ${summary(samples, "ms").median?.toFixed(1)} ms`)

  for (const count of SELECTIONS.filter((k) => k <= population)) {
    const refs = select(remote.names, count)
    const unselected = select(
      remote.names.filter((name) => !refs.includes(name)),
      Math.min(20, population - count),
    )
    const cell = { count, failedAttempts: [], population, samples: [] }
    // Fetch advertisement overhead, measured once on a fresh cache.
    cell.fetchAdvertisement = await recorded(
      cell.failedAttempts,
      "trace",
      async () =>
        await traced(
          async () =>
            await batchOpen(await newCache("trace"), refs, remote.url, "validate", remote.tips),
        ),
    )
    // One primed cache per path keeps the warm and cached paths matched.
    const primedBatch = await newCache("primed-batch")
    await recorded(
      cell.failedAttempts,
      "prime batch",
      async () => await batchOpen(primedBatch, refs, remote.url, "validate", remote.tips),
    )
    const primedSequential = await newCache("primed-seq")
    await recorded(
      cell.failedAttempts,
      "prime sequential",
      async () => await sequentialOpen(primedSequential, refs, remote.url, "validate", remote.tips),
    )
    for (let i = 0; i < WARMUP + SAMPLES; i += 1) {
      const order = i % 2 === 0 ? ["batch", "sequential"] : ["sequential", "batch"]
      const sample = await openSample(order, i)
      if (i >= WARMUP) cell.samples.push(sample)
    }
    async function openSample(order, i) {
      const sample = {}
      for (const path of order) {
        let freshCache
        const fresh = await recorded(cell.failedAttempts, `sample ${i} ${path} fresh`, async () => {
          if (freshCache !== undefined)
            await rm(join(freshCache, ".."), { force: true, recursive: true })
          freshCache = await newCache(`fresh-${path}`)
          return await measure(async () =>
            path === "batch"
              ? await batchOpen(freshCache, refs, remote.url, "validate", remote.tips)
              : await sequentialOpen(freshCache, refs, remote.url, "validate", remote.tips),
          )
        })
        const freshCacheStats = await cacheStats(freshCache)
        let hydratedUnselected = 0
        for (const name of unselected) {
          if (await hasObject(freshCache, remote.tips.get(name))) hydratedUnselected += 1
        }
        const warmCache = path === "batch" ? primedBatch : primedSequential
        const warm = await recorded(
          cell.failedAttempts,
          `sample ${i} ${path} warm`,
          async () =>
            await measure(async () =>
              path === "batch"
                ? await batchOpen(warmCache, refs, remote.url, "validate", remote.tips)
                : await sequentialOpen(warmCache, refs, remote.url, "validate", remote.tips),
            ),
        )
        const cached = await recorded(
          cell.failedAttempts,
          `sample ${i} ${path} cached`,
          async () =>
            await measure(async () =>
              path === "batch"
                ? await batchOpen(warmCache, refs, remote.url, "cached", remote.tips)
                : await sequentialOpen(warmCache, refs, remote.url, "cached", remote.tips),
            ),
        )
        const pack = (operations) =>
          operations?.reduce(
            (sum, operation) => ({
              bytes: sum.bytes + (operation.receivedPackBytes ?? 0),
              objects: sum.objects + (operation.receivedObjects ?? 0),
            }),
            { bytes: 0, objects: 0 },
          ) ?? null
        const counts = (measured) => ({
          confirmedSelected: measured.value.confirmedSelected,
          peakRssBytes: measured.peakRssBytes,
          peakRssRiseBytes: measured.peakRssRiseBytes,
          revisionsMatched: measured.value.revisionsMatched,
        })
        const warmCacheStats = await cacheStats(warmCache)
        sample[path] = {
          cached: {
            ...counts(cached),
            gitProcesses: cached.gitProcesses,
            heapDeltaBytes: cached.heapDeltaBytes,
            ms: cached.ms,
            network: cached.network,
          },
          fresh: {
            ...counts(fresh),
            cache: freshCacheStats,
            gitProcesses: fresh.gitProcesses,
            heapDeltaBytes: fresh.heapDeltaBytes,
            hydratedUnselectedTips: hydratedUnselected,
            ms: fresh.ms,
            network: fresh.network,
            pack: path === "batch" ? pack(fresh.value.result.remoteOperations) : null,
            rssBytes: fresh.rssBytes,
          },
          warm: {
            ...counts(warm),
            cache: warmCacheStats,
            gitProcesses: warm.gitProcesses,
            heapDeltaBytes: warm.heapDeltaBytes,
            ms: warm.ms,
            network: warm.network,
            pack: path === "batch" ? pack(warm.value.result.remoteOperations) : null,
          },
        }
        await rm(join(freshCache, ".."), { force: true, recursive: true })
      }
      return sample
    }
    const stat = (path, phase, key) =>
      summarize(cell.samples.map((sample) => sample[path][phase][key]))
    cell.summary = {}
    for (const path of ["batch", "sequential"]) {
      cell.summary[path] = {}
      for (const phase of ["fresh", "warm", "cached"]) {
        cell.summary[path][phase] = {
          gitProcesses: stat(path, phase, "gitProcesses"),
          ms: stat(path, phase, "ms"),
          msPerRef: summarize(cell.samples.map((sample) => sample[path][phase].ms / count)),
          network: stat(path, phase, "network"),
          peakRssBytes: stat(path, phase, "peakRssBytes"),
          peakRssRiseBytes: stat(path, phase, "peakRssRiseBytes"),
          confirmedSelected: stat(path, phase, "confirmedSelected"),
          revisionsMatched: stat(path, phase, "revisionsMatched"),
        }
      }
    }
    cell.summary.speedup = Object.fromEntries(
      ["fresh", "warm", "cached"].map((phase) => [
        phase,
        cell.summary.sequential[phase].ms.median / cell.summary.batch[phase].ms.median,
      ]),
    )
    cell.failedRefOpens = cell.failedAttempts.reduce((sum, a) => sum + a.failures.length, 0)
    results.open.push(cell)
    console.error(
      `  failed attempts ${cell.failedAttempts.length} (${cell.failedRefOpens} ref opens)`,
    )
    console.error(
      `open N=${population} K=${count}: fresh ${cell.summary.batch.fresh.ms.median.toFixed(0)} vs ${cell.summary.sequential.fresh.ms.median.toFixed(0)} ms, warm ${cell.summary.batch.warm.ms.median.toFixed(0)} vs ${cell.summary.sequential.warm.ms.median.toFixed(0)} ms, cached ${cell.summary.batch.cached.ms.median.toFixed(0)} vs ${cell.summary.sequential.cached.ms.median.toFixed(0)} ms`,
    )
  }
  await rm(remote.root, { force: true, recursive: true })
}

const { stdout: revision } = await run("git", ["-C", repoRoot, "rev-parse", "HEAD"])
const dirty = (await run("git", ["-C", repoRoot, "status", "--porcelain"])).stdout.trim() !== ""
const { stdout: gitVersion } = await run(realGit, ["--version"])
const stamp = new Date()
  .toISOString()
  .replace(/[-:]/g, "")
  .replace(/\.\d+Z$/, "Z")
await mkdir(outDir, { recursive: true })
const file = join(outDir, `${stamp}-local-bench.json`)
await writeFile(
  file,
  `${JSON.stringify(
    {
      command: `node --expose-gc scripts/multi-ref/bench-multi-ref.mjs ${args.join(" ")}`.trim(),
      environment: {
        arch: arch(),
        cpu: cpus()[0]?.model,
        cpus: cpus().length,
        git: gitVersion.trim(),
        node: process.version,
        os: `${platform()} ${release()}`,
        transport: "file:// local bare remote",
      },
      gcExposed: typeof globalThis.gc === "function",
      results,
      revision: revision.trim(),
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
