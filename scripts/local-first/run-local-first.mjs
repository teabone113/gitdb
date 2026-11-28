// Local-first publication benchmark (#20).
//
// Compares, on the same fixture commit, history, snapshot policy and durability
// settings, the Phase 1 synchronous native Git store (`sync`) with the Phase 2
// local-first store published manually (`manual`, explicit flush) and in the
// background (`automatic`). Local acknowledgement, flush, time to remote
// confirmation, confirmed throughput, network operations and pending or
// conflicted outcomes are recorded separately. A synthetic single-owner
// software-factory workload compares publication per transition with batching
// and a flush at ownership handover.
//
//   node scripts/local-first/run-local-first.mjs --target local [--profiles p1-small,p2-rows,p3-history]
//   GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
//     node scripts/local-first/run-local-first.mjs --target github --profiles p1-small
//
// `local` uses a temporary bare remote over file:// with a freshly seeded #3
// fixture (same commit plan). `github` reuses the #3 fixture commit in the
// private repository and creates fresh refs
// gitdb-local-first/<runId>/<profile>/<mode|factory-variant> with the #3 guards
// (exact repository, private, ref absent, lease-protected create, read-back).
// No ref is ever deleted.
import { execFile } from "node:child_process"
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { arch, cpus, platform, release, totalmem } from "node:os"
import { join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { seedFixture } from "../baseline/fixtures.mjs"
import { MUTATIONS_PER_TRANSACTION, profileById } from "../baseline/profiles.mjs"
import {
  checkRepository,
  lsRemoteRef,
  publishFixture,
  readRestRef,
  resolveGitHubTarget,
  validateRunId,
} from "../baseline/remote.mjs"
import { assertNoSecrets } from "../baseline/stats.mjs"
import { DEFAULT_PREFIX, resolveGitHubToken } from "../baseline/targets.mjs"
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
import { GitSpawnRecorder } from "../compare/git-recorder.mjs"
import { applyNativeGitEnv, httpsRemote } from "../compare/native-env.mjs"
import {
  captureOrigin,
  confirmationTimes,
  evaluateTargets,
  FACTORY_SCHEMA,
  FACTORY_STATES,
  MODES,
  networkSplit,
  PHASE1_REFERENCE,
  PHASE2_TARGETS,
  redactPaths,
  stats,
  throughput,
  transitionPlan,
  transitionStatements,
  verifyFactoryState,
  workflowId,
} from "./lf-stats.mjs"

const run = promisify(execFile)
const here = fileURLToPath(new URL(".", import.meta.url))
const repoRoot = resolve(here, "..", "..")
const IDENTITY = { email: "gitdb-local-first@example.invalid", name: "gitdb-local-first" }
const FACTORY_VARIANTS = [
  "syncPerTransition",
  "flushPerTransition",
  "automaticBatched",
  "manualHandover",
]

const args = parseArgs(process.argv.slice(2))
const target = args.target ?? "local"
if (target !== "local" && target !== "github") throw new Error("--target must be local or github")
const live = target === "github"
const profileIds = (args.profiles ?? (live ? "p1-small" : "p1-small,p2-rows,p3-history"))
  .split(",")
  .filter(Boolean)
const factoryProfile = args["factory-profile"] ?? "p1-small"
const sections = new Set((args.sections ?? "modes,factory").split(","))
const runId = validateRunId(
  args["run-id"] ??
    new Date()
      .toISOString()
      .replaceAll(/[-:]/g, "")
      .replace(/\.\d+Z$/, "Z"),
)
const outDir = resolve(repoRoot, args.out ?? join("evidence", "local-first"))
const prefix = process.env.GITDB_BASELINE_PREFIX ?? DEFAULT_PREFIX
// `default`: stores run `git` from PATH (the store default). `exec-path`: every
// store, in every mode, gets the binary in `git --exec-path` through the
// supported `gitBinary` option. On macOS, PATH `git` is the /usr/bin/git xcrun
// shim, which adds a fixed cost to every Git process.
const gitBinaryChoice = args["git-binary"] ?? "default"
if (gitBinaryChoice !== "default" && gitBinaryChoice !== "exec-path") {
  throw new Error("--git-binary must be default or exec-path")
}
const configuredGitBinary =
  gitBinaryChoice === "exec-path"
    ? `${(await promisify(execFile)("git", ["--exec-path"])).stdout.trim()}/git`
    : undefined

const samplePlan = {
  automaticDelayMs: numberEnv("GITDB_LF_AUTOMATIC_DELAY_MS", 100),
  burst: numberEnv("GITDB_LF_BURST", live ? 10 : 20),
  confirmTimeoutMs: numberEnv("GITDB_LF_CONFIRM_TIMEOUT_MS", 180_000),
  factoryTransitions: numberEnv("GITDB_LF_FACTORY_TRANSITIONS", FACTORY_STATES.length - 1),
  factoryWorkflows: numberEnv("GITDB_LF_FACTORY_WORKFLOWS", live ? 3 : 4),
  hot: numberEnv("GITDB_LF_HOT", 200),
  hotWarmup: numberEnv("GITDB_LF_HOT_WARMUP", 20),
  offlineWrites: numberEnv("GITDB_LF_OFFLINE_WRITES", live ? 5 : 10),
  paceMs: numberEnv("GITDB_LF_PACE_MS", live ? 5000 : 0),
  restart: numberEnv("GITDB_LF_RESTART", live ? 3 : 5),
  warm: numberEnv("GITDB_LF_WARM", live ? 10 : 20),
  writes: Object.fromEntries(
    MUTATIONS_PER_TRANSACTION.map((k) => [
      k,
      numberEnv(`GITDB_LF_WRITES_${k}`, live ? (k === 1 ? 7 : k === 10 ? 5 : 3) : k === 1 ? 15 : 7),
    ]),
  ),
}

const gitEnvKeys = applyNativeGitEnv()
let credential = null
let github = null
if (live) {
  const owner = process.env.GITDB_BASELINE_OWNER?.trim() ?? ""
  const repo = process.env.GITDB_BASELINE_REPO?.trim() ?? ""
  github = resolveGitHubTarget({
    ...process.env,
    GITDB_BASELINE_PUSH_URL:
      process.env.GITDB_BASELINE_PUSH_URL ?? (owner && repo ? httpsRemote({ owner, repo }) : ""),
  })
  credential = resolveGitHubToken()
  process.env.GITDB_GITHUB_TOKEN = credential.token
  await checkRepository({ owner: github.owner, repo: github.repo, token: credential.token })
}

const recorder = await GitSpawnRecorder.create({ origin: captureOrigin })
const environment = await environmentMetadata()
const { GitDb } = await import("../../dist/src/index.js")
const { NativeGitPlaintextStore } = await import(
  "../../dist/src/native-git/native-git-plaintext-store.js"
)
log(`run ${runId} target=${target} profiles=${profileIds.join(",")} sections=${[...sections]}`)

for (const profileId of profileIds) {
  const profile = profileById(profileId)
  const scratch = resolve(repoRoot, ".gitdb", "local-first", runId, profile.id)
  await rm(scratch, { force: true, recursive: true })
  await mkdir(scratch, { recursive: true })
  const ctx = await prepareProfile(profile, scratch)
  const evidence = {
    environment,
    equality: {
      durability:
        "Local-first commits use the store's fixed core.fsync=committed/core.fsyncMethod=fsync for local objects and refs; sync mode is acknowledged after both pushes (data, then visible snapshot). Unchanged store defaults on every side.",
      fixture: ctx.fixture.source,
      fixtureCommit: ctx.fixture.commitSha,
      history: { commits: ctx.fixture.commitCount, manifestSequence: ctx.fixture.manifestSequence },
      pageSizeBytes: "store default (4 MiB) on every side",
      prefix,
      snapshotPolicy: SNAPSHOT_POLICY,
      writeStatements: "identical UPDATE statements and revisions in every mode, per sample index",
    },
    fixture: { ...ctx.fixture, directory: undefined, ...profile },
    hotQueryDefinitions: HOT_QUERIES.map((query) => ({
      key: query.key,
      sql: query.sql(profile.rows),
    })),
    phase1Reference: PHASE1_REFERENCE,
    remote: ctx.remoteEvidence,
    run: {
      command: commandLine(),
      credentialSource: credential?.source ?? null,
      gitBinary: gitBinaryChoice === "default" ? "git (PATH)" : "git --exec-path binary",
      gitEnvKeys,
      offlineControl: live
        ? "gitBinary wrapper adding -c http.proxy=http://127.0.0.1:9 (connection refused) for the offline phase"
        : "bare remote directory renamed away for the offline phase",
      runId,
      samplePlan,
      sections: [...sections],
      startedAt: new Date().toISOString(),
      target,
      transport: live
        ? "https (credential helper scoped to https://github.com)"
        : "file:// bare remote",
    },
    targets: PHASE2_TARGETS,
  }
  if (sections.has("modes")) evidence.modes = await runModes(profile, ctx)
  if (sections.has("factory") && profile.id === factoryProfile) {
    evidence.factory = await runFactory(ctx)
  }
  evidence.targetEvaluation = targetEvaluation(evidence.modes)
  evidence.run.finishedAt = new Date().toISOString()
  const file = join(
    outDir,
    `${runId}-${target}${gitBinaryChoice === "default" ? "" : "-execpath"}-${profile.id}.json`,
  )
  const redacted = redactPaths(evidence, [
    [scratch, "<scratch>"],
    [repoRoot, "<repo>"],
  ])
  assertNoSecrets(JSON.stringify(redacted), credential === null ? [] : [credential.token])
  await writeJson(file, redacted)
  log(`wrote ${file}`)
}

// ---------------------------------------------------------------------------
// Fixture and remote

async function prepareProfile(profile, scratch) {
  const branch = (name) =>
    live ? `gitdb-local-first/${runId}/${profile.id}/${name}` : `lf/${profile.id}/${name}`
  const names = [...MODES, ...FACTORY_VARIANTS.map((variant) => `factory-${variant}`)]
  const branches = Object.fromEntries(names.map((name) => [name, branch(name)]))
  if (!live) {
    const fixtureDir = join(scratch, "fixture-work")
    const seeded = await seedFixture({ directory: fixtureDir, profile })
    const remoteDir = join(scratch, "remote.git")
    await git(scratch, ["init", "--bare", "--quiet", remoteDir])
    await git(remoteDir, ["config", "receive.autogc", "false"])
    for (const name of names) {
      await git(fixtureDir, [
        "push",
        "--quiet",
        remoteDir,
        `${seeded.commitSha}:refs/heads/${branches[name]}`,
      ])
    }
    return {
      branches,
      fixture: {
        ...seeded,
        directory: fixtureDir,
        source: "seeded locally with the #3 commit plan",
      },
      fixtureDir,
      remoteDir,
      remoteEvidence: { branches, transport: "file://<scratch>/remote.git" },
      remoteUrl: `file://${remoteDir}`,
      scratch,
    }
  }
  const fixture = await reuseBaselineFixture(profile, scratch)
  const refs = {}
  for (const name of names) {
    const published = await publishFixture({
      branch: branches[name],
      directory: fixture.directory,
      sha: fixture.commitSha,
      target: github,
      token: credential.token,
    })
    if (published.refSha !== fixture.commitSha)
      throw new Error(`${name} does not start at the fixture`)
    refs[name] = published
    log(`${profile.id}: created ${published.fullName}@${branches[name]}`)
  }
  return {
    branches,
    fixture,
    fixtureDir: fixture.directory,
    remoteDir: null,
    remoteEvidence: { branches, owner: github.owner, refs, repo: github.repo },
    remoteUrl: github.pushUrl,
    scratch,
  }
}

// The exact #3 fixture commit (as #7 reused it), verified before use.
async function reuseBaselineFixture(profile, scratch) {
  const baselineDir = join(repoRoot, "evidence", "baseline")
  const files = (await readdir(baselineDir)).filter((name) =>
    name.endsWith(`-github-${profile.id}.json`),
  )
  if (files.length === 0) throw new Error(`no #3 baseline evidence for ${profile.id}`)
  const evidenceFile = files.sort().at(-1)
  const baseline = JSON.parse(await readFile(join(baselineDir, evidenceFile), "utf8"))
  const commitSha = baseline.fixture.commitSha
  const directory = join(scratch, "fixture.git")
  await git(scratch, ["init", "--bare", "--quiet", directory])
  await git(directory, ["fetch", "--quiet", "--no-tags", github.pushUrl, commitSha])
  const commitCount = Number.parseInt(await git(directory, ["rev-list", "--count", commitSha]), 10)
  const manifest = JSON.parse(
    await git(directory, ["show", `${commitSha}:${prefix}/manifest.json`]),
  )
  const authors = [
    ...new Set((await git(directory, ["log", "--format=%an <%ae>", commitSha])).split("\n")),
  ]
  if (
    commitCount !== profile.commits ||
    manifest.sequence !== profile.commits ||
    authors.length !== 1 ||
    authors[0] !== "gitdb-baseline <gitdb-baseline@example.invalid>"
  ) {
    throw new Error(`${profile.id}: baseline fixture ${commitSha} does not match the profile`)
  }
  return {
    baselineEvidence: `evidence/baseline/${evidenceFile}`,
    commitCount,
    commitSha,
    directory,
    manifestSequence: manifest.sequence,
    source: "#3 baseline fixture commit (as reused by #7)",
  }
}

// The branch tip as the remote reports it, read independently of any store
// cache (bare repository for local; `git ls-remote` and the REST ref for live).
async function remoteTip(ctx, branch) {
  return await recorder.paused(async () => {
    const startedAt = performance.now()
    if (!live) {
      const sha = await git(ctx.remoteDir, ["rev-parse", `refs/heads/${branch}`]).catch(() => null)
      return { ms: performance.now() - startedAt, rest: null, sha }
    }
    const sha = await lsRemoteRef({ branch, directory: ctx.fixtureDir, pushUrl: ctx.remoteUrl })
    const rest = await readRestRef({
      branch,
      owner: github.owner,
      repo: github.repo,
      token: credential.token,
    })
    return { ms: performance.now() - startedAt, rest: rest.sha, sha }
  })
}

// Commits the branch gained since `from`, counted on a fetched copy (harness Git, not recorded).
async function remoteAudit(ctx, branch, from) {
  return await recorder.paused(async () => {
    const local = `refs/audit/${branch}`
    const directory = ctx.remoteDir ?? ctx.fixtureDir
    if (ctx.remoteDir === null) {
      await git(directory, [
        "fetch",
        "--quiet",
        "--no-tags",
        ctx.remoteUrl,
        `+refs/heads/${branch}:${local}`,
      ])
    }
    const ref = ctx.remoteDir === null ? local : `refs/heads/${branch}`
    const head = await git(directory, ["rev-parse", ref])
    const commits = Number.parseInt(
      await git(directory, ["rev-list", "--count", `${from}..${ref}`]),
      10,
    )
    const merges = Number.parseInt(
      await git(directory, ["rev-list", "--count", "--merges", `${from}..${ref}`]),
      10,
    )
    await git(directory, ["merge-base", "--is-ancestor", from, ref])
    return { commits, descendsFrom: true, head, merges }
  })
}

// Size of one pack holding everything `to` adds over `from` in `cacheDir`:
// an estimate of the bytes a publication of that range uploads.
async function packEstimate(cacheDir, from, to) {
  return await recorder.paused(async () => {
    const { stdout } = await run(
      "sh",
      [
        "-c",
        'printf "%s\\n^%s\\n" "$2" "$3" | git --git-dir "$1" pack-objects --stdout --revs --quiet | wc -c',
        "sh",
        cacheDir,
        to,
        from,
      ],
      { maxBuffer: 16 * 1024 * 1024 },
    )
    const objects = await git(repoRoot, [
      "--git-dir",
      cacheDir,
      "rev-list",
      "--objects",
      "--count",
      to,
      `^${from}`,
    ])
    return { objects: Number.parseInt(objects, 10), packBytes: Number.parseInt(stdout.trim(), 10) }
  })
}

// Network control for offline phases. Local: the bare remote directory is
// renamed away. Live: stores use a git wrapper that routes HTTPS through a
// closed local port, so every fetch or push really fails to connect.
async function offlineControl(ctx) {
  if (!live) {
    const parked = `${ctx.remoteDir}.offline`
    return {
      gitBinary: undefined,
      goOffline: async () => await rename(ctx.remoteDir, parked),
      goOnline: async () => await rename(parked, ctx.remoteDir),
    }
  }
  const dir = join(ctx.scratch, "offline-git")
  await mkdir(dir, { recursive: true })
  const realGit = configuredGitBinary ?? "git"
  const mark = join(dir, "offline")
  const binary = join(dir, "git")
  await writeFile(
    binary,
    [
      "#!/bin/sh",
      `if [ -e '${mark}' ]; then exec '${realGit}' -c http.proxy=http://127.0.0.1:9 "$@"; fi`,
      `exec '${realGit}' "$@"`,
      "",
    ].join("\n"),
  )
  await chmod(binary, 0o755)
  return {
    gitBinary: binary,
    goOffline: async () => await writeFile(mark, ""),
    goOnline: async () => await rm(mark, { force: true }),
  }
}

// ---------------------------------------------------------------------------
// Stores

function storeFor(ctx, mode, options = {}) {
  const branch = options.branch ?? ctx.branches[mode]
  const base = {
    branch,
    cacheDir: options.cacheDir,
    identity: IDENTITY,
    prefix,
    remote: ctx.remoteUrl,
    ...((options.gitBinary ?? configuredGitBinary) === undefined
      ? {}
      : { gitBinary: options.gitBinary ?? configuredGitBinary }),
  }
  if (mode === "sync" || options.publication === "sync") return new NativeGitPlaintextStore(base)
  const policy = options.policy ?? mode
  return new NativeGitPlaintextStore({
    ...base,
    bootstrap: "remote",
    publication: "localFirst",
    synchronization:
      policy === "automatic"
        ? {
            delayMs: samplePlan.automaticDelayMs,
            mode: "automatic",
            onCycle: (event) => options.cycles?.push(cycleRecord(event)),
          }
        : { mode: "manual" },
  })
}

function cycleRecord(event) {
  const publication = event.publication
  return {
    at: performance.now(),
    blocked: event.blocked,
    candidate: publication.attempt?.candidate ?? publication.settled?.candidate ?? null,
    confirmedBy: publication.confirmedBy ?? null,
    consecutiveFailures: event.consecutiveFailures,
    error: publication.error === undefined ? null : errorMessage(publication.error),
    nextDelayMs: event.nextDelayMs,
    status: publication.status,
  }
}

async function waitForConfirmation(cycles, tip, sinceIndex = 0) {
  const deadline = performance.now() + samplePlan.confirmTimeoutMs
  for (;;) {
    const hit = cycles
      .slice(sinceIndex)
      .find((cycle) => cycle.status === "confirmed" && cycle.candidate === tip)
    if (hit !== undefined) return { at: hit.at, timedOut: false }
    if (
      cycles
        .slice(sinceIndex)
        .some((cycle) => cycle.status === "rejected" || cycle.status === "diverged")
    ) {
      return { at: null, rejected: true, timedOut: false }
    }
    if (performance.now() > deadline) return { at: null, timedOut: true }
    await sleep(2)
  }
}

async function localTip(store) {
  return await recorder.paused(async () => (await store.readRevisions()).local)
}

async function upstreamOf(store) {
  return await recorder.paused(async () => (await store.readRevisions()).upstream)
}

// ---------------------------------------------------------------------------
// Matched publication modes

async function runModes(profile, ctx) {
  const expectedRows = profile.rows
  const out = {}
  const writers = {}
  const opened = []
  const cycles = { automatic: [] }
  const caches = {
    automatic: join(ctx.scratch, "automatic.git"),
    manual: join(ctx.scratch, "manual.git"),
    syncReader: join(ctx.scratch, "sync-reader.git"),
    syncWriter: join(ctx.scratch, "sync-writer.git"),
  }
  const readerCache = (mode) => (mode === "sync" ? caches.syncReader : caches[mode])
  const writerCache = (mode) => (mode === "sync" ? caches.syncWriter : caches[mode])
  const track = (store) => {
    opened.push(store)
    return store
  }
  recorder.install()
  try {
    // Priming: sync fills its reader cache with one open; local-first
    // bootstraps its persistent local store from the remote once.
    for (const mode of MODES) {
      out[mode] = { mode }
      const primed = await measureOpen({
        expectedRows,
        makeStore: () =>
          track(storeFor(ctx, mode, { cacheDir: readerCache(mode), cycles: cycles[mode] })),
        recorder,
      })
      out[mode].prime = {
        kind: mode === "sync" ? "reader cache fill" : "local bootstrap",
        sample: primed.sample,
      }
      log(`${profile.id} ${mode}: primed in ${Math.round(primed.sample.ms)} ms`)
    }

    // Warm reopen: a new store instance on the primed cache, interleaved across modes.
    for (const mode of MODES) out[mode].warmReopen = { samples: [] }
    for (let index = 0; index < samplePlan.warm; index += 1) {
      for (const mode of rotate(MODES, index)) {
        const { sample } = await measureOpen({
          expectedRows,
          makeStore: () =>
            track(storeFor(ctx, mode, { cacheDir: readerCache(mode), cycles: cycles[mode] })),
          recorder,
        })
        out[mode].warmReopen.samples.push({ ...sample, network: networkSplit(sample.gitCommands) })
      }
    }

    // Writer databases (sync on its own writer cache, as in #7) and hot queries.
    for (const mode of MODES) {
      const writer = await measureOpen({
        expectedRows,
        makeStore: () =>
          track(storeFor(ctx, mode, { cacheDir: writerCache(mode), cycles: cycles[mode] })),
        recorder,
      })
      writers[mode] = { ...writer, expected: new Map(), store: opened.at(-1) }
      out[mode].writerOpen = { sample: writer.sample }
      out[mode].hotQueries = {
        queries: await measureHotQueries({
          db: writer.db,
          recorder,
          rows: profile.rows,
          samples: samplePlan.hot,
          warmup: samplePlan.hotWarmup,
        }),
      }
    }

    // Writes 1/10/100: local acknowledgement, then publication confirmation.
    const pace = pacer()
    let revision = 2_000_000
    let offset = 0
    for (const mode of MODES) out[mode].writes = { samples: [] }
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
        for (const mode of rotate(MODES, sample)) {
          await pace(mode)
          const result = await writeAndConfirm(
            ctx,
            mode,
            writers[mode],
            statements,
            sample,
            cycles[mode],
          )
          out[mode].writes.samples.push(result)
          log(
            `  ${profile.id} ${mode} write ${mutations}x#${sample}: ack ${fmt(result.ms)} ms, confirmed ${fmt(result.confirmation.timeToConfirmMs)} ms${result.error ? ` ${result.error}` : ""}`,
          )
        }
      }
      offset += count * mutations
    }

    // Burst: back-to-back single-row transactions, then confirmation.
    for (const mode of rotate(MODES, 0)) {
      await pace(mode)
      out[mode].burst = await burst(
        ctx,
        profile,
        mode,
        writers[mode],
        { offset, revision },
        cycles[mode],
      )
      log(
        `  ${profile.id} ${mode} burst x${samplePlan.burst}: ${fmt(out[mode].burst.elapsedMs)} ms to confirmation, ${out[mode].burst.network.pushes} pushes`,
      )
    }
    revision += samplePlan.burst
    offset += samplePlan.burst

    // Process restart: a new Node process reopens the primed store. Local-first
    // reopens with one pending, unpublished commit made just before.
    for (const mode of MODES) {
      out[mode].restart = await restart(
        ctx,
        profile,
        mode,
        writerCache(mode),
        { offset, revision },
        writers[mode],
      )
      log(
        `  ${profile.id} ${mode} restart: median ${fmt(stats(out[mode].restart.samples.map((s) => s.ms)).median)} ms`,
      )
    }
    revision += samplePlan.restart
    offset += samplePlan.restart

    // Offline: reopen and write with the remote unreachable, then reconnect.
    for (const mode of MODES) {
      out[mode].offline = await offlinePhase(
        ctx,
        profile,
        mode,
        writerCache(mode),
        { offset, revision },
        writers[mode],
      )
      log(`  ${profile.id} ${mode} offline: ${out[mode].offline.summary}`)
    }
  } finally {
    await Promise.all(
      opened.map(async (store) =>
        store.publication === "localFirst" ? await store.stopSynchronization() : undefined,
      ),
    )
    recorder.uninstall()
  }

  // Post-run: a fresh Phase 1 reader verifies every acknowledged revision, and
  // the remote gained exactly the commits each mode confirmed.
  for (const mode of MODES) {
    out[mode].postRun = await capture(`${mode} post-run verification`, async () => {
      const reader = await measureOpen({
        expectedRows,
        makeStore: () =>
          storeFor(ctx, "sync", {
            branch: ctx.branches[mode],
            cacheDir: join(ctx.scratch, `verify-${mode}.git`),
          }),
      })
      const verification = await verifyCommittedState({
        db: reader.db,
        expected: writers[mode].expected,
      })
      const audit = await remoteAudit(ctx, ctx.branches[mode], ctx.fixture.commitSha)
      const tip = await remoteTip(ctx, ctx.branches[mode])
      return { audit, remoteTip: tip, verification }
    })
  }
  return out
}

