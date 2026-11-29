// Atomic cross-database publication benchmark (#31), hermetic.
//
//   corepack pnpm build && node scripts/multi-ref/bench-group-publication.mjs \
//     [--refs 1,2,5,10] [--samples 21] [--warmup 3] [--out evidence/multi-ref]
//
// Transport: Git's local transport (file://) to a temporary bare remote with
// reftable ref storage, the only group transport GitDB certifies (#31). No
// live GitHub run: GitHub is refused by the publisher (see PUBLICATION.md).
//
// Fixture (matched for every path): 10 group refs `g<i>` and 10 sequential
// refs `s<i>` under `refs/gitdb-bench/publication/`, each starting at the same
// default-branch commit (README and unrelated files) and initialized by
// GitDB (remoteAuthoritative, `items` table, 20 seed rows in one
// transaction), default snapshot policy (`everyMutation`: every candidate
// carries its visible snapshot). Group handles share one cache; sequential
// handles share another, on the same remote. 200 further refs are never
// touched.
//
// Workload: one new row per participant per sample (unique ids).
// - group N: `stageCrossDatabaseTransaction` over N group handles with the
//   real `NativeGitGroupPublisher` (the publisher `transactAcross` uses),
//   wrapped only to time its `admit` and `publish`.
// - single: an ordinary single-ref remote-authoritative write on s0 (the
//   matched 1-ref publication), timed around its staged `publish()`.
// - sequential N (N > 1): the same row written to s0..s(N-1) one ordinary
//   write after another (N pushes): the sequential control #31 compares
//   against, which GitDB never uses for a group.
// Paths alternate order per sample.
//
// Per sample: publication ms (group: guards, readiness and transport
// recheck, candidate validation, the push and the acknowledgement; single:
// guard, durable attempt record, push and settlement), total transaction
// ms, Git processes and network operations (a logging `gitBinary` wrapper:
// receive-pack runs inside the push and is not a separate client process),
// pushes, and the remote's object storage growth (`count-objects -v`,
// loose plus packed KiB) as the bytes it received.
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
const REFS = option("--refs", "1,2,5,10")
  .split(",")
  .map((item) => Number.parseInt(item, 10))
const SAMPLES = Number.parseInt(option("--samples", "21"), 10)
const WARMUP = Number.parseInt(option("--warmup", "3"), 10)
const outDir = resolve(repoRoot, option("--out", "evidence/multi-ref"))
const FLEET = Math.max(...REFS)
const UNTOUCHED_REFS = 200

const dist = resolve(repoRoot, "dist")
const { defineTable, GitDb, NativeGitPlaintextStore } = await import(`${dist}/src/index.js`)
const { stageCrossDatabaseTransaction } = await import(`${dist}/src/gitdb/cross-database.js`)
const { NativeGitGroupPublisher } = await import(
  `${dist}/src/native-git/native-git-group-publication.js`
)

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

const scratch = await mkdtemp(join(tmpdir(), "gitdb-group-publication-bench-"))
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

async function git(gitArgs) {
  return (await run(realGit, gitArgs, { maxBuffer: 64 * 1024 * 1024 })).stdout.trim()
}

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

const remoteDir = join(scratch, "remote.git")
await git([
  "init",
  "--bare",
  "--quiet",
  "--initial-branch=main",
  "--ref-format=reftable",
  remoteDir,
])
const work = join(scratch, "seed")
await git(["init", "--quiet", "--initial-branch=main", work])
await writeFile(join(work, "README.md"), "# fixture\n")
await mkdir(join(work, "docs"), { recursive: true })
await writeFile(join(work, "docs", "notes.md"), "# Shared notes\n")
await git(["-C", work, "add", "."])
await git(["-C", work, "commit", "--quiet", "-m", "initial"])
await git(["-C", work, "push", "--quiet", remoteDir, "main"])
const initial = await git(["--git-dir", remoteDir, "rev-parse", "refs/heads/main"])
const groupRefs = Array.from({ length: FLEET }, (_, i) => `refs/gitdb-bench/publication/g${i}`)
const seqRefs = Array.from({ length: FLEET }, (_, i) => `refs/gitdb-bench/publication/s${i}`)
for (const ref of [...groupRefs, ...seqRefs]) {
  await git(["--git-dir", remoteDir, "update-ref", ref, initial])
}
for (let i = 0; i < UNTOUCHED_REFS; i += 1) {
  await git(["--git-dir", remoteDir, "update-ref", `refs/gitdb-bench/other/o${i}`, initial])
}
const url = `file://${remoteDir}`
const groupCache = join(scratch, "group-cache.git")
const seqCache = join(scratch, "seq-cache.git")

