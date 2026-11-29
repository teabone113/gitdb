/**
 * Child process for the independent-process claim races of exact-base
 * publication (#10). Opens a remote-authoritative database, reads the pending
 * task, reports it, then waits until the parent creates `<goFile>` so every
 * worker attempts its claim from the same revision at the same moment.
 *
 * The claim is one transaction: read the task, and claim it only if it is
 * still pending. A conflict is handled the way an application should: refresh
 * the same handle to the observed revision, re-read, re-evaluate, and decide
 * (here: decline, because the task is no longer pending). The callback is
 * never re-run by GitDB; the worker reports how often it ran.
 *
 * Every step is one JSON line on stdout.
 *
 * Usage: node <flags> remote-claim-worker.ts <cacheDir> <remote> <gitBinary> <worker> <goFile>
 */
import { access } from "node:fs/promises"
import { GitDb, GitDbRevisionConflictError, NativeGitPlaintextStore } from "../../src/index.js"

const [cacheDir, remote, gitBinary, worker, goFile] = process.argv.slice(2)
if (
  cacheDir === undefined ||
  remote === undefined ||
  gitBinary === undefined ||
  worker === undefined ||
  goFile === undefined
) {
  throw new Error("usage: remote-claim-worker <cacheDir> <remote> <gitBinary> <worker> <goFile>")
}

const report = (event: Record<string, unknown>) => {
  process.stdout.write(`${JSON.stringify({ worker, ...event })}\n`)
}

const TASK = "SELECT * FROM tasks WHERE id = 'task-1'"
const db = await GitDb.open({
  store: new NativeGitPlaintextStore({
    cacheDir,
    gitBinary,
    publication: "remoteAuthoritative",
    // The database ref of a parameterized suite (#27); the branch default otherwise.
    ...(process.env["GITDB_TEST_DATABASE_REF"] === undefined
      ? {}
      : { ref: process.env["GITDB_TEST_DATABASE_REF"] }),
    remote,
  }),
})
report({ event: "read", revision: db.getRevision()?.revision, task: (await db.query(TASK))[0] })

for (;;) {
  try {
    await access(goFile)
    break
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

let callbacks = 0
try {
  const claimed = await db.transaction(async (tx) => {
    callbacks += 1
    const [task] = (await tx.execute(TASK)).rows
    if (task?.["status"] !== "pending") return false
    await tx.execute(
      `UPDATE tasks SET status = 'claimed', claimed_by = '${worker}' WHERE id = 'task-1' AND status = 'pending'`,
    )
    return true
  })
  report({ callbacks, claimed, event: "claimed", revision: db.getRevision()?.revision })
} catch (error: unknown) {
  if (!(error instanceof GitDbRevisionConflictError)) {
    report({ error: String(error), event: "error" })
    process.exit(1)
  }
  report({
    callbacks,
    event: "conflict",
    expectedRevision: error.expectedRevision,
    observed: error.observed,
    ref: error.ref,
    revision: db.getRevision()?.revision,
    task: (await db.query(TASK))[0],
  })
  // Explicit: refresh the same handle, re-read, re-evaluate, decide.
  const target = error.observed.status === "observed" ? error.observed.revision : null
  const refreshed = await db.refresh(target === null ? {} : { target })
  const [task] = await db.query(TASK)
  report({
    callbacks,
    decision: task?.["status"] === "pending" ? "retry" : "decline",
    event: "refreshed",
    materialization: refreshed.materialization,
    revision: refreshed.revision,
    task,
  })
}
report({ event: "done" })
