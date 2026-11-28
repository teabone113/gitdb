/**
 * Child process for lost-acknowledgement tests. Opens a local-first native Git
 * database on `<branch>` whose schema the parent created, inserts one team row, reports the acknowledged local
 * revision on stdout and flushes it. The parent's Git wrapper kills this
 * process once the push has landed on the remote, so the publication attempt
 * is never settled locally: a real lost acknowledgement followed by restart.
 *
 * Usage: node <flags> local-first-publisher.ts <cacheDir> <remote> <gitBinary> <id> <bootstrap> <branch>
 */
import { GitDb, NativeGitPlaintextStore } from "../../src/index.js"

const [cacheDir, remote, gitBinary, id, bootstrap, branch] = process.argv.slice(2)
if (
  cacheDir === undefined ||
  remote === undefined ||
  gitBinary === undefined ||
  id === undefined ||
  (bootstrap !== "remote" && bootstrap !== "initialize") ||
  branch === undefined
) {
  throw new Error(
    "usage: local-first-publisher <cacheDir> <remote> <gitBinary> <id> <remote|initialize> <branch>",
  )
}
const store = new NativeGitPlaintextStore({
  bootstrap,
  branch,
  cacheDir,
  gitBinary,
  publication: "localFirst",
  remote,
})
const db = await GitDb.open({ store })
await db.execute(`INSERT INTO teams VALUES ('${id}', 'Team ${id}')`)
const { local } = await store.readRevisions()
process.stdout.write(`ACK ${local}\n`)
const flushed = await store.flush()
process.stdout.write(`FLUSHED ${flushed.status}\n`)
setInterval(() => undefined, 60_000)