/** Times a single-ref publication: the staged candidate's `publish()`. */
const singleTimer = { ms: 0 }
function timedStore(store) {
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
            const started = performance.now()
            try {
              return wrap(await staged.publish())
            } finally {
              singleTimer.ms += performance.now() - started
            }
          },
        }
      },
    }
  }
  return {
    appendMutation: async (mutation) => await store.appendMutation(mutation),
    capabilities: store.capabilities,
    pinRevision: async (input) => wrap(await store.pinRevision(input)),
    readManifest: async () => await store.readManifest(),
    readMutations: async (segments) => await store.readMutations(segments),
    writeManifest: async (manifest) => await store.writeManifest(manifest),
  }
}

async function seededHandle(cacheDir, ref, timed) {
  const store = new NativeGitPlaintextStore({
    cacheDir,
    gitBinary: wrapper,
    publication: "remoteAuthoritative",
    ref,
    remote: url,
  })
  const seeded = await GitDb.open({
    initialize: "ifMissing",
    store,
    syncSchema: true,
    tables: [Item],
  })
  await seeded.transaction(async (tx) => {
    for (let i = 0; i < 20; i += 1) {
      await tx.execute(`INSERT INTO items (id, n, payload) VALUES ('seed-${i}', ${i}, 'seed ${i}')`)
    }
  })
  if (!timed) return seeded
  return await GitDb.open({
    store: timedStore(
      new NativeGitPlaintextStore({
        cacheDir,
        gitBinary: wrapper,
        publication: "remoteAuthoritative",
        ref,
        remote: url,
      }),
    ),
  })
}

const groupHandles = []
for (const ref of groupRefs) groupHandles.push(await seededHandle(groupCache, ref, false))
const seqHandles = []
for (const ref of seqRefs) seqHandles.push(await seededHandle(seqCache, ref, true))

const real = new NativeGitGroupPublisher()
const groupTimer = { admitMs: 0, publishMs: 0 }
const publisher = {
  admit: async (group) => {
    const started = performance.now()
    try {
      await real.admit(group)
    } finally {
      groupTimer.admitMs += performance.now() - started
    }
  },
  publish: async (group) => {
    const started = performance.now()
    try {
      return await real.publish(group)
    } finally {
      groupTimer.publishMs += performance.now() - started
    }
  },
}

async function remoteKiB() {
  const out = await git(["--git-dir", remoteDir, "count-objects", "-v"])
  const field = (name) => Number(new RegExp(`^${name}: (\\d+)$`, "m").exec(out)?.[1] ?? 0)
  return field("size") + field("size-pack")
}

let counter = 0
async function measure(action) {
  const before = (await logLines()).length
  const kib = await remoteKiB()
  singleTimer.ms = 0
  groupTimer.admitMs = 0
  groupTimer.publishMs = 0
  const started = performance.now()
  await action()
  const totalMs = performance.now() - started
  const lines = (await logLines()).slice(before)
  return {
    admitMs: groupTimer.admitMs,
    gitProcesses: lines.length,
    network: lines.filter((line) => NETWORK.test(line)).length,
    publicationMs: groupTimer.publishMs + singleTimer.ms,
    pushes: lines.filter((line) => / push /.test(` ${line} `)).length,
    remoteKiB: (await remoteKiB()) - kib,
    totalMs,
  }
}

