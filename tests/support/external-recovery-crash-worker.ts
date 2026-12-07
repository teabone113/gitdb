/**
 * Child process for the process-crash regression of opt-in external
 * pending-publication persistence (#62). Opens a remote-authoritative store
 * with `persistPendingPublication` writing the receipt to an external file
 * outside the cache, then executes one write while the parent holds the bare
 * remote's `pre-receive` hook and kills this process with SIGKILL.
 *
 * Usage: node <flags> external-recovery-crash-worker.ts <cacheDir> <remote> <gitBinary> <recordFile> <taskId>
 */
import { writeFile } from "node:fs/promises"
import { GitDb, NativeGitPlaintextStore } from "../../src/index.js"

const [cacheDir, remote, gitBinary, recordFile, taskId] = process.argv.slice(2)
if (
  cacheDir === undefined ||
  remote === undefined ||
  gitBinary === undefined ||
  recordFile === undefined ||
  taskId === undefined
) {
  throw new Error(
    "usage: external-recovery-crash-worker <cacheDir> <remote> <gitBinary> <recordFile> <taskId>",
  )
}

const databaseRef = process.env["GITDB_TEST_DATABASE_REF"]

const store = new NativeGitPlaintextStore({
  cacheDir,
  gitBinary,
  persistPendingPublication: async (record) => {
    await writeFile(recordFile, JSON.stringify(record), { encoding: "utf8", flush: true })
  },
  publication: "remoteAuthoritative",
  remote,
  ...(databaseRef === undefined ? {} : { ref: databaseRef }),
})

const db = await GitDb.open({ store })
await db.execute(`INSERT INTO tasks (id, status, claimed_by) VALUES ('${taskId}', 'pending', '')`)
