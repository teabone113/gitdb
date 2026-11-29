// Matched branch versus custom-ref benchmark (#27).
//
//   corepack pnpm build && node scripts/full-ref/bench-full-ref.mjs [--samples 31] [--out evidence/full-ref]
//
// One temporary bare remote (file://) holds two database refs seeded
// identically through GitDB: `refs/heads/bench` (branch configuration) and
// `refs/gitdb-bench/projects/p-27` (custom ref). Each holds 100 rows written in
// 10 commits (10 rows per transaction) with the default snapshot policy. For
// every applicable publication mode each ref gets its own primed persistent
// cache (opened once before sampling). Samples interleave branch and custom
// ref and alternate which goes first, so drift affects both equally.
//
// Measured per mode and ref:
// - `open`: a new store and `GitDb.open` on the primed cache (sync and
//   remoteAuthoritative "validate" fetch the ref; localFirst and
//   remoteAuthoritative "cached" run no network operation).
// - `write`: one single-row INSERT on an open database (sync and
//   remoteAuthoritative push; localFirst commits locally only).
//
// Network operations are counted by a Git wrapper (`gitBinary`) that logs
// every invocation; fetch, push, ls-remote and remote-helper transport
// processes count as network. Both refs run through the same wrapper.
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
const SAMPLES = Number.parseInt(option("--samples", "31"), 10)
const WARMUP = Number.parseInt(option("--warmup", "3"), 10)
const outDir = resolve(repoRoot, option("--out", "evidence/full-ref"))

const { defineTable, GitDb, NativeGitPlaintextStore } = await import("../../dist/src/index.js")

const Row = defineTable({
  columns: { id: "STRING", n: "INT", payload: "STRING" },
  name: "items",
  primaryKey: "id",
  row: z.object({ id: z.string(), n: z.number(), payload: z.string() }),
})

const REFS = [
  { config: { branch: "bench" }, name: "branch", ref: "refs/heads/bench" },
  {
    config: { ref: "refs/gitdb-bench/projects/p-27" },
    name: "customRef",
    ref: "refs/gitdb-bench/projects/p-27",
  },
]
const MODES = [
  { name: "sync", open: {}, store: { publication: "sync" } },
  {
    name: "localFirst",
    open: {},
    store: { bootstrap: "remote", publication: "localFirst" },
  },
  {
    name: "remoteAuthoritative(validate)",
    open: {},
    store: { publication: "remoteAuthoritative" },
  },
  {
    name: "remoteAuthoritative(cached open)",
    open: { freshness: "cached" },
    store: { publication: "remoteAuthoritative" },
    writes: false,
  },
]

const env = {
  GIT_AUTHOR_EMAIL: "bench@gitdb.invalid",
  GIT_AUTHOR_NAME: "GitDB bench",
  GIT_COMMITTER_EMAIL: "bench@gitdb.invalid",
  GIT_COMMITTER_NAME: "GitDB bench",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
}
Object.assign(process.env, env)

const scratch = await mkdtemp(join(tmpdir(), "gitdb-full-ref-bench-"))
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

async function measure(action) {
  const before = (await logLines()).length
  const started = performance.now()
  const value = await action()
  const ms = performance.now() - started
  const lines = (await logLines()).slice(before)
  return {
    gitProcesses: lines.length,
    ms,
    network: lines.filter((line) => NETWORK.test(line)).length,
    value,
  }
}

/** A new bare remote whose two database refs hold the same 100 rows in 10 commits. */
async function seededRemote(label) {
  const remoteDir = join(scratch, `remote-${label}.git`)
  await run("git", ["init", "--bare", "--quiet", "--initial-branch=main", remoteDir])
  const remote = `file://${remoteDir}`
  for (const target of REFS) {
    const db = await GitDb.open({
      store: new NativeGitPlaintextStore({
        cacheDir: join(scratch, `seed-${label}-${target.name}.git`),
        remote,
        ...target.config,
      }),
      syncSchema: true,
      tables: [Row],
    })
    for (let commit = 0; commit < 10; commit += 1) {
      await db.transaction(async (tx) => {
        for (let row = 0; row < 10; row += 1) {
          const n = commit * 10 + row
          await tx.execute(
            `INSERT INTO items (id, n, payload) VALUES ('r${String(n).padStart(3, "0")}', ${n}, 'payload-${n}')`,
          )
        }
      })
    }
  }
  const refs = (await run("git", ["--git-dir", remoteDir, "for-each-ref"])).stdout
  return {
    refs: refs
      .trim()
      .split("\n")
      .map((line) => line.split("\t")[1]),
    remote,
  }
}