const row = () => {
  counter += 1
  return `INSERT INTO items (id, n, payload) VALUES ('s${counter}', ${counter}, 'payload ${counter}')`
}

async function groupSample(n) {
  const participants = Object.fromEntries(groupHandles.slice(0, n).map((db, i) => [`p${i}`, db]))
  const sql = row()
  return await measure(async () => {
    const result = await stageCrossDatabaseTransaction(
      participants,
      async (tx) => {
        for (const participant of Object.values(tx)) await participant.execute(sql)
      },
      { publisher },
    )
    if (result.transactionId === null) throw new Error("group published nothing")
  })
}

async function sequentialSample(n) {
  const sql = row()
  return await measure(async () => {
    for (const db of seqHandles.slice(0, n)) await db.execute(sql)
  })
}

function summary(samples) {
  const keys = [
    "publicationMs",
    "totalMs",
    "admitMs",
    "gitProcesses",
    "network",
    "pushes",
    "remoteKiB",
  ]
  return Object.fromEntries(keys.map((key) => [key, summarize(samples.map((s) => s[key]))]))
}

const results = []
for (const n of REFS) {
  const group = []
  const sequential = []
  for (let i = 0; i < WARMUP + SAMPLES; i += 1) {
    const order = i % 2 === 0 ? ["group", "sequential"] : ["sequential", "group"]
    for (const which of order) {
      const sample = which === "group" ? await groupSample(n) : await sequentialSample(n)
      if (i >= WARMUP) (which === "group" ? group : sequential).push(sample)
    }
  }
  const cell = {
    refs: n,
    samples: { group, [n === 1 ? "single" : "sequential"]: sequential },
    summary: { group: summary(group), [n === 1 ? "single" : "sequential"]: summary(sequential) },
  }
  results.push(cell)
  const g = cell.summary.group
  const s = cell.summary[n === 1 ? "single" : "sequential"]
  console.error(
    `refs=${n}: group publish ${g.publicationMs.median.toFixed(1)} / ${g.publicationMs.p95.toFixed(1)} ms (total ${g.totalMs.median.toFixed(1)}), pushes ${g.pushes.median}, net ${g.network.median}; ${n === 1 ? "single" : "sequential"} publish ${s.publicationMs.median.toFixed(1)} / ${s.publicationMs.p95.toFixed(1)} ms (total ${s.totalMs.median.toFixed(1)}), pushes ${s.pushes.median}`,
  )
}

// Every sample was confirmed: each group ref advanced by one commit per group sample.
const groupCommits = []
for (const ref of groupRefs) {
  groupCommits.push(Number(await git(["--git-dir", remoteDir, "rev-list", "--count", ref])))
}
const leftover = (
  await git(["--git-dir", groupCache, "for-each-ref", "--format=%(refname)", "refs/gitdb/"])
)
  .split("\n")
  .filter((ref) => ref.includes("/candidate/"))

const revision = await git(["-C", repoRoot, "rev-parse", "HEAD"])
const dirty = (await git(["-C", repoRoot, "status", "--porcelain", "--", "src"])) !== ""
const stamp = new Date()
  .toISOString()
  .replace(/[-:]/g, "")
  .replace(/\.\d+Z$/, "Z")
await mkdir(outDir, { recursive: true })
const file = join(outDir, `${stamp}-local-group-publication.json`)
await writeFile(
  file,
  `${JSON.stringify(
    {
      command: `node scripts/multi-ref/bench-group-publication.mjs ${args.join(" ")}`.trim(),
      environment: {
        arch: arch(),
        cpu: cpus()[0]?.model,
        cpus: cpus().length,
        git: await git(["--version"]),
        node: process.version,
        os: `${platform()} ${release()}`,
        transport: "file:// local bare remote, reftable ref storage, stock receive-pack",
      },
      fixture: {
        groupRefs: FLEET,
        sequentialRefs: FLEET,
        seedRowsPerRef: 20,
        snapshotPolicy: "everyMutation",
        untouchedRemoteRefs: UNTOUCHED_REFS,
      },
      groupRefCommits: groupCommits,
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
