// Database lifecycle benchmark (#39), on the #28/#33 population fixture.
//
//   corepack pnpm build && node --expose-gc scripts/multi-ref/bench-lifecycle.mjs \
//     [--populations 100,1000,10000] [--splits 100,50,10] [--discovery-samples 21] \
//     [--samples 11] [--warmup 2] [--out evidence/multi-ref]
//
// Hermetic: every population is a temporary reftable bare remote over
// file:// (the only certified group transport, #31). For a population of N
// total database refs and an active share A% (100 = active only):
// - round(N * A / 100) active refs `refs/gitdb-bench/active/<i>` and the rest
//   archive refs `refs/gitdb-bench/archive/<i>`, each a distinct commit on
//   one template GitDB database (the #28 template: `items`, 20 rows in 4
//   transactions, default snapshot policy) adding one marker file outside
//   the database prefix;
// - N/10 unrelated refs `refs/gitdb-bench/other/<i>`, one tail-match decoy,
//   the template ref and the default branch (as in #28/#33).
//
// Discovery: `discoverNativeGitRefs` of the active and of the archive prefix
// (one `ls-remote` each), warm samples, with the returned count checked
// against the seeded count and zero fetches checked per sample. The whole
// advertisement (every remote ref) is what each listing receives: it is
// reported separately, measured from one GIT_TRACE_PACKET run per prefix.
//
// Lifecycle publication (the 50/50 split of each population, or the first
// split given): per sample a fresh remote-authoritative handle of a ref not
// used before, opened on the shared cache (not timed), then one timed
// operation:
// - `delete`: `deleteDatabase` (one leased deletion);
// - `archive`: `moveDatabase` active -> archive (one atomic push);
// - `restore`: `moveDatabase` archive -> active;
// - `writeArchive`: `transactAcross` inserting one row into the moved
//   database and one into an index database while moving the first to the
//   archive (one atomic push of three refs);
// - `write`: the matched control, a one-participant `transactAcross` that
//   inserts one row (the same certification, guards and durable record).
// Every sample checks the remote afterwards (source absent, destination at
// the expected revision, the index advanced) and counts network operations
// (exactly one push) and Git processes. After the samples, cache footprint
// (objects, disk) before and after `cleanNativeGitCache`, its duration, and
// the confirmed refs released are reported.
import { execFile } from "node:child_process"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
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
const SPLITS = list(option("--splits", "100,50,10"))
const DISCOVERY_SAMPLES = Number.parseInt(option("--discovery-samples", "21"), 10)
const SAMPLES = Number.parseInt(option("--samples", "11"), 10)
const WARMUP = Number.parseInt(option("--warmup", "2"), 10)
const outDir = resolve(repoRoot, option("--out", "evidence/multi-ref"))

const {
  cleanNativeGitCache,
  defineTable,
  deleteDatabase,
  discoverNativeGitRefs,
  GitDb,
  moveDatabase,
  NativeGitPlaintextStore,
  transactAcross,
} = await import("../../dist/src/index.js")

const Row = defineTable({
  columns: { id: "STRING", n: "INT", payload: "STRING" },
  name: "items",
  primaryKey: "id",
  row: z.object({ id: z.string(), n: z.number(), payload: z.string() }),
})
const ACTIVE = "refs/gitdb-bench/active/"
const ARCHIVE = "refs/gitdb-bench/archive/"
const TEMPLATE = "refs/gitdb-bench-template/db"
const INDEX = "refs/gitdb-bench/index/archive"

const env = {
  GIT_AUTHOR_EMAIL: "bench@gitdb.invalid",
  GIT_AUTHOR_NAME: "GitDB bench",
  GIT_COMMITTER_EMAIL: "bench@gitdb.invalid",
  GIT_COMMITTER_NAME: "GitDB bench",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
}
Object.assign(process.env, env)

const scratch = await mkdtemp(join(tmpdir(), "gitdb-lifecycle-bench-"))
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
  const startRss = process.memoryUsage().rss
  let peakRss = startRss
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
  const lines = (await logLines()).slice(before)
  return {
    fetches: lines.filter((line) => / fetch /.test(` ${line} `)).length,
    gitProcesses: lines.length,
    ms,
    network: lines.filter((line) => NETWORK.test(line)).length,
    peakRssRiseBytes: Math.max(peakRss, process.memoryUsage().rss) - startRss,
    pushes: lines.filter((line) => / push /.test(` ${line} `)).length,
    value,
  }
}

