// Reproducible matched benchmark for #65: compares baseline `2d27313` against
// HEAD for all three issue #65 workloads on `remoteAuthoritative` stores:
//   1. Single-ref remoteAuthoritative write
//   2. No-op refresh() (remote unchanged)
//   3. 1-mutation cross-replica refresh() (plain refresh + refresh({ target: B }),
//      failing nonzero on any stale answer, row mismatch, cold-reader mismatch,
//      or unrelated-ref audit failure)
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
//     node scripts/bench-github-transport.mjs --target github --run-id i65-run1 --samples 6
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

function expectedRows(samples) {
  const rows = [{ payload: "seed", seq: 0 }]
  for (let i = 1; i <= samples; i++) {
    rows.push({ payload: `row-${i}`, seq: i })
  }
  return rows
}

function rowsMatch(actual, expected) {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false
  for (let i = 0; i < expected.length; i++) {
    if (actual[i]?.seq !== expected[i].seq || actual[i]?.payload !== expected[i].payload) {
      return false
    }
  }
  return true
}

function readStats(store) {
  return typeof store.githubTransportStats === "function" ? store.githubTransportStats() : null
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
  proactiveAuth,
  gitBinary,
  recorder,
}) {
  const cacheA = join(scratch, `cache-a-${label}`)
  const cacheB = join(scratch, `cache-b-${label}`)
  const cacheCold = join(scratch, `cache-cold-${label}`)
  const storeOpts = {
    gitBinary,
    identity: IDENTITY,
    publication: "remoteAuthoritative",
    ref,
    remote,
    ...(githubTransport ? { githubTransport } : {}),
    ...(persistentPlumbing !== undefined ? { persistentPlumbing } : {}),
    ...(proactiveAuth !== undefined ? { proactiveAuth } : {}),
  }
  const storeA = new lib.NativeGitPlaintextStore({ ...storeOpts, cacheDir: cacheA })
  const storeB = new lib.NativeGitPlaintextStore({ ...storeOpts, cacheDir: cacheB })

  const dbA = await lib.GitDb.open({ initialize: "ifMissing", store: storeA })
  await dbA.execute("CREATE TABLE logs (seq INT, payload TEXT)")
  await dbA.execute("INSERT INTO logs VALUES (0, 'seed')")

  const dbB = await lib.GitDb.open({ store: storeB })
  // Warm up smart-HTTP capabilities on storeB & persistent worker on storeA/storeB
  await dbB.refresh()

  const writeLatencies = []
  const writeProcs = []
  const writeNetProcs = []
  const writeHttpReqs = []
  const noopLatencies = []
  const noopProcs = []
  const noopNetworkGit = []
  const noopHttpReqs = []
  const xrepPlainLatencies = []
  const xrepPlainProcs = []
  const xrepPlainNetGit = []
  const xrepPlainHttpReqs = []
  const xrepTargetLatencies = []
  const xrepTargetProcs = []
  const xrepTargetNetGit = []
  const xrepTargetHttpReqs = []
  let stalePlain = 0
  let staleTarget = 0

  const startStatsB = readStats(storeB)
  // Count native HTTP exchanges separately from process launches. A push
  // can include an authentication challenge, advertisement and upload.
  function nativeRequests(calls) {
    if (!remote.startsWith("https://")) return 0
    let requests = 0
    for (const call of calls) {
      if (!["push", "fetch", "ls-remote"].includes(call.command)) continue
      if (!call.httpRequests) throw new Error("Missing native Git HTTPS request counts")
      requests += call.httpRequests
    }
    return requests
  }

  for (let i = 1; i <= samples; i++) {
    // 1. No-op refresh on Pod B (remote unchanged)
    const noopHttp0 = readStats(storeB)?.httpRequests ?? 0
    const noopMark = recorder.mark()
    const tNoop0 = performance.now()
    const noopRes = await dbB.refresh()
    noopLatencies.push(performance.now() - tNoop0)
    const noopCalls = recorder.since(noopMark)
    noopProcs.push(noopCalls.length)
    noopNetworkGit.push(
      noopCalls.filter((c) => c.command === "fetch" || c.command === "ls-remote").length,
    )
    noopHttpReqs.push(
      nativeRequests(noopCalls) + (readStats(storeB)?.httpRequests ?? 0) - noopHttp0,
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
    writeHttpReqs.push(nativeRequests(writeCalls))
    writeNetProcs.push(writeCalls.filter((c) => c.command === "push").length)
    const expectedRev = dbA.getRevision()?.revision

    // 3. 1-mutation cross-replica refresh on Pod B (alternating plain vs { target })
    const useTarget = i % 2 === 0
    const xHttp0 = readStats(storeB)?.httpRequests ?? 0
    const xMark = recorder.mark()
    const tX0 = performance.now()
    const xRes = useTarget ? await dbB.refresh({ target: expectedRev }) : await dbB.refresh()
    const xMs = performance.now() - tX0
    const xCalls = recorder.since(xMark)
    const xNet = xCalls.filter((c) => c.command === "fetch" || c.command === "ls-remote").length
    const xHttp = nativeRequests(xCalls) + (readStats(storeB)?.httpRequests ?? 0) - xHttp0
    if (useTarget) {
      xrepTargetLatencies.push(xMs)
      xrepTargetProcs.push(xCalls.length)
      xrepTargetNetGit.push(xNet)
      xrepTargetHttpReqs.push(xHttp)
      if (xRes.revision !== expectedRev) staleTarget += 1
    } else {
      xrepPlainLatencies.push(xMs)
      xrepPlainProcs.push(xCalls.length)
      xrepPlainNetGit.push(xNet)
      xrepPlainHttpReqs.push(xHttp)
      if (xRes.revision !== expectedRev) {
        stalePlain += 1
        await dbB.refresh({ target: expectedRev })
      }
    }
  }

  // Final integrity audit: compare exact expected rows across Pod A, Pod B, and a fresh cold reader
  await dbB.refresh({ target: dbA.getRevision()?.revision })
  const expected = expectedRows(samples)
  const rowsA = await dbA.query("SELECT seq, payload FROM logs ORDER BY seq")
  const rowsB = await dbB.query("SELECT seq, payload FROM logs ORDER BY seq")

  const storeCold = new lib.NativeGitPlaintextStore({
    cacheDir: cacheCold,
    gitBinary,
    identity: IDENTITY,
    publication: "remoteAuthoritative",
    ref,
    remote,
  })
  const dbCold = await lib.GitDb.open({ store: storeCold })
  const rowsCold = await dbCold.query("SELECT seq, payload FROM logs ORDER BY seq")

  const tipA = dbA.getRevision()?.revision
  const tipB = dbB.getRevision()?.revision
  const tipCold = dbCold.getRevision()?.revision
  const integrityOk =
    tipA === tipB &&
    tipA === tipCold &&
    rowsMatch(rowsA, expected) &&
    rowsMatch(rowsB, expected) &&
    rowsMatch(rowsCold, expected)
  const coldReaderOk = tipA === tipCold && rowsMatch(rowsCold, expected)

  const endStatsB = readStats(storeB)
  storeA.close?.()
  storeB.close?.()
  storeCold.close?.()

  return {
    coldReaderOk,
    integrityOk,
    label,
    samples,
    stalePlain,
    staleTarget,
    write: {
      gitProcessesP50: percentile(writeProcs, 50),
      httpRequestsP50: percentile(writeHttpReqs, 50),
      ms: summarize(writeLatencies),
      networkGitP50: percentile(writeNetProcs, 50),
    },
    noopRefresh: {
      gitProcessesP50: percentile(noopProcs, 50),
      httpRequestsP50: percentile(noopHttpReqs, 50),
      ms: summarize(noopLatencies),
      networkGitP50: percentile(noopNetworkGit, 50),
    },
    crossReplicaPlain: {
      gitProcessesP50: percentile(xrepPlainProcs, 50),
      httpRequestsP50: percentile(xrepPlainHttpReqs, 50),
      ms: summarize(xrepPlainLatencies),
      networkGitP50: percentile(xrepPlainNetGit, 50),
    },
    crossReplicaTarget: {
      gitProcessesP50: percentile(xrepTargetProcs, 50),
      httpRequestsP50: percentile(xrepTargetHttpReqs, 50),
      ms: summarize(xrepTargetLatencies),
      networkGitP50: percentile(xrepTargetNetGit, 50),
    },
    smartHttpDeltaB:
      startStatsB && endStatsB
        ? {
            capabilityRequests: endStatsB.capabilityRequests - startStatsB.capabilityRequests,
            httpRequests: endStatsB.httpRequests - startStatsB.httpRequests,
            lsRefsFallbacks: endStatsB.lsRefsFallbacks - startStatsB.lsRefsFallbacks,
            lsRefsHits: endStatsB.lsRefsHits - startStatsB.lsRefsHits,
            lsRefsRequests: endStatsB.lsRefsRequests - startStatsB.lsRefsRequests,
            packBytesImported: endStatsB.packBytesImported - startStatsB.packBytesImported,
            packFetchRequests: endStatsB.packFetchRequests - startStatsB.packFetchRequests,
            packFetchesFallback: endStatsB.packFetchesFallback - startStatsB.packFetchesFallback,
            packFetchesSucceeded: endStatsB.packFetchesSucceeded - startStatsB.packFetchesSucceeded,
            restApiRateLimitCost: 0,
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
  const recorder = await GitSpawnRecorder.create({ countHttp: target === "github" })
  recorder.install()
  let auditFailed = false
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
          label: "head-native-plumbing-proactive",
          lib: headLib,
          persistentPlumbing: true,
          proactiveAuth: true,
          recorder,
          ref: `${namespace}head-proactive`,
          remote,
          samples,
          scratch,
        }),
      )
      results.push(
        await runWorkloads({
          gitBinary,
          githubTransport: { packFetch: true, token },
          label: "head-smart-http-v2",
          lib: headLib,
          persistentPlumbing: true,
          proactiveAuth: true,
          recorder,
          ref: `${namespace}head-smart-v2`,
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
        auditFailed = true
      }
    }

    const staleTotal = results.reduce((sum, r) => sum + r.stalePlain + r.staleTarget, 0)
    const integrityFailed = results.some((r) => !r.integrityOk || !r.coldReaderOk)

    const report = {
      baselineRevision: BASELINE_REV,
      environment: {
        arch: process.arch,
        gitVersion: execFileSync(gitBinary, ["--version"], { encoding: "utf8" }).trim(),
        nodeVersion: process.version,
        platform: process.platform,
      },
      headRevision: headRev,
      httpRequestScope: "nativeGitAndPooled",
      namespace,
      repoAudit:
        target === "github"
          ? {
              after: repoAuditAfter,
              before: repoAuditBefore,
              unrelatedRefsUnchanged: !auditFailed,
            }
          : null,
      results,
      runId,
      samples,
      target,
    }

    const json = JSON.stringify(report, null, 2)
    if (outPath !== null) {
      writeFileSync(outPath, `${json}\n`, "utf8")
    }
    console.log(json)

    if (auditFailed) {
      throw new Error("AUDIT FAILURE: unrelated remote refs changed during benchmark!")
    }
    if (staleTotal > 0) {
      throw new Error(`STALE READ FAILURE: observed ${staleTotal} stale cross-replica read(s)!`)
    }
    if (integrityFailed) {
      throw new Error("INTEGRITY FAILURE: expected rows or cold-reader verification failed!")
    }
  } finally {
    recorder.uninstall()
    rmSync(scratch, { force: true, recursive: true })
  }
}

await main()
