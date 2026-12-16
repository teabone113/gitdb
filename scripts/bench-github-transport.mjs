// Reproducible matched benchmark for #65: compares baseline `2d27313` against
// HEAD for all three issue #65 workloads on `remoteAuthoritative` stores:
//   1. Single-ref remoteAuthoritative write
//   2. No-op refresh() (remote unchanged)
//   3. 1-mutation cross-replica refresh() (plain refresh + refresh({ target: B }),
//      counting stale answers as failures)
//
// Targets:
//   --target local  : hermetic local bare remote (no credentials, no network)
//   --target github : verified private teabone113/gitdb_store ONLY, using unique
//                     fresh run-specific refs under refs/gitdb-bench-live/<runId>/,
//                     create-only + exact leases, pre/post unrelated-ref audit.
//
// Usage:
//   node scripts/bench-github-transport.mjs --target local --samples 10
//   GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
//     node scripts/bench-github-transport.mjs --target github --run-id i65-run1 --samples 5
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { fileURLToPath, pathToFileURL } from "node:url"
import { checkRepository, validateRunId } from "./baseline/remote.mjs"
import { resolveGitHubToken } from "./baseline/targets.mjs"
import { GitSpawnRecorder } from "./compare/git-recorder.mjs"
import { applyNativeGitEnv, httpsRemote } from "./compare/native-env.mjs"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const BASELINE_REV = "2d27313d41ec94ae42576815b7a29fd185757b11"
const LIVE_OWNER = "teabone113"
const LIVE_REPO = "gitdb_store"
const LIVE_NAMESPACE = "refs/gitdb-bench-live/"
const IDENTITY = { email: "bench-i65@gitdb.local", name: "GitDB Bench #65" }

function parseArg(name, fallback) {
  const idx = process.argv.indexOf(name)
  return idx >= 0 && process.argv[idx + 1] !== undefined ? process.argv[idx + 1] : fallback
}

function percentile(values, p) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return +sorted[index].toFixed(1)
}

function summarize(samples) {
  return {
    count: samples.length,
    p50: percentile(samples, 50),
    p95: percentile(samples, 95),
    min: samples.length === 0 ? 0 : +Math.min(...samples).toFixed(1),
    max: samples.length === 0 ? 0 : +Math.max(...samples).toFixed(1),
  }
}

async function buildBaselineCheckout(scratch) {
  const baseDir = join(scratch, "base-2d27313")
  execFileSync("mkdir", ["-p", baseDir])
  execFileSync("sh", ["-c", `git archive ${BASELINE_REV} | tar -x -C "${baseDir}"`], { cwd: ROOT })
  symlinkSync(join(ROOT, "node_modules"), join(baseDir, "node_modules"))
  execFileSync(join(ROOT, "node_modules/.bin/tsc"), ["-p", "tsconfig.json"], { cwd: baseDir })
  return await import(pathToFileURL(join(baseDir, "dist/src/index.js")).href)
}

