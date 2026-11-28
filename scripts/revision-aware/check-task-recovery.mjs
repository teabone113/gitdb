// End-to-end check of the coordination workload's outcome attribution (#13
// review), hermetic: the real `task-worker.mjs` processes on a temporary bare
// remote over file://, with faults injected by per-worker `gitBinary`
// wrappers. No network remote or credentials.
//
//   corepack pnpm build && node scripts/revision-aware/check-task-recovery.mjs [--out <file.json>]
//
// A. Own lost acknowledgement: the worker's first push really lands, then its
//    Git exits 128 as if the connection dropped. The worker must report one
//    indeterminate write, resolve exactly its own attempt (by ID and
//    candidate) as committed, count it outside the confirmed throughput, and
//    the committed state must hold exactly one claim and completion per task.
// B. Another process's pending attempt on a shared cache: w00's push is held
//    after its attempt was durably recorded; w01 then starts on the same cache
//    and is refused with GitDbPublicationPendingError naming w00's attempt.
//    w01 may help resolve it but must never count it as its own write.
import { execFile, spawn } from "node:child_process"
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { GitDb, NativeGitPlaintextStore } from "../../dist/src/index.js"
import { writeJson } from "../benchmark-utils.mjs"
import { auditTasks, redactPaths, TASK_SCHEMA, taskSeedStatements } from "./ra-stats.mjs"

const run = promisify(execFile)
const here = fileURLToPath(new URL(".", import.meta.url))
const repoRoot = resolve(here, "..", "..")
const args = {}
for (let index = 2; index < process.argv.length; index += 2) {
  args[process.argv[index].replace(/^--/, "")] = process.argv[index + 1]
}
const IDENTITY = { email: "gitdb-revision-aware@example.invalid", name: "gitdb-revision-aware" }
const PREFIX = "gitdb/v1"

Object.assign(process.env, {
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_KEY_0: "gc.auto",
  GIT_CONFIG_KEY_1: "maintenance.auto",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_VALUE_0: "0",
  GIT_CONFIG_VALUE_1: "false",
  GIT_TERMINAL_PROMPT: "0",
})

const root = await mkdtemp(join(tmpdir(), "gitdb-task-recovery-"))
const realGit = `${(await run("git", ["--exec-path"])).stdout.trim()}/git`

/** A wrapper whose push faults are armed by marker files in `dir`. */
async function wrapper(dir) {
  await mkdir(dir, { recursive: true })
  const binary = join(dir, "git")
  await writeFile(
    binary,
    [
      "#!/bin/sh",
      'case " $* " in *" push "*) ispush=1 ;; *) ispush=0 ;; esac',
      // holdPush: signal `held`, then wait until the marker is removed.
      `if [ "$ispush" = 1 ] && [ -e '${dir}/holdPush' ]; then : > '${dir}/held'; while [ -e '${dir}/holdPush' ]; do sleep 0.05; done; fi`,
      `'${realGit}' "$@"`,
      "status=$?",
      // lostAck: the push really ran; report a dropped connection, once.
      `if [ "$ispush" = 1 ] && [ "$status" = 0 ] && [ -e '${dir}/lostAck' ]; then rm -f '${dir}/lostAck'; echo 'fatal: the remote end hung up unexpectedly' >&2; exit 128; fi`,
      'exit "$status"',
      "",
    ].join("\n"),
  )
  await chmod(binary, 0o755)
  return {
    arm: async (fault) => await writeFile(join(dir, fault), ""),
    binary,
    disarm: async (fault) => await rm(join(dir, fault), { force: true }),
    held: async () =>
      await access(join(dir, "held")).then(
        () => true,
        () => false,
      ),
  }
}

async function seededRemote(name, tasks) {
  const remoteDir = join(root, `${name}.git`)
  await run(realGit, ["init", "--bare", "--quiet", remoteDir])
  const remote = `file://${remoteDir}`
  const store = new NativeGitPlaintextStore({
    cacheDir: join(root, `${name}-seed.git`),
    identity: IDENTITY,
    publication: "remoteAuthoritative",
    remote,
  })
  const db = await GitDb.open({ initialize: "ifMissing", store })
  for (const sql of TASK_SCHEMA) await db.execute(sql)
  for (const sql of taskSeedStatements(tasks)) await db.execute(sql)
  return remote
}

function worker(config) {
  const child = spawn(process.execPath, [join(here, "task-worker.mjs")], {
    cwd: repoRoot,
    env: { ...process.env, GITDB_RA_TASK: JSON.stringify(config) },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (chunk) => {
    stdout += chunk
  })
  child.stderr.on("data", (chunk) => {
    stderr += chunk
  })
  const exited = new Promise((done) => child.on("close", (code) => done(code)))
  const events = () =>
    stdout
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line))
  return {
    events,
    report: async () => {
      const code = await exited
      const report = events().find((event) => event.event === "report")?.report
      if (report === undefined) throw new Error(`${config.worker} exited ${code}: ${stderr}`)
      return report
    },
  }
}

async function committed(remote, label) {
  const db = await GitDb.open({
    store: new NativeGitPlaintextStore({
      cacheDir: join(root, `audit-${label}.git`),
      publication: "remoteAuthoritative",
      remote,
    }),
  })
  return {
    claims: await db.query("SELECT task_id, worker FROM claims"),
    completions: await db.query("SELECT task_id, worker FROM completions"),
    tasks: await db.query("SELECT * FROM tasks ORDER BY ord"),
  }
}

const reportedOf = (reports) =>
  reports.flatMap((report) => [...report.confirmed, ...report.indeterminate])

