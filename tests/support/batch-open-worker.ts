/**
 * Child process for independent-process batched opens (#28). Opens every ref
 * of `<refs>` (comma-separated) with one batched, validating
 * remote-authoritative open through the shared cache, reports the result,
 * waits until the parent creates `<goFile>`, then inserts one row into the
 * database of `<writeRef>` (one of the opened refs) and reports the outcome.
 * Every step is one JSON line on stdout.
 *
 * Usage: node <flags> batch-open-worker.ts <cacheDir> <remote> <gitBinary> <worker> <refs> <writeRef> <goFile>
 */
import { access } from "node:fs/promises"
import { openNativeGitDatabases } from "../../src/index.js"

const [cacheDir, remote, gitBinary, worker, refs, writeRef, goFile] = process.argv.slice(2)
if (
  cacheDir === undefined ||
  remote === undefined ||
  gitBinary === undefined ||
  worker === undefined ||
  refs === undefined ||
  writeRef === undefined ||
  goFile === undefined
) {
  throw new Error(
    "usage: batch-open-worker <cacheDir> <remote> <gitBinary> <worker> <refs> <writeRef> <goFile>",
  )
}
const report = (event: Record<string, unknown>) => {
  process.stdout.write(`${JSON.stringify({ worker, ...event })}\n`)
}

const result = await openNativeGitDatabases({
  batchSize: 4,
  cacheDir,
  gitBinary,
  publication: "remoteAuthoritative",
  refs: refs.split(","),
  remote,
})
report({
  entries: result.entries.map((entry) => ({
    ref: entry.ref,
    status: entry.status,
    ...(entry.status === "opened" ? { revision: entry.revision } : {}),
    ...(entry.status === "failed" ? { error: entry.error.message } : {}),
  })),
  event: "opened",
  fetches: result.remoteOperations.filter((operation) => operation.operation === "fetch").length,
})

for (;;) {
  try {
    await access(goFile)
    break
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

const target = result.entries.find((entry) => entry.ref === writeRef)
if (target?.status !== "opened") {
  report({ event: "error", message: `${writeRef} was not opened` })
  process.exit(1)
}
try {
  await target.db.execute(
    `INSERT INTO tasks (id, owner, status) VALUES ('w-${worker}', '${worker}', 'done')`,
  )
  report({ event: "wrote", revision: target.db.getRevision()?.revision })
} catch (error: unknown) {
  report({ event: "error", message: error instanceof Error ? error.message : String(error) })
  process.exit(1)
}
