// An independent worker process for the Phase 3 gates (#13). It holds one
// remote-authoritative handle (or none) and executes commands the harness
// sends as JSON lines on stdin, answering each with one JSON line on stdout.
// Every answer carries the Git processes the command started (subcommand,
// exit code, duration; never arguments or environment).
//
// Commands: open, query, execute, claim, refresh, revision, pending, resolve, exit.
// Configuration (no credentials) comes in GITDB_RA_WORKER; a live token, when
// needed, only through the inherited GITDB_GITHUB_TOKEN of the credential helper.

import { performance } from "node:perf_hooks"
import { createInterface } from "node:readline"
import { GitDb, NativeGitPlaintextStore } from "../../dist/src/index.js"
import { GitSpawnRecorder } from "../compare/git-recorder.mjs"
import { gitCounts, serializeError, TASK_SQL } from "./ra-stats.mjs"

const config = JSON.parse(process.env.GITDB_RA_WORKER ?? "{}")
const recorder = await GitSpawnRecorder.create()
recorder.install()

let store = null
let db = null
let callbacks = 0

const makeStore = (overrides = {}) =>
  new NativeGitPlaintextStore({
    branch: overrides.branch ?? config.branch,
    cacheDir: overrides.cacheDir ?? config.cacheDir,
    identity: config.identity,
    prefix: config.prefix,
    publication: "remoteAuthoritative",
    remote: config.remote,
    ...((overrides.gitBinary ?? config.gitBinary)
      ? { gitBinary: overrides.gitBinary ?? config.gitBinary }
      : {}),
  })

const revisionOf = () => {
  const revision = db?.getRevision()
  if (revision === undefined) return null
  return {
    materialization: revision.materialization,
    revision: revision.revision,
    sequence: revision.sequence,
    ...(revision.initialization === undefined ? {} : { initialization: revision.initialization }),
  }
}

async function handle(command) {
  switch (command.op) {
    case "open": {
      store = makeStore(command)
      db = await GitDb.open({
        store,
        ...(command.freshness ? { freshness: command.freshness } : {}),
        ...(command.initialize ? { initialize: command.initialize } : {}),
        ...(command.snapshotPolicy ? { snapshotPolicy: command.snapshotPolicy } : {}),
      })
      return { revision: revisionOf() }
    }
    case "query":
      return { rows: await db.query(command.sql), revision: revisionOf() }
    case "execute": {
      const before = revisionOf()
      await db.transaction(async (tx) => {
        for (const sql of command.statements) await tx.execute(sql)
      })
      return { before, revision: revisionOf() }
    }
    case "claim": {
      // A conditional claim: re-read inside the transaction, claim only if pending.
      const before = revisionOf()
      const claimed = await db.transaction(async (tx) => {
        callbacks += 1
        const [task] = (await tx.execute(TASK_SQL(command.task))).rows
        if (task?.status !== "pending") return false
        await tx.execute(
          `UPDATE tasks SET status = 'claimed', claimed_by = '${command.worker}' WHERE id = '${command.task}' AND status = 'pending'`,
        )
        await tx.execute(
          `INSERT INTO claims (task_id, worker) VALUES ('${command.task}', '${command.worker}')`,
        )
        return true
      })
      return { before, callbacks, claimed, revision: revisionOf() }
    }
    case "refresh": {
      const before = revisionOf()
      const result = await db.refresh(command.options ?? {})
      return { before, refresh: result, revision: revisionOf() }
    }
    case "revision":
      return { callbacks, revision: revisionOf() }
    case "pending":
      return { pending: await (store ?? makeStore(command)).readPendingPublication() }
    case "resolve":
      return {
        resolution: await (store ?? makeStore(command)).resolvePendingPublication(
          command.options ?? {},
        ),
      }
    case "exit":
      return { bye: true }
    default:
      throw new Error(`unknown op ${command.op}`)
  }
}

const lines = createInterface({ input: process.stdin })
process.stdout.write(`${JSON.stringify({ ready: true })}\n`)
for await (const line of lines) {
  if (line.trim() === "") continue
  const command = JSON.parse(line)
  const mark = recorder.mark()
  const startedAt = performance.now()
  let answer
  try {
    answer = { ok: true, ...(await handle(command)) }
  } catch (error) {
    answer = { error: serializeError(error), ok: false, revision: revisionOf() }
  }
  const events = recorder.since(mark)
  answer.ms = performance.now() - startedAt
  answer.git = gitCounts(events)
  answer.gitCommands = events.map((event) => ({
    command: event.command,
    exitCode: event.exitCode,
    ms: event.ms,
  }))
  process.stdout.write(`${JSON.stringify({ id: command.id, ...answer })}\n`)
  if (command.op === "exit") break
}
recorder.uninstall()
process.stdout.write("", () => process.exit(0))