const waitUntil = async (condition, ms = 60_000) => {
  const deadline = Date.now() + ms
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("timed out")
    await new Promise((done) => setTimeout(done, 20))
  }
}

const checks = []
const check = (scenario, name, ok, detail) => checks.push({ detail, name, ok, scenario })
const evidence = { checks, scenarios: {} }
try {
  // A. Own lost acknowledgement.
  {
    const remote = await seededRemote("a", 1)
    const git = await wrapper(join(root, "git-a"))
    await git.arm("lostAck")
    const goFile = join(root, "go-a")
    await writeFile(goFile, "")
    const w = worker({
      branch: "main",
      cacheDir: join(root, "a-w00.git"),
      gitBinary: git.binary,
      goFile,
      identity: IDENTITY,
      limit: 1,
      prefix: PREFIX,
      remote,
      worker: "w00",
    })
    const report = await w.report()
    const state = await committed(remote, "a")
    const audit = auditTasks({ ...state, limit: 1, reported: reportedOf([report]) })
    const own = report.indeterminate[0]
    const trailer = (
      await run(realGit, [
        "--git-dir",
        join(root, "a-w00.git"),
        "show",
        "-s",
        "--format=%(trailers:key=GitDB-Attempt,valueonly)",
        own?.candidate ?? "HEAD",
      ]).catch(() => ({ stdout: "" }))
    ).stdout.trim()
    check(
      "A",
      "one indeterminate attempt, its own",
      report.attempts.filter((a) => a.outcome === "indeterminate").length === 1 &&
        report.indeterminate.length === 1,
      report.attempts.map((a) => a.outcome),
    )
    check(
      "A",
      "resolved committed by its own attempt ID and candidate",
      own?.resolution === "committed" &&
        /^[0-9a-f]{32}$/.test(own?.attemptId ?? "") &&
        own.attemptId === trailer,
      own,
    )
    check(
      "A",
      "the resolution never retried a push",
      (own?.resolutions ?? []).length >= 1 && own.git.pushes === 0,
      own?.git,
    )
    check(
      "A",
      "the claim counts outside confirmed writes",
      report.confirmed.every((write) => !(write.kind === own?.kind && write.task === own?.task)),
      report.confirmed,
    )
    check(
      "A",
      "one callback per attempt",
      report.attempts.every((a) => a.callbacks === 1) &&
        report.callbacks === report.attempts.length,
      report.attempts.map((a) => a.callbacks),
    )
    check(
      "A",
      "committed state healthy, the resolved write verified",
      audit.healthy && audit.verifiedResolvedCommitted === 1 && audit.exactlyOneClaim === 1,
      audit,
    )
    evidence.scenarios.A = { audit, report }
  }

  // B. Another process's pending attempt on a shared cache.
  {
    const remote = await seededRemote("b", 2)
    const holding = await wrapper(join(root, "git-b0"))
    const plain = await wrapper(join(root, "git-b1"))
    const cacheDir = join(root, "b-shared.git")
    const goFile = join(root, "go-b")
    await holding.arm("holdPush")
    await writeFile(goFile, "")
    const base = {
      branch: "main",
      cacheDir,
      goFile,
      identity: IDENTITY,
      limit: 2,
      prefix: PREFIX,
      remote,
    }
    const w0 = worker({ ...base, gitBinary: holding.binary, worker: "w00" })
    await waitUntil(holding.held)
    const w1 = worker({ ...base, gitBinary: plain.binary, worker: "w01" })
    // w01 refreshes (or writes) while w00's recorded attempt is pending.
    await waitUntil(async () => w1.events().some((event) => event.event === "ready"))
    await new Promise((done) => setTimeout(done, 1500))
    await holding.disarm("holdPush")
    const [r0, r1] = [await w0.report(), await w1.report()]
    const state = await committed(remote, "b")
    const audit = auditTasks({ ...state, limit: 2, reported: reportedOf([r0, r1]) })
    const foreign = r1.foreignPending
    check(
      "B",
      "w01 was refused while w00's attempt was pending",
      foreign.length >= 1,
      r1.errors.map((e) => e.at),
    )
    check(
      "B",
      "the pending attempt it resolved was not its own and is not attributed",
      foreign.every((entry) => entry.own === false && entry.kind === undefined) &&
        r1.indeterminate.length === 0,
      foreign,
    )
    check(
      "B",
      "w00's write is w00's (confirmed to w00)",
      r0.confirmed.length >= 1 && r0.indeterminate.length === 0,
      r0.confirmed,
    )
    check(
      "B",
      "committed state healthy: one claim and one completion per task",
      audit.healthy && audit.exactlyOneClaim === 2,
      audit,
    )
    evidence.scenarios.B = { audit, reports: { w00: r0, w01: r1 } }
  }
} finally {
  evidence.passed = checks.every((entry) => entry.ok)
  evidence.gitHead = (await run("git", ["rev-parse", "HEAD"], { cwd: repoRoot })).stdout.trim()
  evidence.git = (await run(realGit, ["--version"])).stdout.trim()
  for (const entry of checks)
    process.stdout.write(`${entry.ok ? "ok  " : "FAIL"} ${entry.scenario}: ${entry.name}\n`)
  if (args.out !== undefined) {
    await writeJson(
      resolve(args.out),
      redactPaths(evidence, [
        [root, "<tmp>"],
        [repoRoot, "<repo>"],
        [realGit, "<git>"],
      ]),
    )
  }
  await rm(root, { force: true, recursive: true })
}
process.exitCode = evidence.passed ? 0 : 1