async function writeAndConfirm(ctx, mode, writer, statements, sample, cycles) {
  const cycleMark = cycles?.length ?? 0
  const startedAt = performance.now()
  const result = await measureWriteSample({
    db: writer.db,
    expected: writer.expected,
    recorder,
    sample,
    statements,
    storeCalls: writer.calls,
  })
  const ackAt = performance.now()
  const network = networkSplit(result.gitCommands)
  const confirmation = { flush: null, timeToConfirmMs: null, verify: null }
  if (result.error === null) {
    if (mode === "sync") {
      confirmation.timeToConfirmMs = result.ms
      confirmation.tip = await upstreamOf(writer.store)
    } else {
      const tip = await localTip(writer.store)
      confirmation.tip = tip
      if (mode === "manual") {
        const mark = recorder.mark()
        const flushStart = performance.now()
        const flushed = await writer.store.flush()
        const flushMs = performance.now() - flushStart
        const events = recorder.since(mark)
        confirmation.flush = {
          events: events.map((event) => ({ ...event })),
          git: recorder.aggregate(events),
          ms: flushMs,
          status: flushed.status,
        }
        confirmation.timeToConfirmMs =
          flushed.status === "confirmed" ? ackAt - startedAt + (flushStart - ackAt) + flushMs : null
      } else {
        const confirmed = await waitForConfirmation(cycles, tip, cycleMark)
        confirmation.timeToConfirmMs = confirmed.at === null ? null : confirmed.at - startedAt
        confirmation.background = {
          cycles: cycles.slice(cycleMark),
          network: networkSplit(recorder.since(0).filter((event) => event.startedAt >= startedAt)),
          timedOut: confirmed.timedOut,
        }
      }
    }
    const verify = await remoteTip(ctx, ctx.branches[mode])
    confirmation.verify = { ...verify, matches: verify.sha === confirmation.tip }
  }
  return { ...result, confirmation, network }
}