async function runWorkloads({
  label,
  lib,
  remote,
  ref,
  scratch,
  samples,
  githubTransport,
  persistentPlumbing,
  gitBinary,
  recorder,
}) {
  const cacheA = join(scratch, `cache-a-${label}`)
  const cacheB = join(scratch, `cache-b-${label}`)
  const storeA = new lib.NativeGitPlaintextStore({
    cacheDir: cacheA,
    gitBinary,
    identity: IDENTITY,
    publication: "remoteAuthoritative",
    ref,
    remote,
    ...(githubTransport ? { githubTransport } : {}),
    ...(persistentPlumbing !== undefined ? { persistentPlumbing } : {}),
  })
  const storeB = new lib.NativeGitPlaintextStore({
    cacheDir: cacheB,
    gitBinary,
    identity: IDENTITY,
    publication: "remoteAuthoritative",
    ref,
    remote,
    ...(githubTransport ? { githubTransport } : {}),
    ...(persistentPlumbing !== undefined ? { persistentPlumbing } : {}),
  })

  const dbA = await lib.GitDb.open({ initialize: "ifMissing", store: storeA })
  await dbA.execute("CREATE TABLE logs (seq INT, payload TEXT)")
  await dbA.execute("INSERT INTO logs VALUES (0, 'seed')")

  const dbB = await lib.GitDb.open({ store: storeB })
  // Warm up ETag on storeB & persistent worker on storeA/storeB
  await dbB.refresh()

  const writeLatencies = []
  const writeProcs = []
  const noopLatencies = []
  const noopProcs = []
  const noopNetworkGit = []
  const xrepPlainLatencies = []
  const xrepPlainProcs = []
  const xrepTargetLatencies = []
  const xrepTargetProcs = []
  let stalePlain = 0
  let staleTarget = 0

  const startStatsB =
    typeof storeB.githubTransportStats === "function" ? storeB.githubTransportStats() : null

  for (let i = 1; i <= samples; i++) {
    // 1. No-op refresh on Pod B (remote unchanged)
    const noopMark = recorder.mark()
    const tNoop0 = performance.now()
    const noopRes = await dbB.refresh()
    noopLatencies.push(performance.now() - tNoop0)
    const noopCalls = recorder.since(noopMark)
    noopProcs.push(noopCalls.length)
    noopNetworkGit.push(
      noopCalls.filter((c) => c.command === "fetch" || c.command === "ls-remote").length,
    )
    if (noopRes.materialization.kind !== "unchanged") {
      throw new Error(`${label}: expected unchanged refresh, got ${noopRes.materialization.kind}`)
    }

    // 2. Single-ref remoteAuthoritative write on Pod A
    const writeMark = recorder.mark()
    const tWrite0 = performance.now()
    await dbA.execute(`INSERT INTO logs VALUES (${i}, 'row-${i}')`)
    writeLatencies.push(performance.now() - tWrite0)
    const writeCalls = recorder.since(writeMark)
    writeProcs.push(writeCalls.length)
    const expectedRev = dbA.getRevision()?.revision

    // 3. 1-mutation cross-replica refresh on Pod B (alternating plain vs { target })
    const useTarget = i % 2 === 0
    const xMark = recorder.mark()
    const tX0 = performance.now()
    const xRes = useTarget ? await dbB.refresh({ target: expectedRev }) : await dbB.refresh()
    const xMs = performance.now() - tX0
    const xCalls = recorder.since(xMark)
    if (useTarget) {
      xrepTargetLatencies.push(xMs)
      xrepTargetProcs.push(xCalls.length)
      if (xRes.revision !== expectedRev) staleTarget += 1
    } else {
      xrepPlainLatencies.push(xMs)
      xrepPlainProcs.push(xCalls.length)
      if (xRes.revision !== expectedRev) {
        stalePlain += 1
        // Catch up so subsequent iterations start aligned
        await dbB.refresh({ target: expectedRev })
      }
    }
  }

  // Final integrity audit: Pod A and Pod B have exact same row count and max seq
  await dbB.refresh({ target: dbA.getRevision()?.revision })
  const rowsA = await dbA.query("SELECT COUNT(*) AS cnt FROM logs")
  const rowsB = await dbB.query("SELECT COUNT(*) AS cnt FROM logs")
  const integrityOk =
    rowsA[0]?.cnt === samples + 1 &&
    rowsB[0]?.cnt === samples + 1 &&
    dbA.getRevision()?.revision === dbB.getRevision()?.revision

  const endStatsB =
    typeof storeB.githubTransportStats === "function" ? storeB.githubTransportStats() : null
  storeA.close?.()
  storeB.close?.()

  return {
    label,
    integrityOk,
    stalePlain,
    staleTarget,
    write: {
      ms: summarize(writeLatencies),
      gitProcessesP50: percentile(writeProcs, 50),
    },
    noopRefresh: {
      ms: summarize(noopLatencies),
      gitProcessesP50: percentile(noopProcs, 50),
      networkGitP50: percentile(noopNetworkGit, 50),
    },
    crossReplicaPlain: {
      ms: summarize(xrepPlainLatencies),
      gitProcessesP50: percentile(xrepPlainProcs, 50),
    },
    crossReplicaTarget: {
      ms: summarize(xrepTargetLatencies),
      gitProcessesP50: percentile(xrepTargetProcs, 50),
    },
    githubTransportDeltaB:
      startStatsB && endStatsB
        ? {
            refChecks: endStatsB.refChecks - startStatsB.refChecks,
            refNotModified: endStatsB.refNotModified - startStatsB.refNotModified,
            refChanged: endStatsB.refChanged - startStatsB.refChanged,
            refFallbacks: endStatsB.refFallbacks - startStatsB.refFallbacks,
            deltaImportsSucceeded:
              endStatsB.deltaImportsSucceeded - startStatsB.deltaImportsSucceeded,
            deltaImportsFallback: endStatsB.deltaImportsFallback - startStatsB.deltaImportsFallback,
            restRequests: endStatsB.restRequests - startStatsB.restRequests,
            lastRateLimitRemaining: endStatsB.lastRateLimitRemaining,
          }
        : null,
  }
}

