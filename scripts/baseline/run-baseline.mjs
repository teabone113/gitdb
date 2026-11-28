// Baseline runner for issue #3: measures the unmodified GitHub plaintext REST
// store (target=github) or the local plaintext store (target=local, reference only)
// over deterministic synthetic fixtures, writing one raw JSON file per profile.
//
//   node scripts/baseline/run-baseline.mjs --target github --profiles p1-small
//
// Live runs require GITDB_BASELINE_OWNER and GITDB_BASELINE_REPO and refuse to
// write to a repository that is not private.
import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import { arch, cpus, platform, release, totalmem } from "node:os"
import { join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { numberEnv, writeJson } from "../benchmark-utils.mjs"
import { copyFixture, pushFixture, seedFixture } from "./fixtures.mjs"
import { HttpRecorder } from "./instrumentation.mjs"
import { DEFAULT_PROFILE_IDS, MUTATIONS_PER_TRANSACTION, profileById } from "./profiles.mjs"
import { assertNoSecrets } from "./stats.mjs"
import { DEFAULT_PREFIX, makeStoreFactory, readBackGitHub, resolveGitHubToken } from "./targets.mjs"
import {
  errorMessage,
  HOT_QUERIES,
  measureHotQueries,
  measureOpen,
  measureWrites,
  SNAPSHOT_POLICY,
  verifyCommittedState,
} from "./workloads.mjs"

const run = promisify(execFile)
const here = fileURLToPath(new URL(".", import.meta.url))
const repoRoot = resolve(here, "..", "..")
export const BASELINE_SHA = "d5f4ca27702904539a7c1f1a3b70d2fac5cf5063"

const args = parseArgs(process.argv.slice(2))
const target = args.target ?? "local"
const profileIds = (args.profiles ?? DEFAULT_PROFILE_IDS.join(",")).split(",").filter(Boolean)
const outDir = resolve(repoRoot, args.out ?? join("evidence", "baseline"))
const runId =
  args["run-id"] ??
  new Date()
    .toISOString()
    .replaceAll(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z")
const prefix = process.env.GITDB_BASELINE_PREFIX ?? DEFAULT_PREFIX

const samplePlan = {
  cold: numberEnv("GITDB_BASELINE_COLD", 7),
  hot: numberEnv("GITDB_BASELINE_HOT", 200),
  hotWarmup: numberEnv("GITDB_BASELINE_HOT_WARMUP", 20),
  paceMs: numberEnv("GITDB_BASELINE_PACE_MS", target === "github" ? 5000 : 1),
  replay: numberEnv("GITDB_BASELINE_REPLAY", 3),
  replayLongHistory: numberEnv("GITDB_BASELINE_REPLAY_LONG", 1),
  warm: numberEnv("GITDB_BASELINE_WARM", 10),
  writes: Object.fromEntries(
    MUTATIONS_PER_TRANSACTION.map((k) => [
      k,
      numberEnv(`GITDB_BASELINE_WRITES_${k}`, k === 1 ? 7 : k === 10 ? 5 : 3),
    ]),
  ),
}

const credential = target === "github" ? resolveGitHubToken() : null
const github =
  target === "github"
    ? {
        owner: requireEnv("GITDB_BASELINE_OWNER"),
        pushUrl:
          process.env.GITDB_BASELINE_PUSH_URL ??
          `git@github.com:${process.env.GITDB_BASELINE_OWNER}/${process.env.GITDB_BASELINE_REPO}.git`,
        repo: requireEnv("GITDB_BASELINE_REPO"),
      }
    : null

const environment = await environmentMetadata()
log(`run ${runId} target=${target} profiles=${profileIds.join(",")}`)

for (const id of profileIds) {
  const profile = profileById(id)
  const evidence = await runProfile(profile)
  const file = join(outDir, `${runId}-${target}-${id}.json`)
  const serialized = `${JSON.stringify(evidence, null, 2)}\n`
  assertNoSecrets(serialized, credential === null ? [] : [credential.token])
  await writeJson(file, evidence)
  log(`wrote ${file}`)
}

async function runProfile(profile) {
  const fixtureDir = resolve(repoRoot, ".gitdb", "baseline-fixtures", runId, profile.id)
  log(`${profile.id}: seeding ${profile.rows} rows / ${profile.commits} commits`)
  const fixture = await seedFixture({ directory: fixtureDir, profile })
  const evidence = {
    environment,
    fixture: { ...fixture, ...profile },
    run: {
      baselineSha: BASELINE_SHA,
      credentialSource: credential?.source ?? null,
      prefix,
      runId,
      samplePlan,
      snapshotPolicy: SNAPSHOT_POLICY,
      startedAt: new Date().toISOString(),
      target,
    },
    workloads: {},
  }

  let config
  if (target === "github") {
    const branch = `gitdb-baseline/${runId}/${profile.id}`
    const push = await pushFixture({ branch, directory: fixtureDir, pushUrl: github.pushUrl })
    const readBack = await readBackGitHub({
      branch,
      owner: github.owner,
      repo: github.repo,
      token: credential.token,
    })
    if (readBack.private !== true) {
      throw new Error(`refusing to benchmark against non-private repository ${readBack.fullName}`)
    }
    if (readBack.refSha !== fixture.commitSha) {
      throw new Error(`ref read-back mismatch for ${branch}`)
    }
    evidence.remote = { ...readBack, owner: github.owner, push, repo: github.repo }
    config = {
      branch,
      owner: github.owner,
      prefix,
      repo: github.repo,
      target,
      token: credential.token,
    }
    log(`${profile.id}: pushed ${readBack.fullName}@${branch} (${readBack.refSha})`)
  } else {
    const root = resolve(repoRoot, ".gitdb", "baseline-local", runId, profile.id)
    await copyFixture({ from: fixtureDir, to: root })
    config = { prefix, root, target }
  }

  const makeStore = makeStoreFactory(config)
  const recorder = target === "github" ? new HttpRecorder({ prefix }) : undefined
  recorder?.install()
  const expectedRows = profile.rows

  evidence.workloads.coldOpen = await captureWorkload(
    "cold open",
    async () => await coldOpenSamples(config, expectedRows, samplePlan.cold),
  )
  const coldOk = evidence.workloads.coldOpen.samples?.some((sample) => sample.ok) === true
  if (!coldOk) {
    log(`${profile.id}: cold open failed; skipping remaining workloads`)
    recorder?.uninstall()
    evidence.run.finishedAt = new Date().toISOString()
    return evidence
  }

  // Prime the in-process connection pool and JIT once; this open is not a sample.
  await measureOpen({ expectedRows, makeStore, recorder })
  evidence.workloads.warmReopen = await captureWorkload("warm reopen", async () => {
    const samples = []
    for (let index = 0; index < samplePlan.warm; index += 1) {
      samples.push((await measureOpen({ expectedRows, makeStore, recorder })).sample)
    }
    return { samples }
  })

  const opened = await measureOpen({ expectedRows, makeStore, recorder })
  evidence.workloads.hotQueries = await captureWorkload("hot queries", async () => ({
    queries: await measureHotQueries({
      db: opened.db,
      recorder,
      rows: profile.rows,
      samples: samplePlan.hot,
      warmup: samplePlan.hotWarmup,
    }),
  }))

  const replayCount = profile.commits >= 1000 ? samplePlan.replayLongHistory : samplePlan.replay
  evidence.workloads.replayOpen = await captureWorkload("replay open", async () => {
    const samples = []
    for (let index = 0; index < replayCount; index += 1) {
      samples.push(
        (await measureOpen({ expectedRows, hideVisibleSnapshot: true, makeStore, recorder }))
          .sample,
      )
    }
    return { samples }
  })

  const writePlan = MUTATIONS_PER_TRANSACTION.map((mutations) => ({
    mutations,
    samples: samplePlan.writes[mutations],
  }))
  let expected = new Map()
  evidence.workloads.writes = await captureWorkload("writes", async () => {
    const result = await measureWrites({
      db: opened.db,
      paceMs: samplePlan.paceMs,
      plan: writePlan,
      recorder,
      revisionBase: 1_000_000,
      rows: profile.rows,
      storeCalls: opened.calls,
    })
    expected = result.expected
    return { plan: writePlan, samples: result.samples }
  })

  evidence.workloads.postWriteReopen = await captureWorkload("post-write reopen", async () => {
    const reopened = await measureOpen({ expectedRows, makeStore, recorder })
    const verification = await verifyCommittedState({ db: reopened.db, expected })
    return { samples: [reopened.sample], verification }
  })

  recorder?.uninstall()
  evidence.run.finishedAt = new Date().toISOString()
  evidence.run.lastRateLimit = recorder?.lastRateLimit ?? null
  evidence.hotQueryDefinitions = HOT_QUERIES.map((query) => ({
    key: query.key,
    sql: query.sql(profile.rows),
  }))
  return evidence
}

async function coldOpenSamples(config, expectedRows, count) {
  const childConfig = { ...config, expectedRows }
  delete childConfig.token
  const samples = []
  for (let index = 0; index < count; index += 1) {
    const startedAt = performance.now()
    const { stdout } = await run(process.execPath, [join(here, "cold-open-child.mjs")], {
      cwd: repoRoot,
      env: {
        ...process.env,
        GITDB_BASELINE_CHILD: JSON.stringify(childConfig),
        ...(config.token === undefined ? {} : { GITDB_GITHUB_TOKEN: config.token }),
      },
      maxBuffer: 64 * 1024 * 1024,
    })
    const parsed = JSON.parse(stdout.trim().split("\n").pop() ?? "{}")
    const processMs = performance.now() - startedAt
    samples.push(parsed.ok ? { ok: true, processMs, ...parsed.sample } : { ...parsed, processMs })
    if (!parsed.ok) break
  }
  return { samples }
}

async function captureWorkload(name, work) {
  const startedAt = performance.now()
  try {
    const result = await work()
    log(`  ${name}: ${Math.round(performance.now() - startedAt)} ms total`)
    return result
  } catch (error) {
    log(`  ${name}: failed: ${errorMessage(error)}`)
    return { error: errorMessage(error) }
  }
}

async function environmentMetadata() {
  const gitHead = (await run("git", ["rev-parse", "HEAD"], { cwd: repoRoot })).stdout.trim()
  const productionDiff = await run(
    "git",
    ["diff", "--quiet", BASELINE_SHA, "--", "src", "pnpm-lock.yaml", "tsconfig.json"],
    { cwd: repoRoot },
  ).then(
    () => false,
    () => true,
  )
  const lock = await readFile(join(repoRoot, "pnpm-lock.yaml"), "utf8")
  const octokit = /@octokit\/rest@([0-9.]+)/.exec(lock)?.[1] ?? null
  return {
    arch: arch(),
    cpu: cpus()[0]?.model ?? "unknown",
    cpuCount: cpus().length,
    git: (await run("git", ["--version"])).stdout.trim(),
    gitHead,
    node: process.version,
    octokitRest: octokit,
    platform: platform(),
    productionCodeMatchesBaseline: !productionDiff,
    release: release(),
    totalMemoryGiB: Math.round(totalmem() / 2 ** 30),
  }
}

function parseArgs(argv) {
  const parsed = {}
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index]
    if (key?.startsWith("--")) {
      parsed[key.slice(2)] = argv[index + 1]
      index += 1
    }
  }
  return parsed
}

function requireEnv(name) {
  const value = process.env[name]
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`${name} is required for --target github`)
  }
  return value
}

function log(message) {
  process.stderr.write(`[baseline] ${message}\n`)
}
