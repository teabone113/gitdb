/**
 * Child process for the restart-safe recovery tests of remote-authoritative
 * publication (#12). It runs one operation through its own store on a shared
 * persistent bare cache and reports each step as one JSON line on stdout. The
 * parent arms crash faults in the `gitBinary` wrapper, which kill this
 * process (SIGKILL) at an exact Git command, so the process dies at a known
 * point of the publication.
 *
 * Operations:
 * - `initialize`: `GitDb.open({ initialize: "ifMissing" })`.
 * - `write <id>`: open, then insert one task row with that id.
 * - `resolve [attemptId]` / `retry [attemptId]`: resolve the given attempt or the current pending one.
 * - `clean <rounds>`: run `cleanNativeGitCache` repeatedly.
 *
 * Usage: node <flags> remote-recovery-worker.ts <cacheDir> <remote> <gitBinary> <operation> [arg]
 *
 * `GITDB_TEST_JOURNAL=structured` opens every store with `journal: "structured"` (#38);
 * the default is the store default (SQL journal).
 */
import { cleanNativeGitCache, GitDb, NativeGitPlaintextStore } from "../../src/index.js"

const [cacheDir, remote, gitBinary, operation, arg] = process.argv.slice(2)
if (cacheDir === undefined || remote === undefined || gitBinary === undefined) {
  throw new Error("usage: remote-recovery-worker <cacheDir> <remote> <gitBinary> <operation> [arg]")
}

const databaseRef = process.env["GITDB_TEST_DATABASE_REF"]
const report = (event: Record<string, unknown>) => {
  process.stdout.write(`${JSON.stringify(event)}\n`)
}
const store = () =>
  new NativeGitPlaintextStore({
    cacheDir,
    gitBinary,
    publication: "remoteAuthoritative",
    remote,
    // The database ref of a parameterized suite (#27); the branch default otherwise.
    ...(databaseRef === undefined ? {} : { ref: databaseRef }),
    ...(process.env["GITDB_TEST_JOURNAL"] === "structured"
      ? { journal: "structured" as const }
      : {}),
  })

try {
  switch (operation) {
    case "initialize": {
      report({ event: "start" })
      const db = await GitDb.open({ initialize: "ifMissing", store: store() })
      report({ event: "done", revision: db.getRevision() })
      break
    }
    case "write": {
      const db = await GitDb.open({ store: store() })
      report({ event: "open", revision: db.getRevision()?.revision })
      await db.execute(
        `INSERT INTO tasks (id, status, claimed_by) VALUES ('${arg ?? "task-x"}', 'pending', '')`,
      )
      report({ event: "done", revision: db.getRevision()?.revision })
      break
    }
    case "resolve":
    case "retry": {
      const resolution = await store().resolvePendingPublication({
        ...(arg === undefined ? {} : { attemptId: arg }),
        retry: operation === "retry",
      })
      report({ event: "resolved", resolution })
      break
    }
    case "clean": {
      for (let round = 0; round < Number.parseInt(arg ?? "1", 10); round += 1) {
        await cleanNativeGitCache({ cacheDir, gitBinary })
      }
      report({ event: "cleaned" })
      break
    }
    default:
      throw new Error(`unknown operation ${operation}`)
  }
} catch (error: unknown) {
  report({
    error: error instanceof Error ? error.message : String(error),
    event: "error",
    name: error instanceof Error ? error.name : undefined,
  })
  process.exitCode = 1
}
