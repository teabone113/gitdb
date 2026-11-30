/**
 * Child process for the restart-safe group recovery tests (#32). It runs one
 * operation through its own store handles on a shared persistent bare cache
 * and reports each step as one JSON line on stdout. The parent arms crash
 * faults in the `gitBinary` wrapper, which kill this process (SIGKILL) at an
 * exact Git command, so the process dies at a known point of the group
 * publication, its recording or its settlement.
 *
 * Operations:
 * - `publish <refs> <tag>`: open every ref of the comma-separated list, then
 *   one `transactAcross` inserting row `<tag>-<i>` into participant `i`.
 * - `write <ref> <id>`: open one ref and insert one row.
 * - `archive <from> <to> <index>` (#39): one `transactAcross` that inserts
 *   row `archived` into `<from>`, moves it to `<to>` and inserts row `entry`
 *   into `<index>`.
 * - `resolve <transactionId> [retry]`: `resolveGroupPublication`.
 * - `list`: `readPendingGroupPublications`.
 *
 * Usage: node <flags> group-recovery-worker.ts <cacheDir> <remote> <gitBinary> <operation> [args...]
 *
 * `GITDB_TEST_JOURNAL=structured` opens every store with `journal: "structured"` (#38);
 * the default is the store default (SQL journal).
 */
import {
  GitDb,
  NativeGitPlaintextStore,
  readPendingGroupPublications,
  resolveGroupPublication,
  transactAcross,
} from "../../src/index.js"
import { Item } from "./group-fleet.js"

const [cacheDir, remote, gitBinary, operation, ...args] = process.argv.slice(2)
if (cacheDir === undefined || remote === undefined || gitBinary === undefined) {
  throw new Error(
    "usage: group-recovery-worker <cacheDir> <remote> <gitBinary> <operation> [args...]",
  )
}
const report = (event: Record<string, unknown>) => {
  process.stdout.write(`${JSON.stringify(event)}\n`)
}
const open = async (ref: string) =>
  await GitDb.open({
    store: new NativeGitPlaintextStore({
      cacheDir,
      gitBinary,
      publication: "remoteAuthoritative",
      ref,
      remote,
      ...(process.env["GITDB_TEST_JOURNAL"] === "structured"
        ? { journal: "structured" as const }
        : {}),
    }),
    tables: [Item],
  })

try {
  switch (operation) {
    case "publish": {
      const refs = (args[0] ?? "").split(",")
      const tag = args[1] ?? "crash"
      const dbs = []
      for (const ref of refs) dbs.push(await open(ref))
      report({ event: "open", revisions: dbs.map((db) => db.getRevision()?.revision ?? null) })
      const result = await transactAcross(
        Object.fromEntries(dbs.map((db, index) => [`p${index}`, db])),
        async (tx) => {
          for (const [index, alias] of Object.keys(tx).entries()) {
            await tx[alias]?.execute(
              `INSERT INTO items (id, owner, qty) VALUES ('${tag}-${index}', 'group', ${index})`,
            )
          }
        },
      )
      report({ event: "done", transactionId: result.transactionId })
      break
    }
    case "archive": {
      const [from, to, indexRef] = args as [string, string, string]
      const log = await open(from)
      const index = await open(indexRef)
      report({ event: "open", revisions: [log.getRevision()?.revision ?? null] })
      const result = await transactAcross({ index, log }, async (tx) => {
        await tx.log.execute("INSERT INTO items (id, owner, qty) VALUES ('archived', 'log', 1)")
        tx.log.moveTo(to)
        await tx.index.execute("INSERT INTO items (id, owner, qty) VALUES ('entry', 'index', 1)")
      })
      report({ event: "done", transactionId: result.transactionId })
      break
    }
    case "write": {
      const db = await open(args[0] as string)
      await db.execute(`INSERT INTO items (id, owner, qty) VALUES ('${args[1] ?? "w"}', 'w', 1)`)
      report({ event: "done", revision: db.getRevision()?.revision })
      break
    }
    case "resolve": {
      const resolution = await resolveGroupPublication({
        cacheDir,
        gitBinary,
        remote,
        retry: args[1] === "retry",
        transactionId: args[0] as string,
      })
      report({ event: "resolved", resolution })
      break
    }
    case "list": {
      report({
        event: "listed",
        groups: await readPendingGroupPublications({ cacheDir, gitBinary }),
      })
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
    transactionId: (error as { transactionId?: unknown }).transactionId,
  })
  process.exitCode = 1
}
