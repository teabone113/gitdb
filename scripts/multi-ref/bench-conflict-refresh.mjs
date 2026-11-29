// Multi-ref conflict detection and refresh benchmark (#29).
//
//   corepack pnpm build && node scripts/multi-ref/bench-conflict-refresh.mjs \
//     [--rounds 9] [--warmup 1] [--writers 1,4,16] [--refs 2] [--out evidence/multi-ref]
//
// Hermetic only: one temporary bare remote (file://) per writer count. Every
// round, all participants hold the same small database on `--refs` custom
// refs (`refs/gitdb-bench/mr/<i>`). Group publication goes through a
// TEST-ONLY transport: one `git push --atomic --porcelain` with an explicit
// `--force-with-lease` per ref from the writer's private cache. It is NOT the
// #31 publisher (no recovery record, capability probe, participant
// validation or local promotion), so its latency and throughput are not
// multi-ref transaction measurements; they only generate real group refusals.
//
// Two phases per writer count N (each writer: private cache + one GitDb
// handle per ref, opened through the public `GitDb.open` path):
//
// - `race`: N writers stage one INSERT per ref on the same base and push
//   concurrently. Reports confirmed winners per round (must be 1 when every
//   ref overlaps), conflict rate, indeterminate outcomes and confirmed
//   throughput of the transport race (confirmed winners / settle time, where
//   the round settles when every loser has observed and refreshed). With
//   N = 1 it is the uncontended success path: 1 push and 0 observation ops.
// - `stale`: an external writer publishes a group first, then N writers push
//   from the old base and are all refused, so N = 1 has a conflict too.
//
// For every refused writer, two separately timed steps:
//
// - conflict: `observeMultiRefConflict` (batched exact-ref observation after
//   the refusal + typed `GitDbMultiRefConflictError`), versus the control of
//   one Phase 3-style single-ref observation fetch per participant ref
//   (`observeRefsAfterRejection` with one ref at a time).
// - refresh: `refreshConflictedHandles` on the writer's handles, versus the
//   control of calling each handle's own `refresh({ target })` directly.
//
// Seam and control alternate by measured round (even seam, odd control),
// within the same process, remote, data and cache state. `--warmup` rounds
// run first and are not reported: a handle's first refresh after its open
// materializes in full (a visible-snapshot state is not a faithful basis for
// incremental replay), which would otherwise land only on the first variant. Network operations
// are counted per writer by a logging `gitBinary` wrapper (fetch, push,
// ls-remote, upload-pack, receive-pack).
import { execFile } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { arch, cpus, platform, release, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { summarize } from "../baseline/stats.mjs"

const run = promisify(execFile)
const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)))
const args = process.argv.slice(2)
const option = (name, fallback) => {
  const index = args.indexOf(name)
  return index === -1 ? fallback : args[index + 1]
}
const ROUNDS = Number.parseInt(option("--rounds", "9"), 10)
const WARMUP = Number.parseInt(option("--warmup", "1"), 10)
const WRITERS = option("--writers", "1,4,16")
  .split(",")
  .map((value) => Number.parseInt(value, 10))
const REF_COUNT = Number.parseInt(option("--refs", "2"), 10)
const outDir = resolve(repoRoot, option("--out", "evidence/multi-ref"))

const { GitDb, NativeGitPlaintextStore, refreshConflictedHandles } = await import(
  "../../dist/src/index.js"
)
const { observeMultiRefConflict, observeRefsAfterRejection } = await import(
  "../../dist/src/native-git/native-git-ref-observation.js"
)

Object.assign(process.env, {
  GIT_AUTHOR_EMAIL: "bench@gitdb.invalid",
  GIT_AUTHOR_NAME: "GitDB bench",
  GIT_COMMITTER_EMAIL: "bench@gitdb.invalid",
  GIT_COMMITTER_NAME: "GitDB bench",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
})

const REFS = Array.from({ length: REF_COUNT }, (_, index) => `refs/gitdb-bench/mr/${index}`)
const NETWORK = /(?:^| )(fetch|push|ls-remote|upload-pack|receive-pack)(?: |$)/
/** Local, network-free repository identity resolution (#29 review fix). */
const IDENTITY = / remote get-url | config --null --get-regexp \^url/
const scratch = await mkdtemp(join(tmpdir(), "gitdb-multi-ref-bench-"))
const realGit = (await run("sh", ["-c", "command -v git"])).stdout.trim()
let writerCount = 0

