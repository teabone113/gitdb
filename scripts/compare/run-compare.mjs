// Live comparison for issue #7: the unmodified GitHubPlaintextStore (REST) and
// NativeGitPlaintextStore (native Git) on the same private GitHub repository,
// from the same fixture commit, with the same snapshot policy, workloads, write
// statements and sample plan. Samples are paired and interleaved (alternating
// which store goes first) so both see the same network conditions.
//
//   GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
//     node scripts/compare/run-compare.mjs --profiles p1-small
//
// Each profile gets two fresh refs, gitdb-compare/<runId>/<profile>/{rest,native},
// both created at the #3 fixture commit (or a freshly seeded one) after the
// repository identity, private flag and ref absence are verified.
import { execFile } from "node:child_process"
import { mkdir, readdir, readFile, rm } from "node:fs/promises"
import { arch, cpus, platform, release, totalmem } from "node:os"
import { join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { seedFixture } from "../baseline/fixtures.mjs"
import { HttpRecorder } from "../baseline/instrumentation.mjs"
import { MUTATIONS_PER_TRANSACTION, profileById, TABLE_NAME } from "../baseline/profiles.mjs"
import {
  checkRepository,
  publishFixture,
  readRestRef,
  resolveGitHubTarget,
  validateRunId,
} from "../baseline/remote.mjs"
import { assertNoSecrets } from "../baseline/stats.mjs"
import { DEFAULT_PREFIX, makeStoreFactory, resolveGitHubToken } from "../baseline/targets.mjs"
import {
  errorMessage,
  HOT_QUERIES,
  measureHotQueries,
  measureOpen,
  measureWriteSample,
  SNAPSHOT_POLICY,
  verifyCommittedState,
  writeStatements,
} from "../baseline/workloads.mjs"
import { numberEnv, writeJson } from "../benchmark-utils.mjs"
import { auditPublications, pairOrder, publications } from "./compare-stats.mjs"
import { GitSpawnRecorder } from "./git-recorder.mjs"
import { applyNativeGitEnv, httpsRemote } from "./native-env.mjs"

const run = promisify(execFile)
const here = fileURLToPath(new URL(".", import.meta.url))
const repoRoot = resolve(here, "..", "..")
export const INTEGRATED_SHA = "55302734273d3dfdef12c89993adfcad139b36a2"
const IDENTITY = { email: "gitdb-compare@example.invalid", name: "gitdb-compare" }
const SIDES = ["rest", "native"]

const args = parseArgs(process.argv.slice(2))
const profileIds = (args.profiles ?? "p1-small,p2-rows,p3-history").split(",").filter(Boolean)
const outDir = resolve(repoRoot, args.out ?? join("evidence", "compare"))
const fixtureSource = args["fixture-source"] ?? "baseline"
if (fixtureSource !== "baseline" && fixtureSource !== "seed") {
  throw new Error(`unknown --fixture-source ${fixtureSource}; use baseline or seed`)
}
const runId = validateRunId(
  args["run-id"] ??
    new Date()
      .toISOString()
      .replaceAll(/[-:]/g, "")
      .replace(/\.\d+Z$/, "Z"),
)
const profiles = profileIds.map((id) => profileById(id))
const prefix = process.env.GITDB_BASELINE_PREFIX ?? DEFAULT_PREFIX

const samplePlan = {
  advance: numberEnv("GITDB_COMPARE_ADVANCE", 5),
  cold: numberEnv("GITDB_BASELINE_COLD", 7),
  hot: numberEnv("GITDB_BASELINE_HOT", 200),
  hotWarmup: numberEnv("GITDB_BASELINE_HOT_WARMUP", 20),
  paceMs: numberEnv("GITDB_BASELINE_PACE_MS", 5000),
  probeCold: numberEnv("GITDB_COMPARE_PROBE_COLD", 3),
  probeWarm: numberEnv("GITDB_COMPARE_PROBE_WARM", 3),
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

// Native Git uses HTTPS with the same token as REST; see native-env.mjs.
const owner = process.env.GITDB_BASELINE_OWNER?.trim() ?? ""
const repo = process.env.GITDB_BASELINE_REPO?.trim() ?? ""
const github = resolveGitHubTarget({
  ...process.env,
  GITDB_BASELINE_PUSH_URL:
    process.env.GITDB_BASELINE_PUSH_URL ?? (owner && repo ? httpsRemote({ owner, repo }) : ""),
})
const credential = resolveGitHubToken()
process.env.GITDB_GITHUB_TOKEN = credential.token
const gitEnvKeys = applyNativeGitEnv()
await checkRepository({ owner: github.owner, repo: github.repo, token: credential.token })

const httpRecorder = new HttpRecorder({ prefix })
const gitRecorder = await GitSpawnRecorder.create()
const environment = await environmentMetadata()
log(`run ${runId} profiles=${profileIds.join(",")} fixtures=${fixtureSource}`)

for (const profile of profiles) {
  const evidence = await runProfile(profile)
  const file = join(outDir, `${runId}-compare-${profile.id}.json`)
  const serialized = `${JSON.stringify(evidence, null, 2)}\n`
  assertNoSecrets(serialized, [credential.token])
  await writeJson(file, evidence)
  log(`wrote ${file}`)
}

async function runProfile(profile) {
  const scratch = resolve(repoRoot, ".gitdb", "compare", runId, profile.id)
  await rm(scratch, { force: true, recursive: true })
  await mkdir(scratch, { recursive: true })
  log(`${profile.id}: preparing fixture (${fixtureSource})`)
  const fixture = await prepareFixture(profile, scratch)

  const branches = {
    native: `gitdb-compare/${runId}/${profile.id}/native`,
    rest: `gitdb-compare/${runId}/${profile.id}/rest`,
  }
  const remote = {}
  for (const side of SIDES) {
    const published = await publishFixture({
      branch: branches[side],
      directory: fixture.directory,
      sha: fixture.commitSha,
      target: github,
      token: credential.token,
    })
    const { push, ...readBack } = published
    remote[side] = { ...readBack, push }
    log(`${profile.id}: created ${readBack.fullName}@${branches[side]} (${readBack.refSha})`)
  }
  if (remote.rest.refSha !== fixture.commitSha || remote.native.refSha !== fixture.commitSha) {
    throw new Error(`${profile.id}: refs do not start at the fixture commit`)
  }

  const caches = {
    reader: join(scratch, "native-reader.git"),
    writer: join(scratch, "native-writer.git"),
  }
  const factories = {
    native: makeStoreFactory({
      branch: branches.native,
      cacheDir: caches.reader,
      identity: IDENTITY,
      prefix,
      remote: github.pushUrl,
      target: "native",
    }),
    rest: makeStoreFactory({
      branch: branches.rest,
      owner: github.owner,
      prefix,
      repo: github.repo,
      target: "github",
      token: credential.token,
    }),
  }
  const recorders = { native: gitRecorder, rest: httpRecorder }
  const childConfigs = {
    native: {
      branch: branches.native,
      identity: IDENTITY,
      prefix,
      remote: github.pushUrl,
      target: "native",
    },
    rest: {
      branch: branches.rest,
      owner: github.owner,
      prefix,
      repo: github.repo,
      target: "github",
    },
  }

  const evidence = {
    environment,
    equality: {
      fixtureCommit: fixture.commitSha,
      freshness:
        "Every open reads the current remote ref. REST: Contents API reads at the branch on a new store instance. Native: one git fetch of the ref into the bare object cache on a new store instance; the cache keeps Git objects only, never decoded database state.",
      history: { commits: fixture.commitCount, manifestSequence: fixture.manifestSequence },
      pageSizeBytes: "store default (4 MiB) on both",
      prefix,
      refsStartAtFixture: true,
      snapshotPolicy: SNAPSHOT_POLICY,
      writeStatements: "identical UPDATE statements and revisions on both refs, per paired sample",
    },
    fixture: { ...fixture, ...profile, directory: undefined },
    hotQueryDefinitions: HOT_QUERIES.map((query) => ({
      key: query.key,
      sql: query.sql(profile.rows),
    })),
    remote: { branches, owner: github.owner, refs: remote, repo: github.repo },
    run: {
      credentialSource: credential.source,
      fixtureSource,
      gitEnvKeys,
      integratedSha: INTEGRATED_SHA,
      nativeTransport: "https (credential helper scoped to https://github.com)",
      prefix,
      runId,
      samplePlan,
      startedAt: new Date().toISOString(),
    },
    sides: { native: {}, rest: {} },
  }
  const sides = evidence.sides
  httpRecorder.install()
  gitRecorder.install()
  const failed = { native: false, rest: false }
  const expectedRows = profile.rows

  // Cold open: new process per sample; native also starts from an empty cache.
  const cold = profile.probe === true ? samplePlan.probeCold : samplePlan.cold
  for (const side of SIDES) sides[side].coldOpen = { samples: [] }
  await paired(cold, async (side, index) => {
    if (failed[side] || sides[side].coldOpen.samples.some((sample) => !sample.ok)) return
    const cacheDir = side === "native" ? join(scratch, `cold-${index}.git`) : undefined
    const sample = await coldOpenChild(
      { ...childConfigs[side], cacheDir, expectedRows },
      side === "rest",
    )
    if (cacheDir !== undefined) await rm(cacheDir, { force: true, recursive: true })
    sides[side].coldOpen.samples.push(sample)
  })
  for (const side of SIDES) {
    failed[side] = !sides[side].coldOpen.samples.some((sample) => sample.ok)
    if (failed[side]) log(`${profile.id}: ${side} cold open failed; skipping its other workloads`)
  }

  // First in-process open: fills the native reader cache (recorded, not a warm
  // sample) and primes the REST connection pool.
  for (const side of SIDES) {
    if (failed[side]) continue
    sides[side].readerCacheFill = await capture(`${side} first open`, async () => ({
      samples: [
        (await measureOpen({ expectedRows, makeStore: factories[side], recorder: recorders[side] }))
          .sample,
      ],
    }))
  }

  const warm = profile.probe === true ? samplePlan.probeWarm : samplePlan.warm
  for (const side of SIDES) sides[side].warmReopen = { samples: [] }
  await paired(warm, async (side) => {
    if (failed[side]) return
    sides[side].warmReopen.samples.push(await openSample(side, factories[side]))
  })

  // Writer databases: native on its own cache so the reader cache only ever
  // learns about writes through fetch.
  const writers = {}
  for (const side of SIDES) {
    if (failed[side]) continue
    const makeStore =
      side === "native" ? () => factories.native({ cacheDir: caches.writer }) : factories.rest
    const opened = await measureOpen({ expectedRows, makeStore, recorder: recorders[side] })
    writers[side] = opened
    sides[side].writerOpen = { samples: [opened.sample] }
    sides[side].hotQueries = await capture(`${side} hot queries`, async () => ({
      queries: await measureHotQueries({
        db: opened.db,
        recorder: recorders[side],
        rows: profile.rows,
        samples: samplePlan.hot,
        warmup: samplePlan.hotWarmup,
      }),
    }))
  }

  if (profile.probe !== true) {
    await measureMutatingWorkloads()
  }

  httpRecorder.uninstall()
  gitRecorder.uninstall()
  evidence.audit = await auditRemote({ branches, fixture, sides })
  evidence.run.finishedAt = new Date().toISOString()
  evidence.run.lastRateLimit = httpRecorder.lastRateLimit ?? null
  await rm(join(scratch, "fixture-work"), { force: true, recursive: true })
  return evidence

  async function openSample(side, makeStore, options = {}) {
    try {
      return (await measureOpen({ expectedRows, makeStore, recorder: recorders[side], ...options }))
        .sample
    } catch (error) {
      return { error: errorMessage(error), ok: false }
    }
  }

  async function measureMutatingWorkloads() {
    const replayCount = profile.commits >= 1000 ? samplePlan.replayLongHistory : samplePlan.replay
    for (const side of SIDES) sides[side].replayOpen = { samples: [] }
    await paired(replayCount, async (side) => {
      if (failed[side]) return
      sides[side].replayOpen.samples.push(
        await openSample(side, factories[side], { hideVisibleSnapshot: true }),
      )
    })

    const expected = { native: new Map(), rest: new Map() }
    const lastStart = { native: 0, rest: 0 }
    const paced = async (side, work) => {
      const wait = lastStart[side] + samplePlan.paceMs - performance.now()
      if (wait > 0) await sleep(wait)
      lastStart[side] = performance.now()
      return await work()
    }
    const write = async (side, statements, sample) =>
      await paced(side, async () => ({
        ...(await measureWriteSample({
          db: writers[side].db,
          expected: expected[side],
          recorder: recorders[side],
          sample,
          statements,
          storeCalls: writers[side].calls,
        })),
        statements: statements.map(({ id, revision }) => ({ id, revision })),
      }))

    let revision = 1_000_000
    let offset = 0
    let pairIndex = 0
    for (const side of SIDES) sides[side].writes = { samples: [] }
    for (const mutations of MUTATIONS_PER_TRANSACTION) {
      const count = samplePlan.writes[mutations]
      for (let sample = 0; sample < count; sample += 1) {
        const statements = writeStatements({
          mutations,
          offset,
          revision,
          rows: profile.rows,
          sample,
        })
        revision += mutations
        for (const side of pairOrder(pairIndex)) {
          if (failed[side]) continue
          const result = await write(side, statements, sample)
          sides[side].writes.samples.push(result)
          log(
            `  ${side} write ${mutations}x#${sample}: ${Math.round(result.ms)} ms${result.error ? ` ${result.error}` : ""}`,
          )
        }
        pairIndex += 1
      }
      offset += count * mutations
    }

    // Warm reopen after the ref advances: the writer publishes one mutation, then
    // a new reader store (native: the warm reader cache) reopens and must see it.
    for (const side of SIDES) sides[side].advanceReopen = { samples: [] }
    await paired(samplePlan.advance, async (side, index) => {
      if (failed[side]) return
      const statements = writeStatements({
        mutations: 1,
        offset,
        revision: revision + index,
        rows: profile.rows,
        sample: index,
      })
      const advance = await write(side, statements, index)
      const [target] = statements
      let reopen
      let observedRevision = null
      try {
        const opened = await measureOpen({
          expectedRows,
          makeStore: factories[side],
          recorder: recorders[side],
        })
        reopen = opened.sample
        // Freshness check after the timed window: the reopened state must hold
        // the revision the writer just published.
        const rows = await opened.db.query(
          `SELECT revision FROM ${TABLE_NAME} WHERE id = '${target.id}'`,
        )
        observedRevision = rows[0]?.revision ?? null
      } catch (error) {
        reopen = { error: errorMessage(error), ok: false }
      }
      sides[side].advanceReopen.samples.push({
        advance,
        fresh: advance.error === null && observedRevision === target.revision,
        observedRevision,
        reopen,
        target,
      })
      log(
        `  ${side} advance reopen #${index}: ${Math.round(reopen.ms ?? -1)} ms fresh=${observedRevision === target.revision}`,
      )
    })
    revision += samplePlan.advance
    offset += samplePlan.advance

    // Native transfer diagnostics (pack copying on): not performance samples.
    if (!failed.native) {
      sides.native.transferDiagnostics = await capture(
        "native transfer diagnostics",
        async () => await transferDiagnostics({ offset, revision, write }),
      )
      revision += 1
    }

    for (const side of SIDES) {
      if (failed[side]) continue
      sides[side].postWriteReopen = await capture(`${side} post-write reopen`, async () => {
        const reopened = await measureOpen({
          expectedRows,
          makeStore: factories[side],
          recorder: recorders[side],
        })
        const verification = await verifyCommittedState({
          db: reopened.db,
          expected: expected[side],
        })
        return { samples: [reopened.sample], verification }
      })
    }
  }

  async function transferDiagnostics({ revision, offset, write }) {
    const out = {}
    const diagnosticOpen = async (cacheDir) => {
      let store
      const makeStore = () => {
        store = factories.native({ cacheDir, transferDiagnostics: true })
        return store
      }
      const { sample } = await measureOpen({ expectedRows, makeStore, recorder: gitRecorder })
      return { cache: await cacheStats(cacheDir), fetches: store.fetchEvidence(), sample }
    }
    const coldCache = join(scratch, "diag-cold.git")
    out.coldCache = await diagnosticOpen(coldCache)
    await rm(coldCache, { force: true, recursive: true })
    out.warmUnchanged = await diagnosticOpen(caches.reader)
    const statements = writeStatements({
      mutations: 1,
      offset,
      revision,
      rows: profile.rows,
      sample: 0,
    })
    out.advanceWrite = await write("native", statements, 0)
    out.warmAfterAdvance = await diagnosticOpen(caches.reader)
    return out
  }
}

// Runs `count` paired samples, alternating which side goes first.
async function paired(count, work) {
  for (let index = 0; index < count; index += 1) {
    for (const side of pairOrder(index)) await work(side, index)
  }
}

async function coldOpenChild(childConfig, needsToken) {
  const startedAt = performance.now()
  try {
    const { stdout } = await run(
      process.execPath,
      [join(repoRoot, "scripts", "baseline", "cold-open-child.mjs")],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          GITDB_BASELINE_CHILD: JSON.stringify(childConfig),
          ...(needsToken ? { GITDB_GITHUB_TOKEN: credential.token } : {}),
        },
        maxBuffer: 256 * 1024 * 1024,
      },
    )
    const parsed = JSON.parse(stdout.trim().split("\n").pop() ?? "{}")
    const processMs = performance.now() - startedAt
    return parsed.ok ? { ok: true, processMs, ...parsed.sample } : { ...parsed, processMs }
  } catch (error) {
    return { error: errorMessage(error), ok: false, processMs: performance.now() - startedAt }
  }
}