async function burst(ctx, profile, mode, writer, { offset, revision }, cycles) {
  const before = mode === "sync" ? await upstreamOf(writer.store) : await localTip(writer.store)
  const cycleMark = cycles?.length ?? 0
  const mark = recorder.mark()
  const acks = []
  const startedAt = performance.now()
  let error = null
  for (let index = 0; index < samplePlan.burst; index += 1) {
    const [statement] = writeStatements({
      mutations: 1,
      offset: offset + index,
      revision: revision + index,
      rows: profile.rows,
      sample: 0,
    })
    const writeStart = performance.now()
    try {
      await writer.db.execute(statement.sql)
      writer.expected.set(statement.id, statement.revision)
    } catch (caught) {
      error = errorMessage(caught)
      break
    }
    acks.push(performance.now() - writeStart)
  }
  const acknowledgedMs = performance.now() - startedAt
  let elapsedMs = acknowledgedMs
  let flush = null
  let tip = null
  if (error === null && mode === "manual") {
    tip = await localTip(writer.store)
    const flushStart = performance.now()
    const flushed = await writer.store.flush()
    flush = { ms: performance.now() - flushStart, status: flushed.status }
    elapsedMs = performance.now() - startedAt
  } else if (error === null && mode === "automatic") {
    tip = await localTip(writer.store)
    const confirmed = await waitForConfirmation(cycles, tip, cycleMark)
    elapsedMs = confirmed.at === null ? null : confirmed.at - startedAt
  } else if (error === null) {
    tip = await upstreamOf(writer.store)
  }
  const events = recorder.since(mark)
  const git = recorder.aggregate(events)
  const audit =
    before === null || tip === null ? null : await remoteAudit(ctx, ctx.branches[mode], before)
  const pack =
    before === null || tip === null ? null : await packEstimate(cacheOf(ctx, mode), before, tip)
  const verify = await remoteTip(ctx, ctx.branches[mode])
  return {
    acks: stats(acks),
    acksMs: acks,
    acknowledgedMs,
    audit,
    cycles: cycles === undefined ? null : cycles.slice(cycleMark),
    elapsedMs,
    error,
    flush,
    gitCommands: events.map((event) => ({ ...event })),
    network: {
      ...networkSplit(events),
      fetches: git.fetches,
      networkMs: git.networkMs,
      pushes: git.publicationCalls,
    },
    pack,
    throughput: {
      commitsPerSecond: audit === null ? null : throughput(audit.commits, elapsedMs),
      transactionsPerSecond: throughput(acks.length, elapsedMs),
    },
    transactions: acks.length,
    verify: { ...verify, matches: verify.sha === tip },
  }
}

