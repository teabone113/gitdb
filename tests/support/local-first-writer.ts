/**
 * Child process for local-first restart tests. Opens a local-first native Git
 * database, inserts one team row, reports the acknowledged local revision on
 * stdout and then stays alive until the parent kills it, so the parent decides
 * exactly when the process dies relative to the acknowledgement.
 *
 * Usage: node <flags> local-first-writer.ts <cacheDir> <remote> <gitBinary> <id> <name>
 *
 * `GITDB_TEST_JOURNAL=structured` opens the database with `journal: "structured"` (#38);
 * the default is the store default (SQL journal).
 */
import { GitDb, NativeGitPlaintextStore } from "../../src/index.js"

const [cacheDir, remote, gitBinary, id, name] = process.argv.slice(2)
if (
  cacheDir === undefined ||
  remote === undefined ||
  gitBinary === undefined ||
  id === undefined ||
  name === undefined
) {
  throw new Error("usage: local-first-writer <cacheDir> <remote> <gitBinary> <id> <name>")
}
const store = new NativeGitPlaintextStore({
  bootstrap: "remote",
  cacheDir,
  gitBinary,
  publication: "localFirst",
  remote,
  ...(process.env["GITDB_TEST_JOURNAL"] === "structured" ? { journal: "structured" as const } : {}),
})
const db = await GitDb.open({ store })
process.stdout.write("OPEN\n")
await db.execute(`INSERT INTO teams VALUES ('${id}', '${name}')`)
const { local } = await store.readRevisions()
process.stdout.write(`ACK ${local}\n`)
setInterval(() => undefined, 60_000)