async function prepareFixture(profile, scratch) {
  if (fixtureSource === "seed") {
    const directory = join(scratch, "fixture-work")
    const seeded = await seedFixture({ directory, profile })
    return { ...seeded, directory, source: "seeded" }
  }
  // Reuse the exact fixture commit published by the #3 baseline run.
  const baselineDir = join(repoRoot, "evidence", "baseline")
  const files = (await readdir(baselineDir)).filter((name) =>
    name.endsWith(`-github-${profile.id}.json`),
  )
  if (files.length === 0) throw new Error(`no #3 baseline evidence for ${profile.id}`)
  const baseline = JSON.parse(await readFile(join(baselineDir, files.sort().at(-1)), "utf8"))
  const commitSha = baseline.fixture.commitSha
  const directory = join(scratch, "fixture.git")
  await git(scratch, ["init", "--bare", "--quiet", directory])
  await git(directory, ["fetch", "--quiet", "--no-tags", github.pushUrl, commitSha])
  const commitCount = Number.parseInt(await git(directory, ["rev-list", "--count", commitSha]), 10)
  const manifest = JSON.parse(
    await git(directory, ["show", `${commitSha}:${prefix}/manifest.json`]),
  )
  const authors = await git(directory, ["log", "--format=%an <%ae>", commitSha])
  const syntheticAuthors = [...new Set(authors.split("\n"))]
  if (
    commitCount !== profile.commits ||
    manifest.sequence !== profile.commits ||
    syntheticAuthors.length !== 1 ||
    syntheticAuthors[0] !== "gitdb-baseline <gitdb-baseline@example.invalid>"
  ) {
    throw new Error(`${profile.id}: baseline fixture ${commitSha} does not match the profile`)
  }
  const rowCount = await localRowCount(directory, commitSha, join(scratch, "fixture-work"))
  if (rowCount !== profile.rows) {
    throw new Error(
      `${profile.id}: baseline fixture has ${rowCount} rows, expected ${profile.rows}`,
    )
  }
  return {
    baselineEvidence: `evidence/baseline/${files.sort().at(-1)}`,
    baselineRef: baseline.remote?.branch ?? null,
    commitCount,
    commitSha,
    directory,
    manifestSequence: manifest.sequence,
    rowCount,
    source: "#3 baseline fixture commit",
  }
}

