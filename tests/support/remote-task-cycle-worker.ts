/**
 * Child process for the multi-writer coordination cycle (#13): one
 * remote-authoritative handle runs refresh -> read the lowest pending task ->
 * conditional claim -> publish completion until no task is pending. On a typed
 * conflict it refreshes the same handle to the observed revision, re-reads and
 * re-evaluates; a retry is always a new, explicit transaction. Every attempt
 * is one JSON line on stdout (with the Git network calls the `gitBinary`
 * wrapper logged during it); the last line is the report.
 *
 * Usage: node <flags> remote-task-cycle-worker.ts <cacheDir> <remote> <gitBinary> <worker> <goFile> <callLog>
 */
import { access, readFile } from "node:fs/promises"
import {
  GitDb,
  GitDbPublicationPendingError,
  GitDbRevisionConflictError,
  NativeGitPlaintextStore,
} from "../../src/index.js"

const [cacheDir, remote, gitBinary, worker, goFile, callLog] = process.argv.slice(2)
if (
  cacheDir === undefined ||
  remote === undefined ||
  gitBinary === undefined ||
  worker === undefined ||
  goFile === undefined ||
  callLog === undefined
) {
  throw new Error(
    "usage: remote-task-cycle-worker <cacheDir> <remote> <gitBinary> <worker> <goFile> <callLog>",
  )
}
const report = (event: Record<string, unknown>) => {
  process.stdout.write(`${JSON.stringify({ worker, ...event })}\n`)
}
/** Network Git calls of this process so far (the wrapper logs every call with its pid). */
const network = async (): Promise<string[]> =>
  (await readFile(callLog, "utf8"))
    .split("\n")
    .filter((line) => line.startsWith(`${process.pid} `))
    .map((line) => line.split(" ")[1] ?? "")
    .filter((command) => command === "fetch" || command === "push")

const TASK = (id: string) => `SELECT * FROM tasks WHERE id = '${id}'`
const store = new NativeGitPlaintextStore({
  cacheDir,
  gitBinary,
  publication: "remoteAuthoritative",
  remote,
})
const db = await GitDb.open({ store })
report({ event: "ready", revision: db.getRevision()?.revision })
for (;;) {
  try {
    await access(goFile)
    break
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

/**
 * On a shared cache a refresh can overlap another process's publication,
 * whose attempt is then pending for the whole cache: the refresh fails with
 * `GitDbPublicationPendingError` and installs nothing. Resolution waits for
 * that publisher's own settlement; then the refresh is repeated.
 */
let pendingRefreshes = 0
async function refresh(options: { target?: string } = {}): Promise<void> {
  for (;;) {
    try {
      await db.refresh(options)
      return
    } catch (error: unknown) {
      if (!(error instanceof GitDbPublicationPendingError)) throw error
      pendingRefreshes += 1
      // Resolve exactly the attempt the refusal names; its outcome is that
      // publisher's, never counted as this worker's write.
      await store.resolvePendingPublication({ attemptId: error.attemptId })
    }
  }
}

let callbacks = 0
let attempts = 0
let holding: string | null = null
let fresh = false
while (attempts < 200) {
  if (!fresh) await refresh()
  fresh = false
  let task: string
  let kind: "claim" | "completion"
  if (holding === null) {
    const [next] = await db.query("SELECT id FROM tasks WHERE status = 'pending' ORDER BY id")
    if (next === undefined) break
    task = String(next["id"])
    kind = "claim"
  } else {
    task = holding
    kind = "completion"
  }
  attempts += 1
  const before = (await network()).length
  const base = db.getRevision()?.revision
  try {
    const wrote = await db.transaction(async (tx) => {
      callbacks += 1
      const [row] = (await tx.execute(TASK(task))).rows
      if (kind === "claim") {
        if (row?.["status"] !== "pending") return false
        await tx.execute(
          `UPDATE tasks SET status = 'claimed', claimed_by = '${worker}' WHERE id = '${task}' AND status = 'pending'`,
        )
        await tx.execute(`INSERT INTO claims (task_id, worker) VALUES ('${task}', '${worker}')`)
      } else {
        if (row?.["claimed_by"] !== worker || row?.["status"] !== "claimed") return false
        await tx.execute(
          `UPDATE tasks SET status = 'done' WHERE id = '${task}' AND claimed_by = '${worker}'`,
        )
        await tx.execute(
          `INSERT INTO completions (task_id, worker) VALUES ('${task}', '${worker}')`,
        )
      }
      return true
    })
    report({
      base,
      event: "attempt",
      kind,
      network: (await network()).slice(before),
      outcome: wrote ? "confirmed" : "noop",
      revision: db.getRevision()?.revision,
      task,
    })
    if (wrote) holding = kind === "claim" ? task : null
  } catch (error: unknown) {
    if (!(error instanceof GitDbRevisionConflictError)) {
      // A definite failure that published nothing (for example the absent-ref
      // lock race on a shared cache, #13 finding 1) is recorded; the caller
      // then decides again on a refreshed handle, as for a conflict.
      if (error instanceof Error && /nothing was published/.test(error.message)) {
        report({
          base,
          error: error.name,
          event: "attempt",
          kind,
          network: (await network()).slice(before),
          outcome: "failed",
          revision: db.getRevision()?.revision,
          task,
        })
        continue
      }
      report({ error: String(error), event: "error" })
      process.exit(1)
    }
    report({
      base,
      event: "attempt",
      expectedRevision: error.expectedRevision,
      kind,
      network: (await network()).slice(before),
      observed: error.observed,
      outcome: "conflict",
      revision: db.getRevision()?.revision,
      task,
    })
    const target = error.observed.status === "observed" ? error.observed.revision : null
    await refresh(target === null ? {} : { target })
    fresh = true
    // Re-read and re-evaluate: a lost claim is declined, a lost completion retried.
    const [row] = await db.query(TASK(task))
    if (kind === "completion" && row?.["claimed_by"] !== worker) holding = null
  }
}
report({ attempts, callbacks, event: "report", pendingRefreshes })
process.stdout.write("", () => process.exit(0))