function cacheOf(ctx, mode) {
  return mode === "sync" ? join(ctx.scratch, "sync-writer.git") : join(ctx.scratch, `${mode}.git`)
}

async function restart(ctx, profile, mode, cacheDir, { offset, revision }, writer) {
  const samples = []
  const pending = []
  for (let index = 0; index < samplePlan.restart; index += 1) {
    if (mode !== "sync") {
      // One unpublished local commit, made by a manual handle on the same cache.
      const statements = writeStatements({
        mutations: 1,
        offset: offset + index,
        revision: revision + index,
        rows: profile.rows,
        sample: 0,
      })
      const handle = storeFor(ctx, mode, { cacheDir, policy: "manual" })
      const db = await GitDb.open({ snapshotPolicy: SNAPSHOT_POLICY, store: handle })
      await db.execute(statements[0].sql)
      writer.expected.set(statements[0].id, statements[0].revision)
      pending.push(
        (await recorder.paused(async () => await handle.readSyncStatus())).pendingCommits,
      )
    }
    samples.push(
      await child({
        branch: ctx.branches[mode],
        cacheDir: mode === "sync" ? join(ctx.scratch, "sync-reader.git") : cacheDir,
        expectedRows: profile.rows,
        gitBinary: configuredGitBinary,
        identity: IDENTITY,
        mode,
        prefix,
        remote: ctx.remoteUrl,
        timeoutMs: samplePlan.confirmTimeoutMs,
      }),
    )
  }
  let flush = null
  if (mode === "manual") {
    const store = storeFor(ctx, mode, { cacheDir, policy: "manual" })
    const startedAt = performance.now()
    const flushed = await recorder.paused(async () => await store.flush())
    flush = { ms: performance.now() - startedAt, status: flushed.status }
  }
  return { flushAfter: flush, pendingBeforeRestart: pending, samples }
}

