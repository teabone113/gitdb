/**
 * Child process for synchronization-state restart tests. Opens the durable
 * sync state of a local-first native Git store, runs one primitive, reports
 * its result on stdout and then stays alive until the parent kills it, so the
 * parent decides exactly when the process dies relative to the operation.
 *
 * Usage: node <flags> sync-state-worker.ts <cacheDir> <remote> <gitBinary> <capture|confirm>
 */
import { NativeGitPlaintextStore } from "../../src/index.js"

const [cacheDir, remote, gitBinary, operation] = process.argv.slice(2)
if (
  cacheDir === undefined ||
  remote === undefined ||
  gitBinary === undefined ||
  (operation !== "capture" && operation !== "confirm")
) {
  throw new Error("usage: sync-state-worker <cacheDir> <remote> <gitBinary> <capture|confirm>")
}
const state = new NativeGitPlaintextStore({
  cacheDir,
  gitBinary,
  publication: "localFirst",
  remote,
}).syncState
process.stdout.write("OPEN\n")
if (operation === "capture") {
  const captured = await state.capture()
  process.stdout.write(`DONE ${captured?.attempt.id ?? "none"}\n`)
} else {
  const attempt = await state.readAttempt()
  if (attempt === null) {
    throw new Error("no publication attempt to confirm")
  }
  await state.confirm(attempt)
  process.stdout.write(`DONE ${attempt.id}\n`)
}
setInterval(() => undefined, 60_000)
