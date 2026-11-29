// Phase 3 revision-aware release verification and benchmark (#13).
//
//   node scripts/revision-aware/run-revision-aware.mjs --target local [--sections gates,profiles,tasks]
//   GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
//     node scripts/revision-aware/run-revision-aware.mjs --target github --run-id <id>
//
// Sections:
// - `gates`: the release gates (exact-base success, contention with separate
//   and shared caches, verified and unknown conflict observations, the
//   conflict -> refresh -> re-read -> re-evaluate -> explicit retry loop, a
//   newer verified revision, failed-refresh preservation, cache-only opens,
//   conditional initialization, atomic snapshots, restart-safe resolution of a
//   push accepted without an acknowledgement). Every writer is an independent
//   Node process (`ra-worker.mjs`); the harness only audits.
// - `profiles`: the #3/#7 profiles rerun on the same fixture with Phase 1
//   `sync`, Phase 2 `localFirst` (manual flush) and Phase 3
//   `remoteAuthoritative`, paired and interleaved.
// - `tasks`: the synthetic coordination workload (`task-worker.mjs`) with
//   1/4/16 writers on one ref (separate and shared caches) and on independent refs.
//   `--scenarios <key,...>` runs only the named scenarios (for example
//   `sameRef-shared-w4,sameRef-shared-w16`).
// - `replay`: #7's replay open on matched journal-only inputs (#13 review):
//   p1-p3 written with the #3 commit plan and a policy that never persists a
//   visible snapshot (as #23), one commit per mutation, on fresh refs per
//   mode, so Phase 1 `sync` and Phase 3 `remoteAuthoritative` both replay the
//   whole journal through the ordinary open, with no store interception.
//
// `--task-refs custom` (local only, #33) runs the `tasks` workload on custom
// database refs `refs/gitdb-ra/tasks/<scenario>/<i>` instead of branches
// `refs/heads/ra/tasks/...`; seed, fixture, workers and audit are unchanged.
//
// `local` uses a temporary bare remote over file://, seeded with the #3 commit
// plan. `github` reuses the #3 fixture commit in the private repository and
// creates fresh refs gitdb-revision-aware/<runId>/<section>/<name> with the #3
// guards (exact repository identity, private, ref absent through REST and the
// Git transport, create-only lease, read-back of the exact SHA). Nothing is
// ever deleted or force-pushed by the harness.
import { execFile, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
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
  measureWriteSample,
  SNAPSHOT_POLICY,
  verifyCommittedState,
  writeStatements,
} from "../baseline/workloads.mjs"
import { numberEnv, writeJson } from "../benchmark-utils.mjs"
import { GitSpawnRecorder } from "../compare/git-recorder.mjs"
import { applyNativeGitEnv, httpsRemote } from "../compare/native-env.mjs"
import { gitFaults } from "./git-faults.mjs"
import {
  auditTasks,
  gitCounts,
  MODES,
  redactPaths,
  stats,
  summarizeScenario,
  TASK_SCHEMA,
  taskScenarios,
  taskSeedStatements,
  throughput,
  WRITER_COUNTS,
  workerName,
} from "./ra-stats.mjs"

const run = promisify(execFile)
const here = fileURLToPath(new URL(".", import.meta.url))
const repoRoot = resolve(here, "..", "..")
const IDENTITY = { email: "gitdb-revision-aware@example.invalid", name: "gitdb-revision-aware" }
// Module state used by the sections below (declared before the top-level run).
let taskSeed = null
// As #23: a policy that never persists a visible snapshot while seeding.
const REPLAY_SEED_POLICY = { mode: "interval", mutations: 1_000_000_000 }
const REPLAY_MODES = ["sync", "remoteAuthoritative"]
let nextCommandId = 0

const args = parseArgs(process.argv.slice(2))
const target = args.target ?? "local"
if (target !== "local" && target !== "github") throw new Error("--target must be local or github")
const live = target === "github"
const sections = new Set(
  (args.sections ?? "gates,profiles,tasks,replay").split(",").filter(Boolean),
)
const taskRefs = args["task-refs"] ?? "branch"
if (taskRefs !== "branch" && taskRefs !== "custom")
  throw new Error("--task-refs must be branch or custom")
if (taskRefs === "custom" && live) throw new Error("--task-refs custom is local only")
const scenarioFilter =
  args.scenarios === undefined ? null : new Set(args.scenarios.split(",").filter(Boolean))
const profileIds = (args.profiles ?? "p1-small,p2-rows,p3-history,p4-large-probe")
  .split(",")
  .filter(Boolean)
const runId = validateRunId(
  args["run-id"] ??
    new Date()
      .toISOString()
      .replaceAll(/[-:]/g, "")
      .replace(/\.\d+Z$/, "Z"),
)
const outDir = resolve(repoRoot, args.out ?? join("evidence", "revision-aware"))
const prefix = process.env.GITDB_BASELINE_PREFIX ?? DEFAULT_PREFIX
const gitBinaryChoice = args["git-binary"] ?? "default"
if (gitBinaryChoice !== "default" && gitBinaryChoice !== "exec-path") {
  throw new Error("--git-binary must be default or exec-path")
}
const execPathGit = `${(await run("git", ["--exec-path"])).stdout.trim()}/git`
// The binary the stores run: PATH `git` (the store default, as in #7 and the
// #20 PATH rows) or the exec-path binary through the supported `gitBinary`.
const configuredGitBinary = gitBinaryChoice === "exec-path" ? execPathGit : undefined
const writerCounts = (args.writers ?? WRITER_COUNTS.join(","))
  .split(",")
  .map((value) => Number.parseInt(value, 10))

const samplePlan = {
  burst: numberEnv("GITDB_RA_BURST", live ? 10 : 20),
  cold: numberEnv("GITDB_RA_COLD", live ? 5 : 7),
  hot: numberEnv("GITDB_RA_HOT", 200),
  hotWarmup: numberEnv("GITDB_RA_HOT_WARMUP", 20),
  paceMs: numberEnv("GITDB_RA_PACE_MS", live ? 5000 : 0),
  probeCold: numberEnv("GITDB_RA_PROBE_COLD", 3),
  probeWarm: numberEnv("GITDB_RA_PROBE_WARM", 3),
  advance: numberEnv("GITDB_RA_ADVANCE", 5),
  refresh: numberEnv("GITDB_RA_REFRESH", live ? 10 : 20),
  replay: numberEnv("GITDB_RA_REPLAY", live ? 5 : 11),
  replayLong: numberEnv("GITDB_RA_REPLAY_LONG", live ? 3 : 7),
  tasksPerWriter: numberEnv("GITDB_RA_TASKS_PER_WRITER", 2),
  taskTimeoutMs: numberEnv("GITDB_RA_TASK_TIMEOUT_MS", live ? 1_200_000 : 600_000),
  warm: numberEnv("GITDB_RA_WARM", live ? 10 : 20),
  writes: Object.fromEntries(
    MUTATIONS_PER_TRANSACTION.map((k) => [
      k,
      numberEnv(`GITDB_RA_WRITES_${k}`, live ? (k === 1 ? 7 : k === 10 ? 5 : 3) : k === 1 ? 15 : 7),
    ]),
  ),
}

const gitEnvKeys = applyNativeGitEnv()
let credential = null
let github = null
if (live) {
  const owner = process.env.GITDB_BASELINE_OWNER?.trim() ?? ""
  const repo = process.env.GITDB_BASELINE_REPO?.trim() ?? ""
  if (owner !== "teabone113" || repo !== "gitdb_store") {
    throw new Error("the live target of #13 is only teabone113/gitdb_store")
  }
  github = resolveGitHubTarget({
    ...process.env,
    GITDB_BASELINE_PUSH_URL:
      process.env.GITDB_BASELINE_PUSH_URL ?? (owner && repo ? httpsRemote({ owner, repo }) : ""),
  })
  if (!github.pushUrl.startsWith("https://github.com/")) {
    throw new Error("live runs use the HTTPS transport (credential helper), not SSH")
  }
  credential = resolveGitHubToken()
  process.env.GITDB_GITHUB_TOKEN = credential.token
  await checkRepository({ owner: github.owner, repo: github.repo, token: credential.token })
}

const recorder = await GitSpawnRecorder.create()
const environment = await environmentMetadata()
const { GitDb, NativeGitPlaintextStore } = await import("../../dist/src/index.js")
const scratch = resolve(repoRoot, ".gitdb", "revision-aware", runId, target)
await rm(scratch, { force: true, recursive: true })
await mkdir(scratch, { recursive: true })
log(`run ${runId} target=${target} sections=${[...sections]} git=${gitBinaryChoice}`)

const ctx = await prepareRemote()
const common = {
  environment,
  remote: ctx.evidence,
  run: {
    command: commandLine(),
    credentialSource: credential?.source ?? null,
    gitBinary: gitBinaryChoice === "default" ? "git (PATH)" : "git --exec-path binary",
    gitEnvKeys,
    runId,
    samplePlan,
    startedAt: new Date().toISOString(),
    target,
    taskRefs,
    transport: live
      ? "https (one credential helper scoped to https://github.com; no user or system Git config)"
      : "file:// bare remote (no user or system Git config)",
  },
}

if (sections.has("gates")) {
  const evidence = { ...common, gates: await runGates() }
  await writeEvidence("gates", evidence)
}
if (sections.has("tasks")) {
  const evidence = { ...common, tasks: await runTasks() }
  await writeEvidence("tasks", evidence)
}
if (sections.has("profiles")) {
  for (const profileId of profileIds) {
    const profile = profileById(profileId)
    const evidence = { ...common, profile: await runProfile(profile) }
    await writeEvidence(`profile-${profile.id}`, evidence)
  }
}
if (sections.has("replay")) {
  const replayIds = profileIds.filter((id) => !profileById(id).probe)
  const evidence = { ...common, replay: await runReplay(replayIds.map(profileById)) }
  await writeEvidence("replay", evidence)
}
log("done")