async function child(config) {
  const startedAt = performance.now()
  try {
    const { stdout } = await run(process.execPath, [join(here, "reopen-child.mjs")], {
      cwd: repoRoot,
      env: { ...process.env, GITDB_LF_CHILD: JSON.stringify(config) },
      maxBuffer: 256 * 1024 * 1024,
    })
    const parsed = JSON.parse(stdout.trim().split("\n").pop() ?? "{}")
    const processMs = performance.now() - startedAt
    return parsed.ok ? { ok: true, processMs, ...parsed.sample } : { ...parsed, processMs }
  } catch (error) {
    return { error: errorMessage(error), ok: false, processMs: performance.now() - startedAt }
  }
}

async function offlinePhase(ctx, profile, mode, cacheDir, { offset, revision }, writer) {
  const control = await offlineControl(ctx)
  const cycles = []
  const store = storeFor(ctx, mode, {
    cacheDir: mode === "sync" ? join(ctx.scratch, "sync-reader.git") : cacheDir,
    cycles,
    gitBinary: control.gitBinary,
  })
  const result = { reopen: null, writes: [] }
  await control.goOffline()
  let online = false
  try {
    let db = null
    try {
      const opened = await measureOpen({
        expectedRows: profile.rows,
        makeStore: () => store,
        recorder,
      })
      db = opened.db
      result.reopen = {
        ...opened.sample,
        network: networkSplit(opened.sample.gitCommands),
        ok: true,
      }
    } catch (error) {
      result.reopen = { error: errorMessage(error), ok: false }
    }
    if (db !== null) {
      for (let index = 0; index < samplePlan.offlineWrites; index += 1) {
        const statements = writeStatements({
          mutations: 1,
          offset: offset + index,
          revision: revision + index,
          rows: profile.rows,
          sample: 0,
        })
        const sample = await measureWriteSample({
          db,
          expected: writer.expected,
          recorder,
          sample: index,
          statements,
          storeCalls: [],
        })
        result.writes.push({ ...sample, network: networkSplit(sample.gitCommands) })
        if (mode === "sync") break
      }
    }
    if (mode === "manual" && db !== null) {
      const flushed = await store.flush()
      result.offlineFlush = { status: flushed.status }
    }
    if (mode === "automatic" && db !== null) {
      // Stay offline until a background cycle has failed and its attempt is retained.
      const deadline = performance.now() + samplePlan.confirmTimeoutMs
      while (!cycles.some((cycle) => cycle.status === "indeterminate")) {
        if (performance.now() > deadline) break
        await sleep(10)
      }
      result.offlineCycles = cycles.map((cycle) => cycle.status)
    }
    if (mode !== "sync") {
      result.statusOffline = await recorder.paused(async () => await store.readSyncStatus())
    }
    await control.goOnline()
    online = true
    const reconnectedAt = performance.now()
    if (mode === "manual") {
      const flushed = await store.flush()
      result.reconnect = { msToConfirm: performance.now() - reconnectedAt, status: flushed.status }
    } else if (mode === "automatic") {
      const tip = await localTip(store)
      const confirmed = await waitForConfirmation(cycles, tip)
      result.reconnect = {
        msToConfirm: confirmed.at === null ? null : confirmed.at - reconnectedAt,
        note: "background retry with the default backoff (1 s initial, doubling, 60 s cap); the first retry after reconnecting confirms",
        status: confirmed.at === null ? "notConfirmed" : "confirmed",
      }
    }
    result.cycles = cycles
    if (mode !== "sync") {
      result.statusAfter = await recorder.paused(async () => await store.readSyncStatus())
      result.verify = await remoteTip(ctx, ctx.branches[mode])
      result.verify.matches = result.verify.sha === result.statusAfter.local
    }
  } finally {
    if (!online) await control.goOnline()
    if (store.publication === "localFirst") await store.stopSynchronization()
  }
  const okWrites = result.writes.filter((write) => write.error === null)
  result.summary =
    mode === "sync"
      ? `reopen ${result.reopen?.ok ? "ok" : `failed (${result.reopen?.error ?? "?"})`}`
      : `reopen ${fmt(result.reopen?.ms)} ms, ${okWrites.length}/${result.writes.length} writes ok, transaction-path network ${result.writes.reduce((sum, write) => sum + write.network.transactionPath, 0)}, reconnect ${result.reconnect?.status}`
  return result
}