// Opens the fixture commit with the local plaintext store to confirm its rows.
async function localRowCount(gitDir, sha, workDir) {
  await mkdir(workDir, { recursive: true })
  await run("sh", [
    "-c",
    'git --git-dir "$1" archive "$2" gitdb | tar -x -C "$3"',
    "sh",
    gitDir,
    sha,
    workDir,
  ])
  const { GitDb } = await import("../../dist/src/index.js")
  const { LocalPlaintextStore } = await import("../../dist/src/storage/local-plaintext-store.js")
  const db = await GitDb.open({ store: new LocalPlaintextStore({ root: workDir }) })
  const rows = await db.query(`SELECT COUNT(*) AS n FROM ${TABLE_NAME}`)
  return Number(rows[0]?.n ?? 0)
}

// Fetches both refs into the fixture repository (harness Git, not recorded) and
// counts the commits each gained since the fixture commit, against the
// instrumented confirmed publications.
async function auditRemote({ branches, fixture, sides }) {
  const out = {}
  for (const side of SIDES) {
    try {
      const local = `refs/audit/${side}`
      await git(fixture.directory, [
        "fetch",
        "--quiet",
        "--no-tags",
        github.pushUrl,
        `+refs/heads/${branches[side]}:${local}`,
      ])
      const head = await git(fixture.directory, ["rev-parse", local])
      const remoteCommits = Number.parseInt(
        await git(fixture.directory, ["rev-list", "--count", `${fixture.commitSha}..${local}`]),
        10,
      )
      const merges = Number.parseInt(
        await git(fixture.directory, [
          "rev-list",
          "--count",
          "--merges",
          `${fixture.commitSha}..${local}`,
        ]),
        10,
      )
      await git(fixture.directory, ["merge-base", "--is-ancestor", fixture.commitSha, local])
      const rest = await readRestRef({
        branch: branches[side],
        owner: github.owner,
        repo: github.repo,
        token: credential.token,
      })
      const writeSamples = allWriteSamples(sides[side])
      const instrumented = writeSamples.reduce(
        (sum, sample) => sum + (publications(sample).refAdvances ?? 0),
        0,
      )
      out[side] = {
        ...auditPublications({ instrumentedRefAdvances: instrumented, remoteCommits }),
        descendsFromFixture: true,
        head,
        merges,
        restViewMatches: rest.sha === head,
        writeTransactions: writeSamples.length,
        writeTransactionsFailed: writeSamples.filter((sample) => sample.error !== null).length,
      }
    } catch (error) {
      out[side] = { error: errorMessage(error) }
    }
  }
  return out
}