async function main() {
  const target = parseArg("--target", "local")
  const samples = Number.parseInt(parseArg("--samples", target === "github" ? "6" : "10"), 10)
  const outPath = parseArg("--out", null)
  const runId = validateRunId(parseArg("--run-id", `i65-${Date.now().toString(36)}`))
  const gitBinary = `${execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim()}/git`
  const headRev = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim()

  const scratch = mkdtempSync(join(tmpdir(), "gitdb-bench-i65-"))
  const recorder = await GitSpawnRecorder.create()
  recorder.install()
  try {
    const baseLib = await recorder.paused(async () => await buildBaselineCheckout(scratch))
    const headLib = await import(pathToFileURL(join(ROOT, "dist/src/index.js")).href)

    let remote
    let token = null
    let preflightOutside = null
    let repoAuditBefore = null
    let repoAuditAfter = null
    const namespace = `${LIVE_NAMESPACE}${runId}/`

    if (target === "github") {
      const owner = process.env.GITDB_BASELINE_OWNER?.trim() ?? ""
      const repo = process.env.GITDB_BASELINE_REPO?.trim() ?? ""
      if (owner !== LIVE_OWNER || repo !== LIVE_REPO) {
        throw new Error(
          `--target github requires GITDB_BASELINE_OWNER=${LIVE_OWNER} GITDB_BASELINE_REPO=${LIVE_REPO}`,
        )
      }
      applyNativeGitEnv()
      const cred = resolveGitHubToken()
      token = cred.token
      process.env.GITDB_GITHUB_TOKEN = token
      repoAuditBefore = await checkRepository({ owner, repo, token })
      remote = httpsRemote({ owner, repo })
      const lsAll = execFileSync(gitBinary, ["ls-remote", "--refs", "--", remote], {
        encoding: "utf8",
      })
        .split("\n")
        .filter(Boolean)
        .map((l) => l.split("\t"))
      if (lsAll.some(([, r]) => r.startsWith(namespace))) {
        throw new Error(`namespace ${namespace} is not empty; choose a fresh --run-id`)
      }
      preflightOutside = Object.fromEntries(
        lsAll.filter(([, r]) => !r.startsWith(namespace)).map(([s, r]) => [r, s]),
      )
    } else {
      const bare = join(scratch, "remote.git")
      execFileSync(gitBinary, ["init", "--bare", "--quiet", bare])
      remote = bare
    }

    const results = []
    results.push(
      await runWorkloads({
        gitBinary,
        label: "baseline-2d27313",
        lib: baseLib,
        recorder,
        ref: `${namespace}baseline`,
        remote,
        samples,
        scratch,
      }),
    )
    results.push(
      await runWorkloads({
        gitBinary,
        label: "head-native",
        lib: headLib,
        recorder,
        ref: `${namespace}head-native`,
        remote,
        samples,
        scratch,
      }),
    )
    if (target === "local") {
      results.push(
        await runWorkloads({
          gitBinary,
          label: "head-native-persistent-plumbing",
          lib: headLib,
          persistentPlumbing: true,
          recorder,
          ref: `${namespace}head-plumbing`,
          remote,
          samples,
          scratch,
        }),
      )
    }
    if (target === "github") {
      results.push(
        await runWorkloads({
          gitBinary,
          githubTransport: { deltaImport: true, publish: "disabled", token },
          label: "head-github-transport",
          lib: headLib,
          recorder,
          ref: `${namespace}head-gh-transport`,
          remote,
          samples,
          scratch,
        }),
      )
      repoAuditAfter = await checkRepository({ owner: LIVE_OWNER, repo: LIVE_REPO, token })
      const lsAfter = execFileSync(gitBinary, ["ls-remote", "--refs", "--", remote], {
        encoding: "utf8",
      })
        .split("\n")
        .filter(Boolean)
        .map((l) => l.split("\t"))
      const outsideAfter = Object.fromEntries(
        lsAfter.filter(([, r]) => !r.startsWith(namespace)).map(([s, r]) => [r, s]),
      )
      const unrelatedChanged = JSON.stringify(preflightOutside) !== JSON.stringify(outsideAfter)
      if (unrelatedChanged) {
        throw new Error("AUDIT FAILURE: unrelated remote refs changed during benchmark!")
      }
    }

    const report = {
      baselineRevision: BASELINE_REV,
      environment: {
        gitVersion: execFileSync(gitBinary, ["--version"], { encoding: "utf8" }).trim(),
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
      },
      headRevision: headRev,
      namespace,
      repoAudit:
        target === "github"
          ? { after: repoAuditAfter, before: repoAuditBefore, unrelatedRefsUnchanged: true }
          : null,
      runId,
      samples,
      target,
      results,
    }

    const json = JSON.stringify(report, null, 2)
    if (outPath !== null) {
      writeFileSync(outPath, `${json}\n`, "utf8")
    }
    console.log(json)
  } finally {
    recorder.uninstall()
    rmSync(scratch, { force: true, recursive: true })
  }
}

await main()