try {
  let refsAfterSeed = []
  const results = {}
  for (const mode of MODES) {
    // Each mode gets its own identically seeded remote, so earlier writes never leak.
    const seeded = await seededRemote(mode.name.replace(/\W/g, "_"))
    const remote = seeded.remote
    refsAfterSeed = seeded.refs
    const caches = Object.fromEntries(
      await Promise.all(
        REFS.map(async (target) => {
          const dir = join(scratch, `${mode.name.replace(/\W/g, "_")}-${target.name}`)
          await mkdir(dir, { recursive: true })
          return [target.name, join(dir, "cache.git")]
        }),
      ),
    )
    const store = (target) =>
      new NativeGitPlaintextStore({
        cacheDir: caches[target.name],
        gitBinary: wrapper,
        remote,
        ...mode.store,
        ...target.config,
      })
    // Prime: one validated open per cache (remoteAuthoritative needs a confirmed revision).
    for (const target of REFS) {
      const prime = await GitDb.open({ store: store(target) })
      const rows = await prime.query("SELECT COUNT(*) AS c FROM items")
      if (rows[0]?.c !== 100)
        throw new Error(`${mode.name} ${target.name}: ${JSON.stringify(rows)}`)
    }
    const samples = Object.fromEntries(REFS.map((t) => [t.name, { open: [], write: [] }]))
    const dbs = {}
    for (let i = 0; i < WARMUP + SAMPLES; i += 1) {
      const order = i % 2 === 0 ? REFS : [...REFS].reverse()
      for (const target of order) {
        const opened = await measure(
          async () => await GitDb.open({ ...mode.open, store: store(target) }),
        )
        if (i >= WARMUP) samples[target.name].open.push(opened)
        if (mode.writes === false) continue
        dbs[target.name] ??= await GitDb.open({ store: store(target) })
        const id = `w-${mode.name.replace(/\W/g, "_")}-${i}`
        const wrote = await measure(
          async () =>
            await dbs[target.name].execute(
              `INSERT INTO items (id, n, payload) VALUES ('${id}', ${1000 + i}, 'one row')`,
            ),
        )
        if (i >= WARMUP) samples[target.name].write.push(wrote)
      }
    }
    if (mode.name === "localFirst") {
      for (const target of REFS) await store(target).stopSynchronization?.()
    }
    const summary = {}
    for (const target of REFS) {
      summary[target.name] = {}
      for (const op of ["open", "write"]) {
        const list = samples[target.name][op]
        if (list.length === 0) continue
        summary[target.name][op] = {
          gitProcessesPerOp: summarize(list.map((s) => s.gitProcesses)).median,
          ms: summarize(list.map((s) => s.ms)),
          networkOpsMax: Math.max(...list.map((s) => s.network)),
          networkOpsPerOp: summarize(list.map((s) => s.network)).median,
        }
      }
    }
    const overhead = {}
    for (const op of ["open", "write"]) {
      const b = summary.branch[op]
      const c = summary.customRef[op]
      if (b === undefined || c === undefined) continue
      const pct = ((c.ms.median - b.ms.median) / b.ms.median) * 100
      overhead[op] = {
        medianOverheadPct: Number(pct.toFixed(2)),
        p95OverheadPct: Number((((c.ms.p95 - b.ms.p95) / b.ms.p95) * 100).toFixed(2)),
        withinTarget10Pct: pct <= 10,
      }
    }
    results[mode.name] = { overhead, summary }
    process.stderr.write(`[full-ref-bench] ${mode.name} ${JSON.stringify(overhead)}\n`)
  }

  const { stdout: revision } = await run("git", ["-C", repoRoot, "rev-parse", "HEAD"])
  const { stdout: gitVersion } = await run("git", ["--version"])
  const dirty = (await run("git", ["-C", repoRoot, "status", "--porcelain"])).stdout.trim() !== ""
  const evidence = {
    issue: 27,
    run: {
      command: `node scripts/full-ref/bench-full-ref.mjs --samples ${SAMPLES} --warmup ${WARMUP}`,
      environment: {
        arch: arch(),
        cpus: cpus().length,
        cpuModel: cpus()[0]?.model ?? null,
        gitVersion: gitVersion.trim(),
        node: process.version,
        platform: platform(),
        release: release(),
      },
      finishedAt: new Date().toISOString(),
      revision: revision.trim(),
      worktreeDirty: dirty,
      samples: SAMPLES,
      warmup: WARMUP,
      transport: "file:// bare remote, no user or system Git config",
    },
    fixture: {
      commits: 10,
      refs: REFS.map((r) => r.ref),
      remoteRefs: refsAfterSeed,
      rows: 100,
      rowsPerCommit: 10,
      snapshotPolicy: "default",
    },
    results,
  }
  await mkdir(outDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 13)
  const file = join(outDir, `${stamp}Z-local-bench.json`)
  await writeFile(file, `${JSON.stringify(evidence, null, 2)}\n`)
  process.stderr.write(`[full-ref-bench] wrote ${file}\n`)
} finally {
  await rm(scratch, { force: true, recursive: true })
}