// ---------------------------------------------------------------------------
// Factory workload

async function runFactory(ctx) {
  const out = {
    config: {
      states: FACTORY_STATES,
      transitions: samplePlan.factoryTransitions,
      workflows: samplePlan.factoryWorkflows,
    },
    variants: {},
  }
  recorder.install()
  try {
    for (const variant of FACTORY_VARIANTS) {
      out.variants[variant] = await capture(
        `factory ${variant}`,
        async () => await factoryVariant(ctx, variant),
      )
      const summary = out.variants[variant]
      log(
        `  factory ${variant}: ack median ${fmt(summary.transitions?.ack?.median)} ms, all confirmed after ${fmt(summary.totals?.allConfirmedMs)} ms, ${summary.totals?.pushes} pushes, handover ${summary.handover?.verified ? "verified" : "NOT verified"}`,
      )
    }
  } finally {
    recorder.uninstall()
  }
  return out
}

async function factoryVariant(ctx, variant) {
  const branch = ctx.branches[`factory-${variant}`]
  const mode =
    variant === "syncPerTransition"
      ? "sync"
      : variant === "automaticBatched"
        ? "automatic"
        : "manual"
  const cacheDir = join(ctx.scratch, `factory-${variant}-a.git`)
  const cycles = []
  const ownerA = "agent-a"
  const make = () => storeFor(ctx, mode, { branch, cacheDir, cycles })
  const store = make()
  const db = await GitDb.open({ snapshotPolicy: SNAPSHOT_POLICY, store })

  // Setup (not timed as transitions): schema and the queued workflows, published.
  const setupStart = performance.now()
  await db.transaction(async (tx) => {
    for (const sql of FACTORY_SCHEMA) await tx.execute(sql)
    for (let index = 0; index < samplePlan.factoryWorkflows; index += 1) {
      await tx.execute(`INSERT INTO workflows VALUES ('${workflowId(index)}', 'queued', 'none', 0)`)
    }
  })
  if (mode !== "sync") {
    const tip = await localTip(store)
    const flushed = await store.flush()
    if (flushed.status !== "confirmed" || flushed.target !== tip) {
      throw new Error(`factory setup flush ${flushed.status}`)
    }
  }
  const setupMs = performance.now() - setupStart
  const base = mode === "sync" ? await upstreamOf(store) : await localTip(store)
  const cycleMark = cycles.length

  // Transitions: one transaction each, round-robin over workflows.
  const plan = transitionPlan({
    transitions: samplePlan.factoryTransitions,
    workflows: samplePlan.factoryWorkflows,
  })
  const transitions = []
  const mark = recorder.mark()
  const startedAt = performance.now()
  for (const step of plan) {
    const statements = transitionStatements({ ...step, owner: ownerA })
    const transitionMark = recorder.mark()
    const t0 = performance.now()
    let error = null
    try {
      await db.transaction(async (tx) => {
        for (const sql of statements) await tx.execute(sql)
      })
    } catch (caught) {
      error = errorMessage(caught)
    }
    const ackAt = performance.now()
    const events = recorder.since(transitionMark)
    const record = {
      ackMs: ackAt - t0,
      error,
      network: networkSplit(events),
      startedAt: t0 - startedAt,
      step,
    }
    if (error === null && mode !== "sync") {
      record.commit = await localTip(store)
    } else if (error === null) {
      record.commit = await upstreamOf(store)
      record.confirmedAt = ackAt - startedAt
    }
    if (error === null && variant === "flushPerTransition") {
      const flushStart = performance.now()
      const flushed = await store.flush()
      record.flush = { ms: performance.now() - flushStart, status: flushed.status }
      record.confirmedAt = flushed.status === "confirmed" ? performance.now() - startedAt : null
    }
    transitions.push(record)
  }
  const acknowledgedMs = performance.now() - startedAt

  // Handover: stop the old writer and its background scheduler, flush
  // explicitly, verify the tip upstream independently, then start the new owner.
  const handover = {}
  const statusBefore =
    mode === "sync" ? null : await recorder.paused(async () => await store.readSyncStatus())
  handover.pendingBeforeFlush = statusBefore === null ? 0 : statusBefore.pendingCommits
  handover.inFlightBeforeFlush =
    statusBefore?.inFlight !== null && statusBefore?.inFlight !== undefined
  if (mode !== "sync") {
    const stopStart = performance.now()
    await store.stopSynchronization()
    handover.stopMs = performance.now() - stopStart
    const flushStart = performance.now()
    const flushed = await store.flush()
    handover.flush = {
      ms: performance.now() - flushStart,
      status: flushed.status,
      target: flushed.target,
    }
    if (flushed.status === "confirmed") handover.flushConfirmedAt = performance.now() - startedAt
  }
  const finalTip = mode === "sync" ? await upstreamOf(store) : await localTip(store)
  const verify = await remoteTip(ctx, branch)
  const statusAfter =
    mode === "sync" ? null : await recorder.paused(async () => await store.readSyncStatus())
  handover.finalTip = finalTip
  handover.verify = verify
  handover.statusAfter = statusAfter
  handover.verified =
    verify.sha === finalTip &&
    (verify.rest === null || verify.rest === finalTip) &&
    (statusAfter === null ||
      (!statusAfter.pending && statusAfter.inFlight === null && statusAfter.lastError === null))
  const allConfirmedAt = performance.now() - startedAt
  const events = recorder.since(mark)

  // Commits the old owner's transitions added upstream (before the new owner writes).
  const audit = await remoteAudit(ctx, branch, base)

  // New owner: a fresh cache bootstrapped from the verified upstream revision.
  const ownerStart = performance.now()
  const ownerCache = join(ctx.scratch, `factory-${variant}-b.git`)
  const ownerStore = storeFor(ctx, mode, { branch, cacheDir: ownerCache, policy: "manual" })
  const ownerDb = await GitDb.open({ snapshotPolicy: SNAPSHOT_POLICY, store: ownerStore })
  handover.newOwnerOpenMs = performance.now() - ownerStart
  if (mode !== "sync") {
    handover.newOwnerBootstrapRevision = await upstreamOf(ownerStore)
  }
  const rows = await ownerDb.query("SELECT * FROM workflows")
  const eventRows = await ownerDb.query("SELECT * FROM workflow_events")
  handover.newOwnerState = verifyFactoryState({
    events: eventRows,
    rows,
    transitions: samplePlan.factoryTransitions,
    workflows: samplePlan.factoryWorkflows,
  })
  // The new owner continues: archive one workflow and publish it.
  await ownerDb.execute(`UPDATE workflows SET owner = 'agent-b' WHERE id = '${workflowId(0)}'`)
  if (mode !== "sync") {
    const flushed = await ownerStore.flush()
    handover.newOwnerFirstFlush = flushed.status
  }
  const ownerTip = await remoteTip(ctx, branch)
  handover.newOwnerPublished =
    ownerTip.sha === (mode === "sync" ? await upstreamOf(ownerStore) : await localTip(ownerStore))

  // Confirmation time per transition.
  if (mode === "automatic") {
    const confirmations = cycles
      .slice(cycleMark)
      .filter((cycle) => cycle.status === "confirmed")
      .map((cycle) => ({ at: cycle.at - startedAt, candidate: cycle.candidate }))
    if (handover.flushConfirmedAt !== undefined) {
      confirmations.push({ at: handover.flushConfirmedAt, candidate: finalTip })
    }
    const times = confirmationTimes(
      transitions.map((transition) => transition.commit),
      confirmations,
    )
    for (const [index, transition] of transitions.entries()) transition.confirmedAt = times[index]
  } else if (variant === "manualHandover") {
    for (const transition of transitions) transition.confirmedAt = handover.flushConfirmedAt ?? null
  }
  const confirmLatency = transitions.map((transition) =>
    transition.confirmedAt === null || transition.confirmedAt === undefined
      ? null
      : transition.confirmedAt - transition.startedAt,
  )
  const git = recorder.aggregate(events)
  const outcomes = cycles.slice(cycleMark).reduce((counts, cycle) => {
    counts[cycle.status] = (counts[cycle.status] ?? 0) + 1
    return counts
  }, {})
  const pack = mode === "sync" ? null : await packEstimate(cacheDir, base, finalTip)
  return {
    cycles: cycles.slice(cycleMark),
    handover,
    mode,
    outcomes: {
      backgroundCycles: outcomes,
      conflicted: (outcomes.rejected ?? 0) + (outcomes.diverged ?? 0),
      failedTransitions: transitions.filter((transition) => transition.error !== null).length,
      pendingAtHandover: handover.pendingBeforeFlush,
    },
    pack,
    setupMs,
    totals: {
      acknowledgedMs,
      allConfirmedMs: allConfirmedAt,
      confirmedThroughputPerSecond: throughput(transitions.length, allConfirmedAt),
      fetches: git.fetches,
      networkMs: git.networkMs,
      pushes: git.publicationCalls,
      remoteCommitsGained: audit.commits,
      remoteMerges: audit.merges,
      transactionPathNetwork: transitions.reduce(
        (sum, transition) => sum + transition.network.transactionPath,
        0,
      ),
      transitions: transitions.length,
    },
    transitions: {
      ack: stats(transitions.map((transition) => transition.ackMs)),
      flush: stats(transitions.map((transition) => transition.flush?.ms)),
      records: transitions,
      timeToConfirm: stats(confirmLatency),
    },
    variant,
  }
}