async function writeEvidence(name, evidence) {
  evidence.run = { ...evidence.run, finishedAt: new Date().toISOString() }
  const file = join(
    outDir,
    `${runId}-${target}${gitBinaryChoice === "default" ? "" : "-execpath"}-${name}.json`,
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
// Remote, refs and fixtures

async function prepareRemote() {
  const p1 = profileById("p1-small")
  if (!live) {
    const remoteDir = join(scratch, "remote.git")
    await git(scratch, ["init", "--bare", "--quiet", remoteDir])
    await git(remoteDir, ["config", "receive.autogc", "false"])
    const fixtures = {}
    return {
      evidence: { transport: "file://<scratch>/remote.git", refs: {} },
      fixtures,
      fixtureFor: async (profile) => {
        if (fixtures[profile.id] !== undefined) return fixtures[profile.id]
        const directory = join(scratch, `fixture-${profile.id}`)
        const seeded = await seedFixture({ directory, profile })
        fixtures[profile.id] = {
          ...seeded,
          directory,
          source: "seeded locally with the #3 commit plan",
        }
        return fixtures[profile.id]
      },
      remoteDir,
      remoteUrl: `file://${remoteDir}`,
    }
  }
  const fixtures = {}
  return {
    evidence: { owner: github.owner, refs: {}, repo: github.repo },
    fixtures,
    fixtureFor: async (profile) => {
      fixtures[profile.id] ??= await reuseBaselineFixture(profile)
      return fixtures[profile.id]
    },
    remoteDir: null,
    remoteUrl: github.pushUrl,
    p1,
  }
}

function branchName(section, name) {
  if (taskRefs === "custom" && section === "tasks") return `refs/gitdb-ra/${section}/${name}`
  return live ? `gitdb-revision-aware/${runId}/${section}/${name}` : `ra/${section}/${name}`
}

/** The full ref of a branch name, or a full custom ref unchanged (#33 `--task-refs custom`). */
function fullRef(branch) {
  return branch.startsWith("refs/") ? branch : `refs/heads/${branch}`
}

/** Store options addressing a branch (`branch`) or a full custom ref (`ref`). */
function refOption(branch) {
  return branch.startsWith("refs/") ? { ref: branch } : { branch }
}

// Creates refs/heads/<branch> at `sha` only if it does not exist (create-only
// lease), then reads it back. Live: the #3 guards of `publishFixture`.
async function createRef(branch, sha, directory) {
  return await recorder.paused(async () => {
    if (live) {
      const published = await publishFixture({
        branch,
        directory,
        sha,
        target: github,
        token: credential.token,
      })
      if (published.refSha !== sha) throw new Error(`${branch} read back ${published.refSha}`)
      ctx.evidence.refs[branch] = { createdAt: sha, push: published.push }
      return published
    }
    await git(directory, [
      "push",
      "--quiet",
      "--porcelain",
      `--force-with-lease=${fullRef(branch)}:`,
      ctx.remoteDir,
      `${sha}:${fullRef(branch)}`,
    ])
    const tip = await git(ctx.remoteDir, ["rev-parse", fullRef(branch)])
    if (tip !== sha) throw new Error(`${branch} read back ${tip}`)
    ctx.evidence.refs[branch] = { createdAt: sha }
    return { refSha: tip }
  })
}

// The exact #3 fixture commit (as #7 and #20 reused it), verified before use.
async function reuseBaselineFixture(profile) {
  const baselineDir = join(repoRoot, "evidence", "baseline")
  const files = (await readdir(baselineDir)).filter((name) =>
    name.endsWith(`-github-${profile.id}.json`),
  )
  if (files.length === 0) throw new Error(`no #3 baseline evidence for ${profile.id}`)
  const evidenceFile = files.sort().at(-1)
  const baseline = JSON.parse(await readFile(join(baselineDir, evidenceFile), "utf8"))
  const commitSha = baseline.fixture.commitSha
  const directory = join(scratch, `fixture-${profile.id}.git`)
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
    source: "#3 baseline fixture commit (as reused by #7 and #20)",
  }
}

// The tip as the remote reports it, independently of every store cache.
async function remoteTip(branch) {
  return await recorder.paused(async () => {
    if (!live) {
      const sha = await git(ctx.remoteDir, ["rev-parse", "--verify", "-q", fullRef(branch)]).catch(
        () => null,
      )
      return { rest: null, sha: sha === "" ? null : sha }
    }
    const sha = await lsRemoteRef({ branch, directory: scratch, pushUrl: ctx.remoteUrl })
    const rest = await readRestRef({
      branch,
      owner: github.owner,
      repo: github.repo,
      token: credential.token,
    })
    return { rest: rest.sha, sha }
  })
}

// Fetches the ref into an audit repository (harness Git, not recorded) and
// reports its linear history since `from`.
async function remoteAudit(branch, from) {
  return await recorder.paused(async () => {
    const audit = join(scratch, "audit.git")
    await stat(audit).catch(async () => await git(scratch, ["init", "--bare", "--quiet", audit]))
    const local = `refs/audit/${fullRef(branch).slice("refs/".length)}`
    await git(audit, [
      "fetch",
      "--quiet",
      "--no-tags",
      ctx.remoteUrl,
      `+${fullRef(branch)}:${local}`,
    ])
    const head = await git(audit, ["rev-parse", local])
    const range = from === null ? local : `${from}..${local}`
    const commits = Number.parseInt(await git(audit, ["rev-list", "--count", range]), 10)
    const merges = Number.parseInt(await git(audit, ["rev-list", "--count", "--merges", range]), 10)
    const descendsFrom =
      from === null
        ? null
        : await git(audit, ["merge-base", "--is-ancestor", from, local]).then(
            () => true,
            () => false,
          )
    return { commits, descendsFrom, head, merges }
  })
}

async function auditGit(args) {
  return await recorder.paused(async () => await git(join(scratch, "audit.git"), args))
}

// Local state of a store cache after a scenario: the GitDB refs by kind, and
// any staging ref, index file or lock file left behind.
async function cacheAudit(cacheDir) {
  return await recorder.paused(async () => {
    const refs = (
      await git(cacheDir, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/"])
    )
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [ref, sha] = line.split(" ")
        return { ref, sha }
      })
    const gitdb = refs.filter((entry) => entry.ref.startsWith("refs/gitdb/"))
    const kinds = summarizeRefKinds(gitdb.map((entry) => entry.ref))
    const files = await readdir(cacheDir, { recursive: true })
    return {
      gitdbRefs: gitdb.length,
      // A bare cache never holds an index; temporary indexes live in private
      // temporary directories (counted separately by tempAudit).
      indexFiles: files.filter((file) => /(^|\/)index$/.test(file)),
      lockFiles: files.filter((file) => file.endsWith(".lock")),
      pending: gitdb
        .filter((entry) => entry.ref.split("/").includes("pending"))
        .map((entry) => entry.ref),
      refKinds: kinds,
      settled: kinds.settled ?? 0,
      staging: gitdb
        .filter((entry) => /\/(candidate|fetch|bootstrap)\//.test(entry.ref))
        .map((entry) => ({
          kind: entry.ref.match(/\/(candidate|fetch|bootstrap)\//)[1],
          ref: entry.ref,
          sha: entry.sha,
        })),
      violations: kinds.violations ?? 0,
    }
  })
}

function summarizeRefKinds(refs) {
  const kinds = {}
  for (const ref of refs) {
    const parts = ref.split("/")
    const kind = [
      "pending",
      "settled",
      "violations",
      "candidate",
      "fetch",
      "bootstrap",
      "confirmed",
      "remotes",
      "local",
    ].find((name) => parts.includes(name))
    const key = kind ?? parts.slice(0, 3).join("/")
    kinds[key] = (kinds[key] ?? 0) + 1
  }
  return kinds
}

// A harness-side remote-authoritative store (audits and seeding only).
function raStore(branch, cacheDir, extra = {}) {
  return new NativeGitPlaintextStore({
    ...refOption(branch),
    cacheDir,
    identity: IDENTITY,
    prefix,
    publication: "remoteAuthoritative",
    remote: ctx.remoteUrl,
    ...(configuredGitBinary === undefined ? {} : { gitBinary: configuredGitBinary }),
    ...extra,
  })
}

// Committed state of a ref from a cold, validating open on a fresh cache.
async function coldState(branch, label) {
  return await recorder.paused(async () => {
    const db = await GitDb.open({
      store: raStore(branch, join(scratch, "audit-caches", `${label}-${Date.now()}`)),
    })
    const read = async (sql) => await db.query(sql).catch(() => [])
    return {
      claims: await read("SELECT task_id, worker FROM claims"),
      completions: await read("SELECT task_id, worker FROM completions"),
      revision: db.getRevision(),
      tasks: await read("SELECT * FROM tasks ORDER BY ord"),
    }
  })
}

// The p1 fixture with the task tables and `count` pending tasks, published
// once on its own fresh ref through the remote-authoritative store. Every task
// and gate ref is then created at exactly this commit.
async function seedTasks(count) {
  if (taskSeed !== null) return taskSeed
  const fixture = await ctx.fixtureFor(profileById("p1-small"))
  const branch = branchName("seed", "tasks")
  await createRef(branch, fixture.commitSha, fixture.directory)
  const cacheDir = join(scratch, "seed-cache.git")
  const db = await GitDb.open({ store: raStore(branch, cacheDir) })
  for (const sql of TASK_SCHEMA) await db.execute(sql)
  for (const sql of taskSeedStatements(count)) await db.execute(sql)
  const sha = db.getRevision().revision
  const tip = await remoteTip(branch)
  if (tip.sha !== sha) throw new Error(`task seed ${sha} is not the remote tip ${tip.sha}`)
  taskSeed = { branch, cacheDir, count, fixture: fixture.commitSha, sha }
  log(`task seed ${sha} on ${branch} (${count} tasks)`)
  return taskSeed
}

// ---------------------------------------------------------------------------
// Independent worker processes

function spawnJsonChild(script, envName, config) {
  const child = spawn(process.execPath, [join(here, script)], {
    cwd: repoRoot,
    env: { ...process.env, [envName]: JSON.stringify(config) },
    stdio: ["pipe", "pipe", "pipe"],
  })
  const lines = []
  const waiters = []
  let buffer = ""
  let stderr = ""
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8")
    let index = buffer.indexOf("\n")
    while (index >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      if (line.trim() !== "") {
        const parsed = JSON.parse(line)
        lines.push(parsed)
        for (const waiter of [...waiters]) {
          if (waiter.match(parsed)) {
            waiters.splice(waiters.indexOf(waiter), 1)
            waiter.resolve(parsed)
          }
        }
      }
      index = buffer.indexOf("\n")
    }
  })
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8")
  })
  const exited = new Promise((resolveExit) => {
    child.on("close", (code, signal) => {
      for (const waiter of waiters.splice(0)) waiter.resolve({ exited: true, code, signal })
      resolveExit({ code, signal })
    })
  })
  const waitFor = (match, timeoutMs = 600_000) => {
    const hit = lines.find(match)
    if (hit !== undefined) return Promise.resolve(hit)
    return new Promise((resolveWait, rejectWait) => {
      const timer = setTimeout(
        () => rejectWait(new Error(`${script} timed out: ${stderr.slice(-500)}`)),
        timeoutMs,
      )
      waiters.push({
        match,
        resolve: (value) => {
          clearTimeout(timer)
          resolveWait(value)
        },
      })
    })
  }
  return { child, exited, lines, stderr: () => stderr, waitFor }
}