async function writer(remote, label) {
  writerCount += 1
  const dir = join(scratch, `${label}-${writerCount}`)
  await mkdir(dir, { recursive: true })
  const log = join(dir, "git.log")
  const binary = join(dir, "git")
  await writeFile(binary, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${realGit}' "$@"\n`)
  await chmod(binary, 0o755)
  const cacheDir = join(dir, "cache.git")
  const handles = []
  for (const ref of REFS) {
    const store = new NativeGitPlaintextStore({
      cacheDir,
      gitBinary: binary,
      publication: "remoteAuthoritative",
      ref,
      remote,
    })
    handles.push({ db: await GitDb.open({ store }), ref, store })
  }
  const lines = async () => {
    try {
      return (await readFile(log, "utf8")).split("\n").filter(Boolean)
    } catch {
      return []
    }
  }
  return { binary, cacheDir, handles, lines }
}

async function measured(who, action) {
  const before = (await who.lines()).length
  const started = performance.now()
  const value = await action()
  const ms = performance.now() - started
  const lines = (await who.lines()).slice(before)
  return {
    identity: lines.filter((line) => IDENTITY.test(line)).length,
    ms,
    network: lines.filter((line) => NETWORK.test(line)).length,
    processes: lines.length,
    value,
  }
}

/** TEST-ONLY: stages one INSERT per handle on exactly its installed revision. */
async function stageAll(who, tag) {
  const participants = []
  for (const { db, ref, store } of who.handles) {
    const pinned = await store.pinRevision({ freshness: "cached" })
    try {
      if (pinned.revision !== (db.getRevision()?.revision ?? null)) {
        throw new Error(`cache pin is not the handle revision for ${ref}`)
      }
      const manifest = pinned.manifest
      const sequence = manifest.sequence + 1
      const at = new Date().toISOString()
      const staged = await pinned.stage({
        manifest: {
          ...manifest,
          logSegments: [...manifest.logSegments, sequence.toString().padStart(20, "0")],
          sequence,
          updatedAt: at,
        },
        mutations: [
          { at, sequence, sql: `INSERT INTO items (id, n) VALUES ('${tag}', ${sequence})` },
        ],
      })
      participants.push({
        expectedRevision: pinned.revision,
        prefix: store.prefix,
        ref,
        staged,
      })
    } finally {
      await pinned.release()
    }
  }
  return participants
}

/** TEST-ONLY: one atomic push with one explicit lease per ref. */
async function pushGroup(who, remote, participants) {
  let outcome
  try {
    await run(who.binary, [
      "--git-dir",
      who.cacheDir,
      "push",
      "--atomic",
      "--porcelain",
      "--no-verify",
      ...participants.map((p) => `--force-with-lease=${p.ref}:${p.expectedRevision ?? ""}`),
      remote,
      ...participants.map((p) => `${p.staged.revision}:${p.ref}`),
    ])
    outcome = "accepted"
  } catch (error) {
    outcome = /\[rejected\]|\[remote rejected\]/.test(String(error.stdout ?? ""))
      ? "refused"
      : "indeterminate"
  }
  for (const p of participants) await p.staged.discard().catch(() => undefined)
  return outcome
}

async function observeAndRefresh(who, remote, participants, useSeam) {
  if (useSeam) {
    const conflict = await measured(who, async () =>
      observeMultiRefConflict({
        cacheDir: who.cacheDir,
        gitBinary: who.binary,
        message: "bench group refused",
        participants,
        remote,
      }),
    )
    const refresh = await measured(who, async () =>
      refreshConflictedHandles(
        conflict.value.conflict,
        who.handles.map((h) => h.db),
      ),
    )
    const outcomes = refresh.value.refreshes.map((r) => r.outcome)
    if (outcomes.some((o) => o !== "installed")) throw new Error(`refresh: ${outcomes}`)
    return {
      conflict: pick(conflict),
      kinds: refresh.value.refreshes.map((r) => r.result.materialization.kind),
      refresh: pick(refresh),
      stale: conflict.value.conflict.stale.length,
    }
  }
  const conflict = await measured(who, async () => {
    const observed = new Map()
    for (const { ref } of participants) {
      const one = await observeRefsAfterRejection({
        cacheDir: who.cacheDir,
        gitBinary: who.binary,
        refs: [ref],
        remote,
      })
      observed.set(ref, one.observations.get(ref))
    }
    return observed
  })
  const refresh = await measured(who, async () => {
    const results = []
    for (const handle of who.handles) {
      const observed = conflict.value.get(handle.ref)
      results.push(await handle.db.refresh({ target: observed.revision }))
    }
    return results
  })
  return {
    conflict: pick(conflict),
    kinds: refresh.value.map((r) => r.materialization.kind),
    refresh: pick(refresh),
    stale: [...conflict.value.values()].filter((o) => o.status === "observed").length,
  }
}

function pick({ identity, ms, network, processes }) {
  return { identity, ms, network, processes }
}

async function seededRemote(label) {
  const remoteDir = join(scratch, `remote-${label}.git`)
  await run("git", ["init", "--bare", "--quiet", "--initial-branch=main", remoteDir])
  const remote = `file://${remoteDir}`
  for (const ref of REFS) {
    await GitDb.open({
      initialize: "ifMissing",
      store: new NativeGitPlaintextStore({
        cacheDir: join(scratch, `seed-${label}.git`),
        publication: "remoteAuthoritative",
        ref,
        remote,
      }),
      syncSchema: true,
      tables: [{ columns: { id: "STRING", n: "INT" }, name: "items", primaryKey: "id" }],
    })
  }
  return remote
}

async function syncAll(writers) {
  await Promise.all(
    writers.map(async (who) => {
      for (const h of who.handles) await h.db.refresh()
    }),
  )
}

const samples = []
try {
  for (const n of WRITERS) {
    for (const phase of ["race", "stale"]) {
      const remote = await seededRemote(`${phase}-${n}`)
      const writers = []
      for (let i = 0; i < n; i += 1) writers.push(await writer(remote, `${phase}-${n}-w${i}`))
      const external = phase === "stale" ? await writer(remote, `${phase}-${n}-x`) : null
      for (let round = 0; round < WARMUP + ROUNDS; round += 1) {
        await syncAll(external === null ? writers : [...writers, external])
        const useSeam = (round - WARMUP) % 2 === 0
        const staged = []
        for (const [i, who] of writers.entries())
          staged.push(await stageAll(who, `r${round}-w${i}`))
        if (external !== null) {
          const ext = await stageAll(external, `r${round}-x`)
          if ((await pushGroup(external, remote, ext)) !== "accepted") throw new Error("external")
        }
        const started = performance.now()
        const pushes = await Promise.all(
          writers.map(async (who, i) => {
            const before = (await who.lines()).length
            const outcome = await pushGroup(who, remote, staged[i])
            const lines = (await who.lines()).slice(before)
            const network = lines.filter((l) => NETWORK.test(l)).length
            const identity = lines.filter((l) => IDENTITY.test(l)).length
            return { identity, network, outcome, processes: lines.length }
          }),
        )
        const losers = await Promise.all(
          writers.map(async (who, i) =>
            pushes[i].outcome === "refused"
              ? await observeAndRefresh(who, remote, staged[i], useSeam)
              : null,
          ),
        )
        const settleMs = performance.now() - started
        samples.push({
          losers: losers.filter(Boolean),
          n,
          phase,
          pushes,
          round,
          settleMs,
          variant: useSeam ? "seam" : "control",
          warmup: round < WARMUP,
        })
      }
    }
  }

  const report = { cells: [] }
  for (const n of WRITERS) {
    for (const phase of ["race", "stale"]) {
      const rounds = samples.filter((s) => s.n === n && s.phase === phase && !s.warmup)
      const pushes = rounds.flatMap((s) => s.pushes)
      const winners = rounds.map((s) => s.pushes.filter((p) => p.outcome === "accepted").length)
      const cell = {
        acceptedPushIdentity: summarize(
          pushes.filter((p) => p.outcome === "accepted").map((p) => p.identity),
        ),
        acceptedPushNetwork: summarize(
          pushes.filter((p) => p.outcome === "accepted").map((p) => p.network),
        ),
        acceptedPushProcesses: summarize(
          pushes.filter((p) => p.outcome === "accepted").map((p) => p.processes),
        ),
        conflictRate: pushes.filter((p) => p.outcome === "refused").length / pushes.length,
        confirmedThroughputPerSec:
          winners.reduce((a, b) => a + b, 0) / (rounds.reduce((a, s) => a + s.settleMs, 0) / 1000),
        indeterminate: pushes.filter((p) => p.outcome === "indeterminate").length,
        n,
        phase,
        rounds: rounds.length,
        variants: {},
        winnersPerRound: winners,
      }
      for (const variant of ["seam", "control"]) {
        const losers = rounds.filter((s) => s.variant === variant).flatMap((s) => s.losers)
        cell.variants[variant] = {
          conflictIdentity: summarize(losers.map((l) => l.conflict.identity)),
          conflictMs: summarize(losers.map((l) => l.conflict.ms)),
          conflictNetwork: summarize(losers.map((l) => l.conflict.network)),
          conflictProcesses: summarize(losers.map((l) => l.conflict.processes)),
          materialization: Object.fromEntries(
            ["incremental", "full", "unchanged"].map((k) => [
              k,
              losers.flatMap((l) => l.kinds).filter((x) => x === k).length,
            ]),
          ),
          refreshIdentity: summarize(losers.map((l) => l.refresh.identity)),
          refreshMs: summarize(losers.map((l) => l.refresh.ms)),
          refreshNetwork: summarize(losers.map((l) => l.refresh.network)),
          refreshProcesses: summarize(losers.map((l) => l.refresh.processes)),
          refusedWriters: losers.length,
        }
      }
      report.cells.push(cell)
    }
  }
  const revision = (await run("git", ["rev-parse", "HEAD"], { cwd: repoRoot })).stdout.trim()
  const gitVersion = (await run("git", ["--version"])).stdout.trim()
  const evidence = {
    benchmark: "multi-ref-conflict-refresh",
    environment: {
      arch: arch(),
      cpus: cpus().length,
      git: gitVersion,
      node: process.version,
      platform: `${platform()} ${release()}`,
    },
    note: "Hermetic file:// remote. Group pushes use a TEST-ONLY atomic transport, not the #31 publisher; push latency and throughput are not transaction measurements.",
    parameters: { refs: REF_COUNT, rounds: ROUNDS, warmup: WARMUP, writers: WRITERS },
    report,
    revision,
    samples,
  }
  await mkdir(outDir, { recursive: true })
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z")
  const file = join(outDir, `${stamp}-conflict-refresh-local.json`)
  await writeFile(file, `${JSON.stringify(evidence, null, 2)}\n`)
  const fmt = (s) => (s.median === null ? "-" : `${s.median.toFixed(1)} / ${s.p95.toFixed(1)}`)
  console.log(`wrote ${file}`)
  console.log(
    "| N | phase | variant | refused | conflict ms med/p95 | conflict net med/p95 | refresh ms med/p95 | refresh net med/p95 | materialization | conflict rate | winners/round | confirmed/s | indeterminate |",
  )
  console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |")
  for (const cell of report.cells) {
    for (const [variant, v] of Object.entries(cell.variants)) {
      console.log(
        `| ${cell.n} | ${cell.phase} | ${variant} | ${v.refusedWriters} | ${fmt(v.conflictMs)} | ${fmt(v.conflictNetwork)} | ${fmt(v.refreshMs)} | ${fmt(v.refreshNetwork)} | ${
          Object.entries(v.materialization)
            .filter(([, c]) => c > 0)
            .map(([k, c]) => `${k} ${c}`)
            .join(", ") || "-"
        } | ${(cell.conflictRate * 100).toFixed(0)}% | ${[...new Set(cell.winnersPerRound)].join("/")} | ${cell.confirmedThroughputPerSec.toFixed(2)} | ${cell.indeterminate} |`,
      )
    }
  }
} finally {
  await rm(scratch, { force: true, recursive: true })
}