// ---------------------------------------------------------------------------
// Evaluation and plumbing

function targetEvaluation(modes) {
  if (modes === undefined) return null
  return MODES.flatMap((mode) => {
    const evidence = modes[mode]
    const writes1 = evidence.writes.samples.filter(
      (sample) => sample.mutations === 1 && sample.error === null,
    )
    const hot = Object.values(evidence.hotQueries.queries).map(
      (query) => stats(query.timingsMs).median,
    )
    const transactionNetwork = [...evidence.writes.samples, ...evidence.offline.writes].map(
      (sample) => (mode === "sync" ? sample.network.total : sample.network.transactionPath),
    )
    return evaluateTargets({
      hotQueryMedians: hot,
      mode,
      networkPerTransaction:
        transactionNetwork.length === 0 ? null : Math.max(...transactionNetwork),
      reopen: stats(evidence.warmReopen.samples.map((sample) => sample.ms)).median,
      write1: stats(writes1.map((sample) => sample.ms)).median,
    })
  })
}

function pacer() {
  const last = {}
  return async (key) => {
    const wait = (last[key] ?? 0) + samplePlan.paceMs - performance.now()
    if (wait > 0) await sleep(wait)
    last[key] = performance.now()
  }
}

function rotate(items, index) {
  const shift = index % items.length
  return [...items.slice(shift), ...items.slice(0, shift)]
}

async function capture(name, work) {
  try {
    return await work()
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
  const productionClean = await run(
    "git",
    ["diff", "--quiet", "HEAD", "--", "src", "pnpm-lock.yaml", "tsconfig.json"],
    { cwd: repoRoot },
  ).then(
    () => true,
    () => false,
  )
  return {
    arch: arch(),
    cpu: cpus()[0]?.model ?? "unknown",
    cpuCount: cpus().length,
    git: (await run("git", ["--version"])).stdout.trim(),
    gitHead,
    node: process.version,
    platform: platform(),
    productionCodeCleanAtHead: productionClean,
    release: release(),
    totalMemoryGiB: Math.round(totalmem() / 2 ** 30),
  }
}

function commandLine() {
  return [
    "node",
    "scripts/local-first/run-local-first.mjs",
    ...process.argv.slice(2).map((arg) => (arg.startsWith("/") ? "<path>" : arg)),
  ]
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

function fmt(value) {
  return typeof value === "number" && Number.isFinite(value) ? value.toFixed(1) : String(value)
}

function sleep(ms) {
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, ms)
  })
}

function log(message) {
  process.stderr.write(`[local-first] ${message}\n`)
}