async function git(argv, options = {}) {
  const { stdout } = await run(realGit, argv, { maxBuffer: 256 * 1024 * 1024, ...options })
  return stdout.trim()
}

async function gitInput(argv, input) {
  return await new Promise((resolvePromise, reject) => {
    const child = execFile(realGit, argv, { maxBuffer: 256 * 1024 * 1024 }, (error, stdout) =>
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
  const refs = (await git(["--git-dir", cache, "for-each-ref", "--format=%(refname)"]))
    .split("\n")
    .filter(Boolean)
  return {
    // A branch slot is `.../confirmed/<branch>`, a custom ref slot `.../ref/<key>/confirmed`.
    confirmedRefs: refs.filter(
      (ref) => ref.startsWith("refs/gitdb/revisions/") && /\/confirmed(?:\/|$)/.test(ref),
    ).length,
    diskKiB: Number.parseInt(stdout.split("\t")[0], 10),
    groupRefs: refs.filter((ref) => ref.startsWith("refs/gitdb/groups/")).length,
    looseObjects: field("count"),
    packedObjects: field("in-pack"),
  }
}

async function advertisementBytes(traceFile) {
  const text = await readFile(traceFile, "utf8")
  let bytes = 0
  let refs = 0
  for (const line of text.split("\n")) {
    const match = /packet:\s+(\S+)< (.*)$/.exec(line)
    if (match === null || match[1] === "upload-pack") continue
    const payload = match[2]
    if (/^[0-9a-f]{40,64} refs\//.test(payload) || /^[0-9a-f]{40,64} HEAD/.test(payload)) {
      bytes += Buffer.byteLength(payload, "utf8") + 4
      refs += 1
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

async function seedPopulation(population, activeShare) {
  const root = await mkdtemp(join(scratch, `remote-${population}-${activeShare}-`))
  const gitDir = join(root, "remote.git")
  await git(["init", "--bare", "--quiet", "--ref-format=reftable", "--initial-branch=main", gitDir])
  const url = `file://${gitDir}`
  const readme = await gitInput(["--git-dir", gitDir, "hash-object", "-w", "--stdin"], "# bench\n")
  const tree = await gitInput(["--git-dir", gitDir, "mktree"], `100644 blob ${readme}\tREADME.md\n`)
  const initial = await gitInput(["--git-dir", gitDir, "commit-tree", tree], "Initial commit\n")
  await git(["--git-dir", gitDir, "update-ref", "refs/heads/main", initial])
  await git(["--git-dir", gitDir, "update-ref", TEMPLATE, initial])
  await git(["--git-dir", gitDir, "update-ref", INDEX, initial])
  const seedCache = await newCache("seed")
  for (const ref of [TEMPLATE, INDEX]) {
    const db = await GitDb.open({
      store: new NativeGitPlaintextStore({ cacheDir: seedCache, ref, remote: url }),
      syncSchema: true,
      tables: [Row],
    })
    if (ref !== TEMPLATE) continue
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
  }
  const template = await git(["--git-dir", gitDir, "rev-parse", TEMPLATE])
  const activeCount = Math.round((population * activeShare) / 100)
  const names = Array.from({ length: population }, (_, i) =>
    i < activeCount
      ? `${ACTIVE}${String(i).padStart(5, "0")}`
      : `${ARCHIVE}${String(i).padStart(5, "0")}`,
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
    `${others}create refs/decoy/${ACTIVE}x ${template}\n`,
  )
  await git(["--git-dir", gitDir, "repack", "-adq"])
  const totalRefs = (await git(["--git-dir", gitDir, "for-each-ref", "--format=%(refname)"]))
    .split("\n")
    .filter(Boolean).length
  return {
    active: names.slice(0, activeCount),
    archive: names.slice(activeCount),
    gitDir,
    root,
    totalRefs,
    url,
  }
}

async function refAt(gitDir, ref) {
  const result = await run(realGit, [
    "--git-dir",
    gitDir,
    "rev-parse",
    "--verify",
    "--quiet",
    ref,
  ]).catch(() => ({ stdout: "" }))
  return result.stdout.trim() || null
}

const storeFor = (cache, ref, url) =>
  new NativeGitPlaintextStore({
    cacheDir: cache,
    gitBinary: wrapper,
    publication: "remoteAuthoritative",
    ref,
    remote: url,
  })

async function discovery(population, prefix, expected) {
  const samples = []
  const failures = []
  for (let i = 0; i < DISCOVERY_SAMPLES; i += 1) {
    const sample = await measure(
      async () =>
        await discoverNativeGitRefs({ gitBinary: wrapper, prefix, remote: population.url }),
    )
    const listed = sample.value.refs.length
    if (listed !== expected || sample.network !== 1 || sample.fetches !== 0) {
      failures.push({ fetches: sample.fetches, listed, network: sample.network })
    }
    samples.push({
      fetches: sample.fetches,
      listed,
      listings: sample.value.listings,
      ms: sample.ms,
      network: sample.network,
      outsidePrefix: sample.value.outsidePrefix,
    })
  }
  const advertisement = await traced(
    async () => await discoverNativeGitRefs({ prefix, remote: population.url }),
  )
  return {
    advertisement,
    expected,
    failures,
    prefix,
    samples,
    summary: summarize(samples.map((sample) => sample.ms)),
  }
}

async function lifecycleOps(population, cache) {
  const ops = { archive: [], delete: [], restore: [], write: [], writeArchive: [] }
  const failures = []
  // Pools of refs not used yet; moves add their destinations (a restored
  // database is an active ref again), so small populations last.
  const activePool = [...population.active]
  const archivePool = [...population.archive]
  const take = (pool, kind) => {
    const ref = pool.shift()
    if (ref === undefined) throw new Error(`the ${kind} refs of the population are exhausted`)
    return ref
  }
  const takeActive = () => take(activePool, "active")
  const takeArchive = () => take(archivePool, "archive")
  const fresh = (prefix) => `${prefix}moved-${Math.random().toString(16).slice(2, 10)}`
  const check = async (label, condition) => {
    if (!condition) failures.push(label)
  }
  const index = await GitDb.open({ store: storeFor(cache, INDEX, population.url) })
  const total = WARMUP + SAMPLES
  for (let i = 0; i < total; i += 1) {
    const warm = i < WARMUP
    // delete
    {
      const ref = takeActive()
      const db = await GitDb.open({ store: storeFor(cache, ref, population.url) })
      const base = db.getRevision().revision
      const sample = await measure(async () => await deleteDatabase(db, { expectedRevision: base }))
      await check(
        `delete ${ref}`,
        (await refAt(population.gitDir, ref)) === null && sample.pushes === 1,
      )
      if (!warm) ops.delete.push(strip(sample))
    }
    // archive (active -> archive)
    {
      const ref = takeActive()
      const to = fresh(ARCHIVE)
      const db = await GitDb.open({ store: storeFor(cache, ref, population.url) })
      const base = db.getRevision().revision
      const sample = await measure(
        async () => await moveDatabase(db, { expectedRevision: base, to }),
      )
      await check(
        `archive ${ref}`,
        (await refAt(population.gitDir, ref)) === null &&
          (await refAt(population.gitDir, to)) === base &&
          sample.pushes === 1,
      )
      archivePool.push(to)
      if (!warm) ops.archive.push(strip(sample))
    }
    // restore (archive -> active)
    {
      const ref = takeArchive()
      const to = fresh(ACTIVE)
      const db = await GitDb.open({ store: storeFor(cache, ref, population.url) })
      const base = db.getRevision().revision
      const sample = await measure(
        async () => await moveDatabase(db, { expectedRevision: base, to }),
      )
      await check(
        `restore ${ref}`,
        (await refAt(population.gitDir, ref)) === null &&
          (await refAt(population.gitDir, to)) === base &&
          sample.pushes === 1,
      )
      activePool.push(to)
      if (!warm) ops.restore.push(strip(sample))
    }
    // write + archive + index entry
    {
      const ref = takeActive()
      const to = fresh(ARCHIVE)
      const db = await GitDb.open({ store: storeFor(cache, ref, population.url) })
      const base = db.getRevision().revision
      const indexBase = index.getRevision().revision
      const sample = await measure(
        async () =>
          await transactAcross({ index, log: db }, async (tx) => {
            await tx.log.execute(
              `INSERT INTO items (id, n, payload) VALUES ('archived-${i}', ${i}, 'final')`,
            )
            tx.log.moveTo(to)
            await tx.index.execute(
              `INSERT INTO items (id, n, payload) VALUES ('entry-${i}', ${i}, '${ref}')`,
            )
          }),
      )
      const moved = sample.value.participants.find((entry) => entry.alias === "log")
      await check(
        `writeArchive ${ref}`,
        (await refAt(population.gitDir, ref)) === null &&
          (await refAt(population.gitDir, to)) === moved?.lifecycle?.revision &&
          moved?.lifecycle?.revision !== base &&
          (await refAt(population.gitDir, INDEX)) !== indexBase &&
          sample.pushes === 1,
      )
      archivePool.push(to)
      if (!warm) ops.writeArchive.push(strip(sample))
    }
    // matched control: a one-participant write group
    {
      const ref = takeActive()
      const db = await GitDb.open({ store: storeFor(cache, ref, population.url) })
      const base = db.getRevision().revision
      const sample = await measure(
        async () =>
          await transactAcross({ db }, async (tx) => {
            await tx.db.execute(
              `INSERT INTO items (id, n, payload) VALUES ('write-${i}', ${i}, 'control')`,
            )
          }),
      )
      await check(
        `write ${ref}`,
        (await refAt(population.gitDir, ref)) !== base && sample.pushes === 1,
      )
      if (!warm) ops.write.push(strip(sample))
    }
  }
  const summary = Object.fromEntries(
    Object.entries(ops).map(([name, samples]) => [
      name,
      {
        gitProcesses: summarize(samples.map((sample) => sample.gitProcesses)),
        ms: summarize(samples.map((sample) => sample.ms)),
        network: summarize(samples.map((sample) => sample.network)),
        pushes: summarize(samples.map((sample) => sample.pushes)),
      },
    ]),
  )
  return { failures, ops, summary }
}

function strip(sample) {
  const { value: _value, ...rest } = sample
  return rest
}

const gitVersion = await git(["--version"])
const revision = await git(["-C", repoRoot, "rev-parse", "HEAD"])
const dirty = (await git(["-C", repoRoot, "status", "--porcelain", "--", "src", "scripts"])) !== ""
const results = []
for (const population of POPULATIONS) {
  const lifecycleSplit = SPLITS.includes(50) ? 50 : SPLITS[0]
  for (const split of SPLITS) {
    const seeded = await seedPopulation(population, split)
    const entry = {
      activeRefs: seeded.active.length,
      archiveRefs: seeded.archive.length,
      discovery: [],
      population,
      split,
      totalRemoteRefs: seeded.totalRefs,
    }
    entry.discovery.push(await discovery(seeded, ACTIVE, seeded.active.length))
    if (seeded.archive.length > 0) {
      entry.discovery.push(await discovery(seeded, ARCHIVE, seeded.archive.length))
    }
    if (split === lifecycleSplit) {
      const cache = await newCache(`life-${population}`)
      const lifecycle = await lifecycleOps(seeded, cache)
      const before = await cacheStats(cache)
      const cleaned = await measure(async () => await cleanNativeGitCache({ cacheDir: cache }))
      const after = await cacheStats(cache)
      entry.lifecycle = {
        ...lifecycle,
        cache: { after, before, cleanupMs: cleaned.ms, cleanupGitProcesses: cleaned.gitProcesses },
      }
    }
    results.push(entry)
    await rm(seeded.root, { force: true, recursive: true })
    console.log(
      `N=${population} active=${split}%: ${entry.discovery
        .map((d) => `${d.prefix} ${d.summary.median.toFixed(1)} ms (${d.samples[0]?.listed} refs)`)
        .join(", ")}${
        entry.lifecycle === undefined
          ? ""
          : `; ${Object.entries(entry.lifecycle.summary)
              .map(([name, s]) => `${name} ${s.ms.median.toFixed(0)}/${s.ms.p95.toFixed(0)} ms`)
              .join(", ")}; failures ${entry.lifecycle.failures.length}`
      }`,
    )
  }
}
const stamp = new Date()
  .toISOString()
  .replace(/[-:]/g, "")
  .replace(/\.\d+Z$/, "Z")
const out = join(outDir, `${stamp}-local-lifecycle.json`)
await writeFile(
  out,
  `${JSON.stringify(
    {
      command: `node --expose-gc scripts/multi-ref/bench-lifecycle.mjs ${args.join(" ")}`.trim(),
      environment: {
        arch: arch(),
        cpus: cpus().length,
        cpuModel: cpus()[0]?.model,
        git: gitVersion,
        node: process.version,
        platform: platform(),
        release: release(),
      },
      kind: "gitdb.lifecycleBenchmark",
      parameters: { DISCOVERY_SAMPLES, POPULATIONS, SAMPLES, SPLITS, WARMUP },
      results,
      revision,
      startedAt: stamp,
      worktreeDirty: dirty,
    },
    null,
    2,
  )}\n`,
)
console.log(out)
await rm(scratch, { force: true, recursive: true })