async function startWorker(name, config) {
  const worker = spawnJsonChild("ra-worker.mjs", "GITDB_RA_WORKER", {
    identity: IDENTITY,
    prefix,
    remote: ctx.remoteUrl,
    ...config,
  })
  await worker.waitFor((line) => line.ready === true, 60_000)
  const send = async (command) => {
    nextCommandId += 1
    const id = nextCommandId
    worker.child.stdin.write(`${JSON.stringify({ ...command, id })}\n`)
    const answer = await worker.waitFor((line) => line.id === id || line.exited === true)
    return { ...answer, gitCommands: undefined, op: command.op, worker: name }
  }
  return {
    exited: worker.exited,
    name,
    send,
    stop: async () => {
      if (worker.child.exitCode === null && worker.child.signalCode === null) {
        worker.child.stdin.write(`${JSON.stringify({ id: -1, op: "exit" })}\n`)
        await worker.exited
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Gates

async function runGates() {
  const seed = await seedTasks(numberEnv("GITDB_RA_SEED_TASKS", 32))
  const realGit = configuredGitBinary ?? "git"
  const gates = []
  const gate = async (id, description, work) => {
    const startedAt = performance.now()
    const evidence = { attachments: {}, checks: [], steps: [] }
    const attach = (value) => Object.assign(evidence.attachments, value)
    const check = (name, ok, detail) => {
      evidence.checks.push({ detail: detail ?? null, name, ok: ok === true })
      if (ok !== true)
        log(`  gate ${id}: FAILED ${name} ${JSON.stringify(detail ?? null).slice(0, 400)}`)
    }
    const step = (answer) => {
      evidence.steps.push(answer)
      return answer
    }
    try {
      await work({ attach, check, step })
    } catch (error) {
      evidence.checks.push({
        detail: errorMessage(error),
        name: "gate ran to completion",
        ok: false,
      })
      log(`  gate ${id}: ERROR ${errorMessage(error)}`)
    }
    const passed = evidence.checks.length > 0 && evidence.checks.every((entry) => entry.ok)
    gates.push({ description, id, ms: performance.now() - startedAt, passed, ...evidence })
    log(
      `gate ${id}: ${passed ? "pass" : "FAIL"} (${evidence.checks.filter((c) => c.ok).length}/${evidence.checks.length})`,
    )
  }
  const freshRef = async (name) => {
    const branch = branchName("gates", name)
    await createRef(branch, seed.sha, seed.cacheDir)
    return branch
  }
  const cache = (name) => join(scratch, "gate-caches", `${name}.git`)
  const faults = async (name) =>
    await gitFaults({ directory: join(scratch, "faults", name), realGit })
  const workers = []
  const worker = async (name, config) => {
    const started = await startWorker(name, config)
    workers.push(started)
    return started
  }
  const task = (ord) => `task-${String(ord).padStart(3, "0")}`

  try {
    // 1. Exact-base success: one push, no fetch, nothing else on the network;
    // the due visible snapshot travels in the same commit (atomic snapshot).
    await gate(
      "exact-base-success-and-atomic-snapshot",
      "An uncontended conditional claim publishes one commit on exactly the installed revision with one push and zero other network operations; the due visible snapshot is in that same commit; an independent cold open restores it.",
      async ({ attach, check, step }) => {
        const branch = await freshRef("exact")
        const a = await worker("exact-a", { branch, cacheDir: cache("exact-a") })
        const opened = step(await a.send({ op: "open" }))
        check(
          "open serves the seed revision",
          opened.revision?.revision === seed.sha,
          opened.revision,
        )
        const claimed = step(await a.send({ op: "claim", task: task(0), worker: "a" }))
        check("claim confirmed", claimed.ok && claimed.claimed === true, claimed.error)
        check(
          "exactly one network operation: one push, zero fetches",
          claimed.git.network === 1 && claimed.git.pushes === 1 && claimed.git.fetches === 0,
          claimed.git,
        )
        check(
          "materialization published",
          claimed.revision?.materialization?.kind === "published",
          claimed.revision?.materialization,
        )
        const tip = await remoteTip(branch)
        check("remote tip is the published revision", tip.sha === claimed.revision?.revision, tip)
        const audit = await remoteAudit(branch, seed.sha)
        check(
          "one commit, no merge, on the seed",
          audit.commits === 1 && audit.merges === 0 && audit.descendsFrom,
          audit,
        )
        const parent = (await auditGit(["rev-list", "--parents", "-n", "1", audit.head]))
          .split(" ")
          .slice(1)
        check(
          "parent is exactly the installed base",
          parent.length === 1 && parent[0] === seed.sha,
          parent,
        )
        const changed = (
          await auditGit(["diff-tree", "--no-commit-id", "--name-only", "-r", seed.sha, audit.head])
        )
          .split("\n")
          .filter(Boolean)
        const manifest = JSON.parse(
          await auditGit(["show", `${audit.head}:${prefix}/manifest.json`]),
        )
        const snapshot = JSON.parse(
          await auditGit(["show", `${audit.head}:${prefix}/snapshot.json`]),
        )
        check(
          "journal segment, manifest and snapshot in one commit",
          changed.some((file) => file.includes("/log/")) &&
            changed.includes(`${prefix}/manifest.json`) &&
            changed.includes(`${prefix}/snapshot.json`) &&
            changed.some((file) => file.startsWith(`${prefix}/tasks/`)),
          changed,
        )
        check(
          "snapshot checkpoint at the manifest sequence",
          snapshot.sequence === manifest.sequence,
          {
            manifest: manifest.sequence,
            snapshot: snapshot.sequence,
          },
        )
        const reader = await worker("exact-reader", { branch, cacheDir: cache("exact-reader") })
        const cold = step(await reader.send({ op: "open" }))
        check(
          "independent cold open restores that checkpoint",
          cold.revision?.revision === audit.head &&
            cold.revision?.materialization?.checkpoint?.trust === "restored" &&
            cold.revision?.materialization?.checkpoint?.sequence === manifest.sequence,
          cold.revision?.materialization,
        )
        const state = await coldState(branch, "exact")
        check(
          "committed claim",
          state.claims.length === 1 && state.tasks[0]?.claimed_by === "a",
          state.claims,
        )
        attach({ audit: audit, ...{ cache: await cacheAudit(cache("exact-a")) } })
      },
    )

    // 2/3. Same-base contention between independent processes, with separate
    // caches and with one shared persistent bare cache.
    for (const shared of [false, true]) {
      const label = shared ? "shared" : "separate"
      await gate(
        `contention-${label}-caches`,
        `Two independent processes (${label} caches) claim the same pending task from the same revision. Exactly one is confirmed; the loser gets a typed conflict with the verified observation, refreshes its existing handle, re-reads, re-evaluates (declines) and explicitly claims another task, with no callback replay and no duplicate claim.`,
        async ({ attach, check, step }) => {
          const branch = await freshRef(`contention-${label}`)
          const caches = shared
            ? [cache(`c-${label}`), cache(`c-${label}`)]
            : [cache(`c-${label}-1`), cache(`c-${label}-2`)]
          const [one, two] = await Promise.all([
            worker(`${label}-1`, { branch, cacheDir: caches[0] }),
            worker(`${label}-2`, { branch, cacheDir: caches[1] }),
          ])
          for (const w of [one, two]) {
            const opened = step(await w.send({ op: "open" }))
            check(
              `${w.name} opens the seed`,
              opened.revision?.revision === seed.sha,
              opened.revision,
            )
            const [row] = step(
              await w.send({ op: "query", sql: `SELECT * FROM tasks WHERE id = '${task(0)}'` }),
            ).rows
            check(`${w.name} reads ${task(0)} pending`, row?.status === "pending", row)
          }
          const results = await Promise.all([
            one.send({ op: "claim", task: task(0), worker: one.name }),
            two.send({ op: "claim", task: task(0), worker: two.name }),
          ])
          for (const r of results) step(r)
          const winners = results.filter((r) => r.ok && r.claimed === true)
          const losers = results.filter((r) => !r.ok)
          check(
            "exactly one confirmed claim",
            winners.length === 1 && losers.length === 1,
            results.map((r) => r.error ?? r.claimed),
          )
          const winner = winners[0]
          const loserResult = losers[0]
          const loser = loserResult?.worker === one.name ? one : two
          const head = (await remoteTip(branch)).sha
          check("winner's revision is the remote tip", winner?.revision?.revision === head, {
            head,
            winner: winner?.revision,
          })
          check(
            "winner: one push, zero fetches",
            winner?.git.pushes === 1 && winner?.git.fetches === 0,
            winner?.git,
          )
          check(
            "loser: typed conflict naming the ref, expected base and verified observation",
            loserResult?.error?.name === "GitDbRevisionConflictError" &&
              loserResult.error.ref === `refs/heads/${branch}` &&
              loserResult.error.expectedRevision === seed.sha &&
              loserResult.error.observed?.status === "observed" &&
              loserResult.error.observed?.revision === head,
            loserResult?.error,
          )
          check(
            "loser: one push and one observation fetch",
            loserResult?.git.pushes === 1 && loserResult?.git.fetches === 1,
            loserResult?.git,
          )
          check(
            "loser handle keeps the base",
            loserResult?.revision?.revision === seed.sha,
            loserResult?.revision,
          )
          const refreshed = step(
            await loser.send({
              op: "refresh",
              options: { target: loserResult?.error?.observed?.revision },
            }),
          )
          check(
            "loser refreshes its existing handle to the observed winner",
            refreshed.ok &&
              refreshed.refresh?.revision === head &&
              refreshed.refresh?.requestedRevision === head &&
              refreshed.refresh?.newerThanRequested === false,
            refreshed.refresh ?? refreshed.error,
          )
          check(
            "incremental refresh replays one mutation batch",
            refreshed.refresh?.materialization?.kind === "incremental",
            refreshed.refresh?.materialization,
          )
          check(
            "refresh: one fetch, no push",
            refreshed.git.fetches === 1 && refreshed.git.pushes === 0,
            refreshed.git,
          )
          const [reread] = step(
            await loser.send({ op: "query", sql: `SELECT * FROM tasks WHERE id = '${task(0)}'` }),
          ).rows
          check(
            "re-read sees the winner's claim",
            reread?.status === "claimed" && reread?.claimed_by === winner?.worker,
            reread,
          )
          const counted = step(await loser.send({ op: "revision" }))
          check(
            "the loser's callback ran once (no implicit replay)",
            counted.callbacks === 1,
            counted.callbacks,
          )
          const again = step(await loser.send({ op: "claim", task: task(0), worker: loser.name }))
          check(
            "re-evaluated claim of the taken task publishes nothing",
            again.ok && again.claimed === false && again.git.network === 0,
            again,
          )
          const retry = step(await loser.send({ op: "claim", task: task(1), worker: loser.name }))
          check(
            "explicit new claim of another task is confirmed with one push",
            retry.ok && retry.claimed === true && retry.git.pushes === 1 && retry.git.fetches === 0,
            retry,
          )
          const audit = await remoteAudit(branch, seed.sha)
          check(
            "remote gained exactly two linear commits",
            audit.commits === 2 && audit.merges === 0,
            audit,
          )
          const state = await coldState(branch, `contention-${label}`)
          const claims0 = state.claims.filter((c) => c.task_id === task(0))
          const claims1 = state.claims.filter((c) => c.task_id === task(1))
          check(
            "committed state: one claim per task, by the confirmed claimant",
            claims0.length === 1 &&
              claims0[0].worker === winner?.worker &&
              claims1.length === 1 &&
              claims1[0].worker === loser.name,
            state.claims,
          )
          const audits = {}
          for (const dir of [...new Set(caches)]) {
            const local = await cacheAudit(dir)
            audits[dir.split("/").pop()] = local
            check(
              `cache ${dir.split("/").pop()}: no staging refs, index files, locks or pending records`,
              local.staging.length === 0 &&
                local.indexFiles.length === 0 &&
                local.lockFiles.length === 0 &&
                local.pending.length === 0,
              local,
            )
          }
          attach({ audit: audit, ...{ caches: audits } })
        },
      )
    }

    // 4. An unavailable observation is reported as unknown; the refresh after
    // the fault is gone installs the winner.
    await gate(
      "unknown-observation",
      "A stale write whose post-rejection fetch fails reports the observation as unknown (with a reason), leaves the handle on its revision, and a later refresh installs the verified winner.",
      async ({ attach, check, step }) => {
        const branch = await freshRef("unknown")
        const control = await faults("unknown")
        const a = await worker("unknown-a", { branch, cacheDir: cache("unknown-a") })
        const b = await worker("unknown-b", {
          branch,
          cacheDir: cache("unknown-b"),
          gitBinary: control.binary,
        })
        step(await a.send({ op: "open" }))
        step(await b.send({ op: "open" }))
        const won = step(await a.send({ op: "claim", task: task(0), worker: "a" }))
        check("competitor confirmed", won.ok && won.claimed === true, won.error)
        await control.arm("failFetch")
        const lost = step(await b.send({ op: "claim", task: task(0), worker: "b" }))
        await control.disarm("failFetch")
        check(
          "typed conflict with observed.status unknown",
          lost.error?.name === "GitDbRevisionConflictError" &&
            lost.error.expectedRevision === seed.sha &&
            lost.error.observed?.status === "unknown" &&
            typeof lost.error.observed?.reason === "string",
          lost.error,
        )
        check(
          "one push, one failed observation fetch",
          lost.git.pushes === 1 && lost.git.fetches === 1,
          lost.git,
        )
        check("handle keeps its revision", lost.revision?.revision === seed.sha, lost.revision)
        const refreshed = step(await b.send({ op: "refresh" }))
        check(
          "refresh installs the verified winner",
          refreshed.ok && refreshed.refresh?.revision === won.revision?.revision,
          refreshed.refresh ?? refreshed.error,
        )
        const state = await coldState(branch, "unknown")
        check(
          "one claim committed",
          state.claims.length === 1 && state.claims[0].worker === "a",
          state.claims,
        )
        attach({
          audit: await remoteAudit(branch, seed.sha),
          ...{ cache: await cacheAudit(cache("unknown-b")) },
        })
      },
    )

    // 5/6. A conflict-directed refresh installs a newer verified revision, and
    // a failed refresh preserves the previous coherent state.
    await gate(
      "newer-revision-and-failed-refresh",
      "refresh({ target }) installs the newer verified revision that contains the observed one (newerThanRequested); a refresh whose fetch fails leaves the revision, rows and the cache's confirmed revision unchanged; the next refresh succeeds.",
      async ({ attach, check, step }) => {
        const branch = await freshRef("newer")
        const control = await faults("newer")
        const a = await worker("newer-a", { branch, cacheDir: cache("newer-a") })
        const b = await worker("newer-b", {
          branch,
          cacheDir: cache("newer-b"),
          gitBinary: control.binary,
        })
        step(await a.send({ op: "open" }))
        step(await b.send({ op: "open" }))
        const first = step(await a.send({ op: "claim", task: task(0), worker: "a" }))
        const lost = step(await b.send({ op: "claim", task: task(0), worker: "b" }))
        check(
          "conflict observed the first winner",
          lost.error?.observed?.revision === first.revision?.revision,
          lost.error,
        )
        const second = step(await a.send({ op: "claim", task: task(1), worker: "a" }))
        check("the ref advanced again", second.ok && second.claimed === true, second.error)
        const refreshed = step(
          await b.send({ op: "refresh", options: { target: lost.error?.observed?.revision } }),
        )
        check(
          "installs the newer verified revision and says so",
          refreshed.ok &&
            refreshed.refresh?.requestedRevision === first.revision?.revision &&
            refreshed.refresh?.revision === second.revision?.revision &&
            refreshed.refresh?.newerThanRequested === true,
          refreshed.refresh ?? refreshed.error,
        )
        const third = step(await a.send({ op: "claim", task: task(2), worker: "a" }))
        const rowsBefore = step(
          await b.send({ op: "query", sql: "SELECT id, status FROM tasks ORDER BY ord" }),
        ).rows
        const confirmedBefore = await refAt(
          cache("newer-b"),
          raStore(branch, cache("newer-b")).confirmedRevisionRef,
        )
        await control.arm("failFetch")
        const failed = step(await b.send({ op: "refresh" }))
        await control.disarm("failFetch")
        check("the refresh fails", failed.ok === false, failed.error)
        check(
          "the handle keeps the previous revision",
          failed.revision?.revision === second.revision?.revision,
          failed.revision,
        )
        const rowsAfter = step(
          await b.send({ op: "query", sql: "SELECT id, status FROM tasks ORDER BY ord" }),
        ).rows
        check("rows are unchanged", JSON.stringify(rowsAfter) === JSON.stringify(rowsBefore), null)
        const confirmedAfter = await refAt(
          cache("newer-b"),
          raStore(branch, cache("newer-b")).confirmedRevisionRef,
        )
        check(
          "cache's confirmed revision unchanged",
          confirmedAfter === confirmedBefore && confirmedAfter === second.revision?.revision,
          {
            confirmedAfter,
            confirmedBefore,
          },
        )
        const recovered = step(await b.send({ op: "refresh" }))
        check(
          "the next refresh installs the new tip",
          recovered.ok && recovered.refresh?.revision === third.revision?.revision,
          recovered.refresh ?? recovered.error,
        )
        attach({
          audit: await remoteAudit(branch, seed.sha),
          ...{ cache: await cacheAudit(cache("newer-b")) },
        })
      },
    )

    // 7. Cache-only opens run no network operation, also while the remote is unreachable.
    await gate(
      "cached-open-no-network",
      "freshness: cached opens the cache's confirmed revision with zero network operations, also while every fetch fails; a validating open then fails without changing it.",
      async ({ attach, check, step }) => {
        const branch = await freshRef("cached")
        const control = await faults("cached")
        const primer = await worker("cached-primer", {
          branch,
          cacheDir: cache("cached"),
          gitBinary: control.binary,
        })
        step(await primer.send({ op: "open" }))
        await control.arm("failFetch")
        const offline = await worker("cached-offline", {
          branch,
          cacheDir: cache("cached"),
          gitBinary: control.binary,
        })
        const opened = step(await offline.send({ freshness: "cached", op: "open" }))
        check(
          "cached open serves the confirmed revision",
          opened.ok && opened.revision?.revision === seed.sha,
          opened.revision ?? opened.error,
        )
        check("zero Git network operations", opened.git.network === 0, opened.git)
        const validating = await worker("cached-validate", {
          branch,
          cacheDir: cache("cached"),
          gitBinary: control.binary,
        })
        const failed = step(await validating.send({ op: "open" }))
        check("validating open fails while unreachable", failed.ok === false, failed.error)
        await control.disarm("failFetch")
        const ref = raStore(branch, cache("cached")).confirmedRevisionRef
        check(
          "confirmed revision unchanged",
          (await refAt(cache("cached"), ref)) === seed.sha,
          null,
        )
        attach({ cache: await cacheAudit(cache("cached")) })
      },
    )

    // 8. Conditional initialization on an absent ref, raced by two processes.
    await gate(
      "conditional-initialization",
      "Two independent processes open an absent ref with initialize: ifMissing. One create-only publication wins; the loser gets a typed conflict and installs nothing; reopening validates and serves the winner without writing; cached + ifMissing is refused before any Git operation.",
      async ({ attach, check, step }) => {
        const branch = branchName("gates", "init")
        const before = await remoteTip(branch)
        check(
          "ref absent before the run (REST and Git transport)",
          before.sha === null && (live ? before.rest === null : true),
          before,
        )
        const [one, two] = await Promise.all([
          worker("init-1", { branch, cacheDir: cache("init-1") }),
          worker("init-2", { branch, cacheDir: cache("init-2") }),
        ])
        const results = await Promise.all([
          one.send({ initialize: "ifMissing", op: "open" }),
          two.send({ initialize: "ifMissing", op: "open" }),
        ])
        for (const r of results) step(r)
        const winners = results.filter((r) => r.ok)
        const losers = results.filter((r) => !r.ok)
        check(
          "exactly one initialization",
          winners.length === 1 && losers.length === 1,
          results.map((r) => r.error ?? r.revision),
        )
        const tip = await remoteTip(branch)
        check(
          "winner serves the published root",
          winners[0]?.revision?.revision === tip.sha &&
            winners[0]?.revision?.initialization?.base === null,
          winners[0]?.revision,
        )
        check("winner: one push", winners[0]?.git.pushes === 1, winners[0]?.git)
        check(
          "loser: typed conflict on a create-only lease",
          losers[0]?.error?.name === "GitDbRevisionConflictError" &&
            losers[0]?.error?.expectedRevision === null,
          losers[0]?.error,
        )
        const loser = losers[0]?.worker === one.name ? one : two
        const reopened = step(await loser.send({ initialize: "ifMissing", op: "open" }))
        check(
          "loser reopens the winner without writing",
          reopened.ok && reopened.revision?.revision === tip.sha && reopened.git.pushes === 0,
          reopened,
        )
        const cachedInit = step(
          await loser.send({ freshness: "cached", initialize: "ifMissing", op: "open" }),
        )
        check(
          "cached + ifMissing refused with no Git process",
          cachedInit.ok === false &&
            cachedInit.error?.name === "ConfigError" &&
            cachedInit.git.local + cachedInit.git.network === 0,
          cachedInit,
        )
        const audit = await remoteAudit(branch, null)
        const files = (await auditGit(["ls-tree", "-r", "--name-only", audit.head]))
          .split("\n")
          .filter(Boolean)
        check(
          "one root commit holding only the manifest",
          audit.commits === 1 && files.length === 1 && files[0] === `${prefix}/manifest.json`,
          { audit, files },
        )
        ctx.evidence.refs[branch] = {
          createdAt: null,
          createdBy: "GitDB conditional initialization (create-only lease)",
        }
        attach({ audit: audit, ...{} })
      },
    )

    // 9. Restart-safe resolution of a push the remote accepted while the writer
    // was killed before it saw the acknowledgement.
    await gate(
      "restart-safe-resolution",
      "A writer process is killed (SIGKILL) right after the remote accepted its push. Independent processes on the same persistent cache see one pending attempt with the exact identity, serve the last confirmed revision without network, refuse writes and refreshes, settle it committed from the remote tip, idempotently, and never apply the logical write twice.",
      async ({ attach, check, step }) => {
        const branch = await freshRef("recovery")
        const control = await faults("recovery")
        const shared = cache("recovery")
        const victim = await worker("recovery-victim", {
          branch,
          cacheDir: shared,
          gitBinary: control.binary,
        })
        step(await victim.send({ op: "open" }))
        await control.arm("killAfterAcceptedPush")
        const killed = step(await victim.send({ op: "claim", task: task(0), worker: "victim" }))
        await control.disarm("killAfterAcceptedPush")
        const exit = await victim.exited
        check(
          "the writer was killed after its push was accepted",
          killed.exited === true && exit.signal === "SIGKILL",
          { exit, killed },
        )
        const tip = await remoteTip(branch)
        const audit1 = await remoteAudit(branch, seed.sha)
        check(
          "the remote holds exactly one new commit",
          audit1.commits === 1 && tip.sha === audit1.head,
          audit1,
        )
        const confirmedRef = raStore(branch, shared).confirmedRevisionRef
        check(
          "the cache did not confirm the candidate",
          (await refAt(shared, confirmedRef)) === seed.sha,
          null,
        )
        const observer = await worker("recovery-observer", { branch, cacheDir: shared })
        const pending = step(await observer.send({ op: "pending" }))
        check(
          "one pending attempt with the exact identity",
          pending.pending?.expectedRevision === seed.sha &&
            pending.pending?.candidateRevision === tip.sha &&
            pending.pending?.operation === "write" &&
            pending.pending?.target?.ref === `refs/heads/${branch}` &&
            /^[0-9a-f]{32}$/.test(pending.pending?.attemptId ?? "") &&
            pending.git.network === 0,
          pending.pending,
        )
        const commitMessage = await auditGit(["log", "-1", "--format=%B", tip.sha])
        check(
          "the candidate commit carries the attempt id",
          commitMessage.includes(`GitDB-Attempt: ${pending.pending?.attemptId}`),
          null,
        )
        const opened = step(await observer.send({ op: "open" }))
        check(
          "open serves the last confirmed revision without network",
          opened.ok && opened.revision?.revision === seed.sha && opened.git.network === 0,
          opened,
        )
        const refused = step(
          await observer.send({ op: "claim", task: task(1), worker: "observer" }),
        )
        check(
          "writes refused while pending, before any push",
          refused.error?.name === "GitDbPublicationPendingError" &&
            refused.error?.attemptId === pending.pending?.attemptId &&
            refused.git.pushes === 0,
          refused,
        )
        const refusedRefresh = step(await observer.send({ op: "refresh" }))
        check(
          "refresh refused while pending",
          refusedRefresh.error?.name === "GitDbPublicationPendingError" &&
            refusedRefresh.git.network === 0,
          refusedRefresh.error,
        )
        const resolver = await worker("recovery-resolver", { branch, cacheDir: shared })
        const resolved = step(
          await resolver.send({
            op: "resolve",
            options: { attemptId: pending.pending?.attemptId },
          }),
        )
        check(
          "settled committed from the remote tip, by exact identity",
          resolved.resolution?.status === "committed" &&
            ["remoteTip", "remoteAncestry"].includes(
              resolved.resolution?.evidence?.kind ?? resolved.resolution?.evidence,
            ) &&
            resolved.git.pushes === 0,
          resolved.resolution,
        )
        const again = step(
          await observer.send({
            op: "resolve",
            options: { attemptId: pending.pending?.attemptId, retry: true },
          }),
        )
        check(
          "repeated resolution (another process, retry requested) returns the identical outcome without pushing",
          JSON.stringify(again.resolution) === JSON.stringify(resolved.resolution) &&
            again.git.pushes === 0,
          again.resolution,
        )
        const none = step(await observer.send({ op: "resolve" }))
        check("nothing pending afterwards", none.resolution?.status === "none", none.resolution)
        check(
          "the cache confirmed exactly the candidate",
          (await refAt(shared, confirmedRef)) === tip.sha,
          null,
        )
        const refreshed = step(await observer.send({ op: "refresh" }))
        check(
          "refresh installs the landed candidate",
          refreshed.ok && refreshed.refresh?.revision === tip.sha,
          refreshed.refresh ?? refreshed.error,
        )
        const next = step(await observer.send({ op: "claim", task: task(1), worker: "observer" }))
        check(
          "the next write is an ordinary exact-base write",
          next.ok && next.claimed === true && next.git.pushes === 1,
          next,
        )
        const audit2 = await remoteAudit(branch, seed.sha)
        const state = await coldState(branch, "recovery")
        check(
          "the logical write landed exactly once",
          audit2.commits === 2 &&
            state.claims.filter((c) => c.task_id === task(0)).length === 1 &&
            state.claims.find((c) => c.task_id === task(0))?.worker === "victim",
          { audit2, claims: state.claims },
        )
        const local = await cacheAudit(shared)
        check(
          "no pending record left; settled records kept; no lock, index or violation",
          local.pending.length === 0 &&
            local.settled >= 1 &&
            local.violations === 0 &&
            local.lockFiles.length === 0 &&
            local.indexFiles.length === 0,
          local,
        )
        // The killed process could not delete its own candidate staging ref.
        // Documented: interrupted processes' staging refs are pruned after a
        // day; it points at the landed candidate, which is pinned anyway.
        check(
          "only the killed writer's candidate staging ref is left, at the landed candidate",
          local.staging.length <= 1 &&
            local.staging.every((entry) => entry.kind === "candidate" && entry.sha === tip.sha),
          local.staging,
        )
        attach({ audit: audit2, ...{ cache: local } })
      },
    )
  } finally {
    for (const w of workers) await w.stop().catch(() => {})
  }
  return { gates, passed: gates.filter((entry) => entry.passed).length, seed, total: gates.length }
}

async function refAt(cacheDir, ref) {
  return await recorder.paused(
    async () => (await git(cacheDir, ["rev-parse", "--verify", "-q", ref]).catch(() => "")) || null,
  )
}

// Temporary staging directories the native store creates in the OS temporary
// directory (temporary index files, fetch traces). Counted before and after a
// section to show nothing is left behind.
async function tempAudit() {
  const { tmpdir } = await import("node:os")
  const entries = await readdir(tmpdir()).catch(() => [])
  return {
    fetchTraces: entries.filter((name) => name.startsWith("gitdb-native-fetch-")).length,
    publishIndexes: entries.filter((name) => name.startsWith("gitdb-native-publish-")).length,
  }
}

// ---------------------------------------------------------------------------
// Synthetic coordination workload

async function runTasks() {
  const tasksNeeded = Math.max(...writerCounts) * samplePlan.tasksPerWriter
  const seed = await seedTasks(Math.max(tasksNeeded, numberEnv("GITDB_RA_SEED_TASKS", 32)))
  const scenarios = taskScenarios({
    sharedCache: true,
    tasksPerWriter: samplePlan.tasksPerWriter,
    writerCounts,
  }).filter((scenario) => scenarioFilter === null || scenarioFilter.has(scenario.key))
  if (scenarioFilter !== null && scenarios.length !== scenarioFilter.size) {
    throw new Error(`unknown --scenarios entries: ${[...scenarioFilter].join(",")}`)
  }
  const tempBefore = await tempAudit()
  const results = []
  for (const scenario of scenarios) {
    results.push(await runTaskScenario(scenario, seed))
    const summary = results.at(-1).summary
    log(
      `tasks ${scenario.key}: ${summary.verifiedConfirmedWrites} verified writes in ${Math.round(summary.elapsedMs)} ms (${summary.verifiedConfirmedWritesPerSecond?.toFixed(2)}/s), conflicts ${summary.conflicts}/${summary.attempts}, indeterminate ${summary.indeterminate}, healthy ${summary.healthy}`,
    )
    if (live) await sleep(samplePlan.paceMs)
  }
  return {
    definition: {
      cycle:
        "refresh -> read the lowest pending task -> conditional claim (UPDATE tasks + INSERT claims, one transaction) -> publish completion (UPDATE tasks + INSERT completions, one transaction)",
      conflictHandling:
        "typed conflict -> refresh({ target: observed }) on the same handle -> re-read the task -> re-evaluate -> an explicit new transaction or decline; GitDB never re-runs the callback",
      counting:
        "throughput counts only writes the worker saw confirmed AND the committed state contains (audit.verifiedConfirmed); a worker's own indeterminate writes are resolved by their exact attempt ID and candidate and reported separately; a refusal because another attempt is pending published nothing and is never attributed to the refused worker (ra-recovery.mjs)",
      schema: TASK_SCHEMA,
      snapshotPolicy: "store default for revision-aware handles (everyMutation)",
    },
    results,
    seed,
    temp: { after: await tempAudit(), before: tempBefore },
  }
}

async function runTaskScenario(scenario, seed) {
  const refs = []
  for (let index = 0; index < scenario.refs; index += 1) {
    const branch = branchName("tasks", `${scenario.key}/${index}`)
    await createRef(branch, seed.sha, seed.cacheDir)
    refs.push(branch)
  }
  const base = join(scratch, "tasks", scenario.key)
  await mkdir(base, { recursive: true })
  const goFile = join(base, "go")
  const sharedCache = join(base, "shared.git")
  const workers = []
  for (let index = 0; index < scenario.writers; index += 1) {
    const worker = workerName(index)
    const branch = scenario.layout === "sameRef" ? refs[0] : refs[index]
    const cacheDir = scenario.cache === "shared" ? sharedCache : join(base, `${worker}.git`)
    workers.push({
      branch,
      cacheDir,
      child: spawnJsonChild("task-worker.mjs", "GITDB_RA_TASK", {
        branch,
        cacheDir,
        goFile,
        identity: IDENTITY,
        limit: scenario.limit,
        prefix,
        remote: ctx.remoteUrl,
        timeoutMs: samplePlan.taskTimeoutMs,
        worker,
        ...(configuredGitBinary === undefined ? {} : { gitBinary: configuredGitBinary }),
      }),
      worker,
    })
  }
  const ready = []
  for (const entry of workers) {
    const line = await entry.child.waitFor(
      (event) => event.event === "ready" || event.event === "error" || event.exited === true,
      300_000,
    )
    ready.push(line)
    if (line.event !== "ready")
      throw new Error(
        `${entry.worker} did not open: ${JSON.stringify(line)} ${entry.child.stderr().slice(-500)}`,
      )
  }
  const startedAt = performance.now()
  await writeFile(goFile, "")
  const reports = []
  for (const entry of workers) {
    const line = await entry.child.waitFor(
      (event) => event.event === "report" || event.exited === true,
      samplePlan.taskTimeoutMs + 120_000,
    )
    if (line.event !== "report") {
      throw new Error(
        `${entry.worker} exited without a report (${JSON.stringify(line)}): ${JSON.stringify(entry.child.lines.slice(-3)).slice(0, 1500)} ${entry.child.stderr().slice(-800)}`,
      )
    }
    reports.push({ ...line.report, branch: entry.branch, worker: entry.worker })
  }
  const elapsedMs = performance.now() - startedAt
  for (const entry of workers) await entry.child.exited

  const audits = []
  for (const branch of refs) {
    const state = await coldState(branch, `tasks-${scenario.key}`)
    const reported = reports
      .filter((report) => report.branch === branch)
      .flatMap((report) => [
        ...report.confirmed,
        ...report.indeterminate.map((entry) => ({ ...entry, resolution: entry.resolution })),
      ])
    const audit = auditTasks({
      claims: state.claims,
      completions: state.completions,
      limit: scenario.limit,
      reported,
      tasks: state.tasks,
    })
    const remote = await remoteAudit(branch, seed.sha)
    const confirmedOnRef = reported.filter((entry) => entry.resolution === undefined).length
    const resolvedCommitted = reported.filter((entry) => entry.resolution === "committed").length
    audit.remote = {
      ...remote,
      commitsMatchConfirmedWrites: remote.commits === confirmedOnRef + resolvedCommitted,
      tipMatchesColdOpen: remote.head === state.revision?.revision,
    }
    if (!audit.remote.commitsMatchConfirmedWrites) {
      audit.problems.push(
        `remote gained ${remote.commits} commits for ${confirmedOnRef} confirmed + ${resolvedCommitted} resolved writes`,
      )
      audit.healthy = false
    }
    if (remote.merges !== 0) {
      audit.problems.push(`${remote.merges} merge commits`)
      audit.healthy = false
    }
    audits.push({ branch, ...audit })
  }
  const caches = {}
  for (const cacheDir of [...new Set(workers.map((entry) => entry.cacheDir))]) {
    caches[cacheDir.split("/").pop()] = await cacheAudit(cacheDir)
  }
  const cacheProblems = Object.entries(caches).filter(
    ([, local]) =>
      local.staging.length > 0 ||
      local.indexFiles.length > 0 ||
      local.lockFiles.length > 0 ||
      local.pending.length > 0,
  )
  const summary = summarizeScenario({ audits, elapsedMs, workers: reports })
  summary.cachesClean = cacheProblems.length === 0
  summary.healthy = summary.healthy && summary.cachesClean
  return {
    audits,
    caches,
    opens: ready.map((line) => ({ worker: line.worker, ...line.open })),
    reports,
    scenario,
    summary,
  }
}

// ---------------------------------------------------------------------------
// Matched Phase 1 profiles: sync (Phase 1), localFirst (Phase 2), remoteAuthoritative (Phase 3)

function storeFor(mode, branch, cacheDir, extra = {}) {
  const base = {
    branch,
    cacheDir,
    identity: IDENTITY,
    prefix,
    remote: ctx.remoteUrl,
    ...(configuredGitBinary === undefined ? {} : { gitBinary: configuredGitBinary }),
    ...extra,
  }
  if (mode === "sync") return new NativeGitPlaintextStore(base)
  if (mode === "localFirst") {
    return new NativeGitPlaintextStore({
      ...base,
      bootstrap: "remote",
      publication: "localFirst",
      synchronization: { mode: "manual" },
    })
  }
  return new NativeGitPlaintextStore({ ...base, publication: "remoteAuthoritative" })
}

// One timed open through GitDb.open, then the row count that proves the
// committed state is loaded (the #3 open definition), with its Git processes.
async function timedOpen({ makeStore, expectedRows, freshness }) {
  const store = makeStore()
  const mark = recorder.mark()
  const startedAt = performance.now()
  const db = await GitDb.open({
    snapshotPolicy: SNAPSHOT_POLICY,
    store,
    ...(freshness === undefined ? {} : { freshness }),
  })
  const openMs = performance.now() - startedAt
  const rows = await db.query("SELECT COUNT(*) AS n FROM items")
  const ms = performance.now() - startedAt
  const rowCount = Number(rows[0]?.n ?? 0)
  if (rowCount !== expectedRows)
    throw new Error(`open returned ${rowCount} rows, expected ${expectedRows}`)
  const events = recorder.since(mark)
  return {
    db,
    sample: {
      git: gitCounts(events),
      materialization: db.getRevision()?.materialization ?? null,
      ms,
      openMs,
      revision: db.getRevision()?.revision ?? null,
      rowCount,
    },
    store,
  }
}

async function coldChild(config) {
  const startedAt = performance.now()
  try {
    const { stdout } = await run(process.execPath, [join(here, "cold-open-child.mjs")], {
      cwd: repoRoot,
      env: { ...process.env, GITDB_RA_COLD: JSON.stringify(config) },
      maxBuffer: 64 * 1024 * 1024,
    })
    const parsed = JSON.parse(stdout.trim().split("\n").pop() ?? "{}")
    return { processMs: performance.now() - startedAt, ...parsed }
  } catch (error) {
    return { error: errorMessage(error), ok: false, processMs: performance.now() - startedAt }
  }
}

async function runProfile(profile) {
  const fixture = await ctx.fixtureFor(profile)
  const dir = join(scratch, "profiles", profile.id)
  await mkdir(dir, { recursive: true })
  const branches = {}
  for (const mode of MODES) {
    branches[mode] = branchName("profiles", `${profile.id}/${mode}`)
    await createRef(branches[mode], fixture.commitSha, fixture.directory)
  }
  const caches = {
    reader: Object.fromEntries(
      MODES.map((mode) => [mode, join(dir, `${mode === "localFirst" ? "lf" : mode}-reader.git`)]),
    ),
    writer: Object.fromEntries(
      MODES.map((mode) => [
        mode,
        mode === "localFirst" ? join(dir, "lf-reader.git") : join(dir, `${mode}-writer.git`),
      ]),
    ),
  }
  const expectedRows = profile.rows
  const out = Object.fromEntries(MODES.map((mode) => [mode, { mode }]))
  const writers = {}
  const pace = pacer()
  recorder.install()
  try {
    for (const mode of MODES) {
      const primed = await timedOpen({
        expectedRows,
        makeStore: () => storeFor(mode, branches[mode], caches.reader[mode]),
      })
      out[mode].prime = primed.sample
      log(`${profile.id} ${mode}: primed in ${Math.round(primed.sample.ms)} ms`)
    }

    // Cold open: a new Node process with an empty cache (full clone of the ref).
    const coldCount = profile.probe ? samplePlan.probeCold : samplePlan.cold
    for (const mode of MODES) out[mode].coldOpen = { samples: [] }
    for (let index = 0; index < coldCount; index += 1) {
      for (const mode of rotate(MODES, index)) {
        const sample = await coldChild({
          branch: branches[mode],
          cacheDir: join(dir, "cold", `${mode}-${index}.git`),
          expectedRows,
          gitBinary: configuredGitBinary,
          identity: IDENTITY,
          mode,
          prefix,
          remote: ctx.remoteUrl,
        })
        out[mode].coldOpen.samples.push(sample)
      }
    }

    // Warm reopen: a new store instance on the primed cache. sync fetches the
    // ref; localFirst opens its local committed ref; remoteAuthoritative
    // validates (one fetch into a private staging ref, append-only check).
    const warmCount = profile.probe ? samplePlan.probeWarm : samplePlan.warm
    for (const mode of MODES) out[mode].warmReopen = { samples: [] }
    out.remoteAuthoritative.cachedOpen = { samples: [] }
    for (let index = 0; index < warmCount; index += 1) {
      for (const mode of rotate(MODES, index)) {
        const { sample } = await timedOpen({
          expectedRows,
          makeStore: () => storeFor(mode, branches[mode], caches.reader[mode]),
        })
        out[mode].warmReopen.samples.push(sample)
      }
      const { sample } = await timedOpen({
        expectedRows,
        freshness: "cached",
        makeStore: () =>
          storeFor(
            "remoteAuthoritative",
            branches.remoteAuthoritative,
            caches.reader.remoteAuthoritative,
          ),
      })
      out.remoteAuthoritative.cachedOpen.samples.push(sample)
    }
    if (profile.probe) return finishProfile()

    // Refresh of an unchanged revision on a long-lived handle (Phase 3 only).
    const reader = await timedOpen({
      expectedRows,
      makeStore: () =>
        storeFor(
          "remoteAuthoritative",
          branches.remoteAuthoritative,
          caches.reader.remoteAuthoritative,
        ),
    })
    out.remoteAuthoritative.refreshUnchanged = { samples: [] }
    for (let index = 0; index < samplePlan.refresh; index += 1) {
      const mark = recorder.mark()
      const startedAt = performance.now()
      const result = await reader.db.refresh()
      out.remoteAuthoritative.refreshUnchanged.samples.push({
        git: gitCounts(recorder.since(mark)),
        kind: result.materialization.kind,
        ms: performance.now() - startedAt,
      })
    }

    // Writer handles on their own caches and hot queries.
    for (const mode of MODES) {
      const writer = await timedOpen({
        expectedRows,
        makeStore: () => storeFor(mode, branches[mode], caches.writer[mode]),
      })
      writers[mode] = { db: writer.db, expected: new Map(), store: writer.store }
      out[mode].writerOpen = writer.sample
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

    let revision = 3_000_000
    let offset = 0
    const writeOnce = async (mode, statements, sample) => {
      await pace(mode)
      const result = await measureWriteSample({
        db: writers[mode].db,
        expected: writers[mode].expected,
        recorder,
        sample,
        statements,
        storeCalls: [],
      })
      const sampleOut = {
        error: result.error,
        git: gitCounts(result.gitCommands ?? []),
        gitByCommand: result.git?.byCommand ?? null,
        ms: result.ms,
        mutations: result.mutations,
        sample,
        snapshotError: result.snapshotError,
      }
      if (result.error === null && mode === "localFirst") {
        const mark = recorder.mark()
        const flushStart = performance.now()
        const flushed = await writers[mode].store.flush()
        const flushMs = performance.now() - flushStart
        sampleOut.flush = {
          git: gitCounts(recorder.since(mark)),
          ms: flushMs,
          status: flushed.status,
        }
        sampleOut.timeToConfirmMs = flushed.status === "confirmed" ? result.ms + flushMs : null
      } else if (result.error === null) {
        sampleOut.timeToConfirmMs = result.ms
      }
      if (result.error === null) {
        const tip = await remoteTip(branches[mode])
        const local =
          mode === "localFirst"
            ? await recorder.paused(
                async () => (await writers[mode].store.readRevisions()).upstream,
              )
            : mode === "sync"
              ? await recorder.paused(
                  async () => (await writers[mode].store.readRevisions()).upstream,
                )
              : writers[mode].db.getRevision()?.revision
        sampleOut.verify = { matches: tip.sha === local, rest: tip.rest, sha: tip.sha }
        if (mode === "remoteAuthoritative")
          sampleOut.materialization = writers[mode].db.getRevision()?.materialization?.kind
      }
      return sampleOut
    }

    // First write on each handle, recorded separately: on a revision restored
    // from a visible snapshot, the Phase 3 handle rebuilds its schema-faithful
    // write basis from the journal once (documented in docs/API.md).
    {
      const statements = writeStatements({
        mutations: 1,
        offset,
        revision,
        rows: profile.rows,
        sample: 0,
      })
      revision += 1
      offset += 1
      for (const mode of MODES) out[mode].firstWrite = await writeOnce(mode, statements, 0)
    }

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
          const result = await writeOnce(mode, statements, sample)
          out[mode].writes.samples.push(result)
          log(
            `  ${profile.id} ${mode} write ${mutations}x#${sample}: ${fmt(result.ms)} ms (confirmed ${fmt(result.timeToConfirmMs)})${result.error ? ` ${result.error}` : ""}`,
          )
        }
      }
      offset += count * mutations
    }

    // Reader catching up with one advance: Phase 1 reopens (fetch), Phase 3
    // refreshes the existing handle (one fetch, incremental replay).
    out.sync.advance = { samples: [] }
    out.remoteAuthoritative.advance = { samples: [] }
    for (let index = 0; index < samplePlan.advance; index += 1) {
      const statements = writeStatements({
        mutations: 1,
        offset,
        revision,
        rows: profile.rows,
        sample: 0,
      })
      revision += 1
      offset += 1
      for (const mode of ["sync", "remoteAuthoritative"]) {
        const write = await writeOnce(mode, statements, index)
        let read
        if (mode === "sync") {
          read = (
            await timedOpen({
              expectedRows,
              makeStore: () => storeFor("sync", branches.sync, caches.reader.sync),
            })
          ).sample
          read.kind = "reopen"
        } else {
          const mark = recorder.mark()
          const startedAt = performance.now()
          const result = await reader.db.refresh()
          read = {
            git: gitCounts(recorder.since(mark)),
            kind: result.materialization.kind,
            ms: performance.now() - startedAt,
            replayedMutations: result.materialization.replayedMutations ?? null,
            revision: result.revision,
          }
        }
        const db = mode === "sync" ? null : reader.db
        const seen =
          db === null
            ? null
            : (await db.query(`SELECT revision FROM items WHERE id = '${statements[0].id}'`))[0]
                ?.revision
        out[mode].advance.samples.push({
          fresh: db === null ? null : seen === statements[0].revision,
          read,
          write,
        })
      }
    }

    // Burst: back-to-back single-row transactions, then until confirmed upstream.
    for (const mode of MODES) {
      await pace(mode)
      const before = (await remoteTip(branches[mode])).sha
      const mark = recorder.mark()
      const acks = []
      let error = null
      const startedAt = performance.now()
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
          await writers[mode].db.execute(statement.sql)
          writers[mode].expected.set(statement.id, statement.revision)
        } catch (caught) {
          error = errorMessage(caught)
          break
        }
        acks.push(performance.now() - writeStart)
      }
      const acknowledgedMs = performance.now() - startedAt
      let flush = null
      if (mode === "localFirst" && error === null) {
        const flushStart = performance.now()
        const flushed = await writers[mode].store.flush()
        flush = { ms: performance.now() - flushStart, status: flushed.status }
      }
      const elapsedMs = performance.now() - startedAt
      const git = gitCounts(recorder.since(mark))
      const audit = await remoteAudit(branches[mode], before)
      out[mode].burst = {
        acknowledgedMs,
        acks: stats(acks),
        audit,
        elapsedMs,
        error,
        flush,
        git,
        transactions: acks.length,
        transactionsPerSecond: throughput(acks.length, elapsedMs),
      }
      log(
        `  ${profile.id} ${mode} burst x${acks.length}: ${fmt(elapsedMs)} ms to confirmation, ${git.pushes} pushes`,
      )
    }
    revision += samplePlan.burst
    offset += samplePlan.burst
  } finally {
    recorder.uninstall()
  }
  return await finishProfile(true)

  async function finishProfile(wrote = false) {
    recorder.uninstall()
    if (wrote) {
      for (const mode of MODES) {
        try {
          const verifier = await timedOpen({
            expectedRows,
            makeStore: () => storeFor("sync", branches[mode], join(dir, `verify-${mode}.git`)),
          })
          out[mode].postRun = {
            audit: await remoteAudit(branches[mode], fixture.commitSha),
            tip: await remoteTip(branches[mode]),
            verification: await verifyCommittedState({
              db: verifier.db,
              expected: writers[mode].expected,
            }),
          }
        } catch (error) {
          out[mode].postRun = { error: errorMessage(error) }
        }
      }
    }
    return {
      branches,
      equality: {
        fixture: fixture.source,
        fixtureCommit: fixture.commitSha,
        gitEnvironment:
          "one Git environment for every mode (scripts/compare/native-env.mjs) and the same git binary",
        history: { commits: fixture.commitCount, manifestSequence: fixture.manifestSequence },
        pageSizeBytes: "store default (4 MiB) in every mode",
        snapshotPolicy: SNAPSHOT_POLICY,
        writeStatements:
          "identical UPDATE statements and revisions per sample index in every mode; order rotated",
      },
      fixture: { ...fixture, directory: undefined },
      hotQueryDefinitions: HOT_QUERIES.map((query) => ({
        key: query.key,
        sql: query.sql(profile.rows),
      })),
      modes: out,
      profile,
    }
  }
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

// ---------------------------------------------------------------------------
// Replay open on journal-only inputs (#7 workload, #13 review)

// The #3 commit plan of `profile` (one commit per mutation, as the #3
// fixture), written without any visible snapshot, verified journal-only in
// every commit of its history.
async function journalOnlyFixture(profile) {
  const directory = join(scratch, `replay-fixture-${profile.id}`)
  const seeded = await recorder.paused(
    async () => await seedFixture({ directory, profile, snapshotPolicy: REPLAY_SEED_POLICY }),
  )
  const journalPath = (path) =>
    path === `${prefix}/manifest.json` || /^[^/]+\/[^/]+\/log\/\d+\.json$/.test(path)
  const tip = (await git(directory, ["ls-tree", "-r", "--name-only", seeded.commitSha]))
    .split("\n")
    .filter(Boolean)
  const touched = [
    ...new Set(
      (await git(directory, ["log", "--name-only", "--format=", seeded.commitSha]))
        .split("\n")
        .filter(Boolean),
    ),
  ]
  const segments = tip.filter((path) => path.startsWith(`${prefix}/log/`)).length
  const foreign = [...tip, ...touched].filter((path) => !journalPath(path))
  const manifest = JSON.parse(
    await git(directory, ["show", `${seeded.commitSha}:${prefix}/manifest.json`]),
  )
  if (
    foreign.length > 0 ||
    segments !== profile.commits ||
    seeded.commitCount !== profile.commits ||
    manifest.sequence !== profile.commits
  ) {
    throw new Error(
      `${profile.id}: journal-only fixture is not snapshot-free or does not match the plan (${foreign.slice(0, 3).join(", ")}; ${segments} segments)`,
    )
  }
  return {
    ...seeded,
    directory,
    journalSegments: segments,
    manifestSequence: manifest.sequence,
    pathsInHistory: touched.length,
    snapshotFree: true,
    source: "#3 commit plan, never-snapshot seed policy (as #23), one commit per mutation",
    tree: await git(directory, ["rev-parse", `${seeded.commitSha}^{tree}`]),
  }
}

async function replayOpenSample({ mode, branch, cacheDir, expectedRows, freshness }) {
  const store = storeFor(mode, branch, cacheDir)
  const mark = recorder.mark()
  const startedAt = performance.now()
  const db = await GitDb.open({
    snapshotPolicy: SNAPSHOT_POLICY,
    store,
    ...(freshness === undefined ? {} : { freshness }),
  })
  const openMs = performance.now() - startedAt
  const rows = await db.query("SELECT COUNT(*) AS n FROM items")
  const ms = performance.now() - startedAt
  const events = recorder.since(mark)
  const rowCount = Number(rows[0]?.n ?? 0)
  if (rowCount !== expectedRows) {
    throw new Error(`${mode} replay open returned ${rowCount} rows, expected ${expectedRows}`)
  }
  const byCommand = {}
  for (const event of events) byCommand[event.command] = (byCommand[event.command] ?? 0) + 1
  const revision = db.getRevision?.() ?? null
  return {
    db,
    sample: {
      git: gitCounts(events),
      gitByCommand: byCommand,
      // Phase 3 only: how the state was materialized (journal replay vs snapshot).
      materialization: revision?.materialization ?? null,
      ms,
      openMs,
      revision: revision?.revision ?? null,
      rowCount,
    },
  }
}

async function stateDigest(db) {
  const rows = await db.query("SELECT * FROM items ORDER BY id")
  return {
    rows: rows.length,
    sha256: createHash("sha256").update(JSON.stringify(rows)).digest("hex"),
  }
}

async function runReplay(profiles) {
  const results = []
  for (const profile of profiles) {
    const fixture = await journalOnlyFixture(profile)
    const dir = join(scratch, "replay", profile.id)
    await mkdir(dir, { recursive: true })
    const branches = {}
    const caches = {}
    for (const mode of REPLAY_MODES) {
      branches[mode] = branchName("replay", `${profile.id}/${mode}`)
      await createRef(branches[mode], fixture.commitSha, fixture.directory)
      caches[mode] = join(dir, `${mode}-reader.git`)
    }
    const count = profile.commits >= 1000 ? samplePlan.replayLong : samplePlan.replay
    const out = Object.fromEntries(
      REPLAY_MODES.map((mode) => [mode, { cachedOpen: { samples: [] }, mode, samples: [] }]),
    )
    const digests = {}
    const pace = pacer()
    recorder.install()
    try {
      // Prime each reader cache once (the cold fetch is not a sample), as #7.
      for (const mode of REPLAY_MODES) {
        const primed = await replayOpenSample({
          branch: branches[mode],
          cacheDir: caches[mode],
          expectedRows: profile.rows,
          mode,
        })
        out[mode].prime = primed.sample
        digests[mode] = await recorder.paused(async () => await stateDigest(primed.db))
      }
      for (let index = 0; index < count; index += 1) {
        for (const mode of rotate(REPLAY_MODES, index)) {
          await pace(`replay-${mode}`)
          const { sample } = await replayOpenSample({
            branch: branches[mode],
            cacheDir: caches[mode],
            expectedRows: profile.rows,
            mode,
          })
          out[mode].samples.push(sample)
        }
        // Phase 3 cache-only open of the same confirmed revision: no network.
        const cached = await replayOpenSample({
          branch: branches.remoteAuthoritative,
          cacheDir: caches.remoteAuthoritative,
          expectedRows: profile.rows,
          freshness: "cached",
          mode: "remoteAuthoritative",
        })
        out.remoteAuthoritative.cachedOpen.samples.push(cached.sample)
      }
    } finally {
      recorder.uninstall()
    }
    // Audit: both sides opened the same fixture revision and the same rows by
    // replaying the whole journal, and no open wrote to its ref.
    const tips = {}
    for (const mode of REPLAY_MODES) tips[mode] = await remoteTip(branches[mode])
    const phase3 = [
      out.remoteAuthoritative.prime,
      ...out.remoteAuthoritative.samples,
      ...out.remoteAuthoritative.cachedOpen.samples,
    ]
    const checks = [
      {
        name: "every sample opened the fixture commit",
        ok: REPLAY_MODES.every((mode) =>
          [out[mode].prime, ...out[mode].samples].every(
            (sample) => mode === "sync" || sample.revision === fixture.commitSha,
          ),
        ),
      },
      {
        name: "same rows on both sides (sha256 of SELECT * ORDER BY id)",
        ok: digests.sync.sha256 === digests.remoteAuthoritative.sha256,
      },
      {
        name: "no open changed its ref (still the snapshot-free fixture commit)",
        ok: REPLAY_MODES.every(
          (mode) =>
            tips[mode].sha === fixture.commitSha &&
            (!live || tips[mode].rest === fixture.commitSha),
        ),
      },
      {
        name: "Phase 3 replayed the whole journal, no visible snapshot",
        ok: phase3.every(
          (sample) =>
            sample.materialization?.kind === "full" &&
            sample.materialization?.source !== "visibleSnapshot" &&
            sample.materialization?.replayedMutations === profile.commits &&
            sample.materialization?.checkpoint === undefined,
        ),
      },
      {
        name: "Phase 3 cache-only opens ran no network process",
        ok: out.remoteAuthoritative.cachedOpen.samples.every((sample) => sample.git.network === 0),
      },
      {
        name: "warm opens ran exactly one fetch and no push",
        ok: REPLAY_MODES.every((mode) =>
          out[mode].samples.every(
            (sample) =>
              sample.git.fetches === 1 && sample.git.pushes === 0 && sample.git.network === 1,
          ),
        ),
      },
    ]
    for (const mode of REPLAY_MODES) {
      out[mode].summary = {
        local: stats(out[mode].samples.map((sample) => sample.git.local)),
        ms: stats(out[mode].samples.map((sample) => sample.ms)),
        network: stats(out[mode].samples.map((sample) => sample.git.network)),
        networkMs: stats(out[mode].samples.map((sample) => sample.git.networkMs)),
        n: out[mode].samples.length,
      }
    }
    out.remoteAuthoritative.cachedOpen.summary = {
      local: stats(out.remoteAuthoritative.cachedOpen.samples.map((sample) => sample.git.local)),
      ms: stats(out.remoteAuthoritative.cachedOpen.samples.map((sample) => sample.ms)),
      n: out.remoteAuthoritative.cachedOpen.samples.length,
      network: stats(
        out.remoteAuthoritative.cachedOpen.samples.map((sample) => sample.git.network),
      ),
    }
    const result = {
      audit: { checks, digests, passed: checks.every((check) => check.ok), tips },
      branches,
      definition: {
        method:
          "#7 replay open (warm reader cache primed once, a new store per sample, GitDb.open then COUNT(*)), on refs whose every commit holds only the journal and manifest, so no store method is intercepted",
        order: "modes rotated per sample; Phase 3 cache-only open after each pair",
        snapshotPolicy: { open: SNAPSHOT_POLICY, seed: REPLAY_SEED_POLICY },
      },
      fixture: { ...fixture, directory: undefined },
      modes: out,
      profile,
    }
    results.push(result)
    log(
      `replay ${profile.id}: sync ${fmt(out.sync.summary.ms.median)} / Phase 3 ${fmt(out.remoteAuthoritative.summary.ms.median)} / cached ${fmt(out.remoteAuthoritative.cachedOpen.summary.ms.median)} ms (n=${count}); audit ${result.audit.passed}`,
    )
    if (!result.audit.passed) throw new Error(`replay ${profile.id} audit failed`)
  }
  return { modes: REPLAY_MODES, results }
}

// ---------------------------------------------------------------------------
// Plumbing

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
  // The reviewed Phase 3 base; evidence from later production code records
  // its own production revision and `productionCodeMatchesBase: false`.
  const productionBase = "023844b449d006cc2bbfdeb98ae984c13b526d5e"
  const productionRevision = (
    await run("git", ["log", "-1", "--format=%H", "--", "src", "pnpm-lock.yaml", "tsconfig.json"], {
      cwd: repoRoot,
    })
  ).stdout.trim()
  const productionMatchesBase = await run(
    "git",
    ["diff", "--quiet", productionBase, "--", "src", "pnpm-lock.yaml", "tsconfig.json"],
    { cwd: repoRoot },
  ).then(
    () => true,
    () => false,
  )
  const versionOf = async (binary) => (await run(binary, ["--version"])).stdout.trim()
  return {
    arch: arch(),
    cpu: cpus()[0]?.model ?? "unknown",
    cpuCount: cpus().length,
    git: await versionOf("git"),
    gitExecPath: await versionOf(execPathGit),
    gitHead,
    node: process.version,
    platform: platform(),
    productionBase,
    productionCodeCleanAtHead: productionClean,
    productionCodeMatchesBase: productionMatchesBase,
    productionRevision,
    release: release(),
    totalMemoryGiB: Math.round(totalmem() / 2 ** 30),
  }
}

function commandLine() {
  return [
    "node",
    "scripts/revision-aware/run-revision-aware.mjs",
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
  process.stderr.write(`[revision-aware] ${message}\n`)
}
