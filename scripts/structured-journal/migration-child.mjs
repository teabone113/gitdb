// One measured sample of the migration benchmark (#37), in its own process so
// peak memory (maxRSS) belongs to that sample alone. Spawned by
// run-migration.mjs; prints one JSON line.
//
//   node migration-child.mjs <direction> <dist> <remote-url> <work-dir> <source-ref> <target-ref>
//
// `direction` is `toStructured` (migrateSqlToStructured) or `toSql`
// (migrateStructuredToSql). Source and target stores are native Git
// remote-authoritative stores on fresh caches under <work-dir>, so every
// sample fetches the source and publishes a new target ref.

import { join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { pathToFileURL } from "node:url"

const [direction, dist, remote, workDir, sourceRef, targetRef] = process.argv.slice(2)
const root = pathToFileURL(`${resolve(dist)}/src/`)
const { GitDb, migrateSqlToStructured, migrateStructuredToSql, NativeGitPlaintextStore } =
  await import(new URL("index.js", root))
const rssBeforeKiB = process.resourceUsage().maxRSS

const sourceJournal = direction === "toStructured" ? "sql" : "structured"
const targetJournal = direction === "toStructured" ? "structured" : "sql"
const store = (ref, journal, cache) =>
  new NativeGitPlaintextStore({
    cacheDir: join(workDir, cache),
    journal,
    publication: "remoteAuthoritative",
    ref,
    remote,
  })
const migrate = direction === "toStructured" ? migrateSqlToStructured : migrateStructuredToSql

const startedAt = performance.now()
const result = await migrate({
  source: store(sourceRef, sourceJournal, "source.git"),
  target: store(targetRef, targetJournal, "target.git"),
})
const totalMs = performance.now() - startedAt
const rssAfterKiB = process.resourceUsage().maxRSS
// Digest parity through an ordinary cold open of the published target.
const opened = await GitDb.open({ store: store(targetRef, targetJournal, "reader.git") })
const targetDigest = await opened.getEngine().logicalStateDigest()
console.log(
  JSON.stringify({
    documents: result.documents,
    generatedBytes: result.bytes,
    rows: result.rows,
    rssAfterKiB,
    rssBeforeKiB,
    sourceSequence: result.source.sequence,
    stateDigest: result.stateDigest,
    targetDigest,
    targetRevision: result.target.revision,
    targetSequence: result.target.sequence,
    timings: result.timings,
    totalMs,
  }),
)