function allWriteSamples(side) {
  return [
    ...(side.writes?.samples ?? []),
    ...(side.advanceReopen?.samples ?? []).map((sample) => sample.advance),
    ...(side.transferDiagnostics?.advanceWrite ? [side.transferDiagnostics.advanceWrite] : []),
  ]
}

async function cacheStats(cacheDir) {
  const out = await git(repoRoot, ["--git-dir", cacheDir, "count-objects", "-v"])
  const stats = {}
  for (const line of out.split("\n")) {
    const [key, value] = line.split(": ")
    if (key !== undefined && value !== undefined) stats[key] = Number.parseInt(value, 10)
  }
  return stats
}

async function capture(name, work) {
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

async function git(cwd, gitArgs) {
  const { stdout } = await run("git", gitArgs, { cwd, maxBuffer: 256 * 1024 * 1024 })
  return stdout.trim()
}

async function environmentMetadata() {
  const gitHead = (await run("git", ["rev-parse", "HEAD"], { cwd: repoRoot })).stdout.trim()
  const productionDiff = await run(
    "git",
    ["diff", "--quiet", INTEGRATED_SHA, "--", "src", "pnpm-lock.yaml", "tsconfig.json"],
    { cwd: repoRoot },
  ).then(
    () => false,
    () => true,
  )
  const lock = await readFile(join(repoRoot, "pnpm-lock.yaml"), "utf8")
  return {
    arch: arch(),
    cpu: cpus()[0]?.model ?? "unknown",
    cpuCount: cpus().length,
    git: (await run("git", ["--version"])).stdout.trim(),
    gitHead,
    node: process.version,
    octokitRest: /@octokit\/rest@([0-9.]+)/.exec(lock)?.[1] ?? null,
    platform: platform(),
    productionCodeMatchesIntegrated: !productionDiff,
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

function sleep(ms) {
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, ms)
  })
}

function log(message) {
  process.stderr.write(`[compare] ${message}\n`)
}
