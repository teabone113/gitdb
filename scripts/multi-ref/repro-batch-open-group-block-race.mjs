// Reproducer (#33 finding, RED on 3752cdc): a healthy batched open of
// several refs through one fresh cache can fail one ref with
// `GitDbStorageError: native Git could not record confirmed revision ...:
// fatal: cannot lock ref 'refs/gitdb/groups/blocks/<key>': unable to create
// directory for .../refs/gitdb/groups/blocks/<key>`.
//
// Cause: since #32 (27947b8) every confirmation of a remote-authoritative
// read is one ref transaction that also runs
// `verify refs/gitdb/groups/blocks/<ref key> 0000` (no unresolved group may
// include the ref). With the files ref backend, verifying an ABSENT loose ref
// creates its lock (and the shared `refs/gitdb/groups/blocks/` directory),
// then removes the empty directory again. Concurrent confirmations of
// different refs on one cache (the batch verifies up to 8 at once, or
// separate processes) race on that shared directory. The failure is neither
// a value mismatch nor `isRefLockContention` ("File exists"), so the store
// throws instead of retrying. Nothing is written remotely and the cache's
// confirmed refs are unchanged, so it fails closed; but a healthy, read-only
// open of an existing database fails. It is the absent-ref lock race of the
// #13 finding (`scripts/revision-aware/repro-absent-ref-lock-race.mjs`),
// newly reachable from every read confirmation through the shared block
// namespace. Not fixed in #33 (verification only).
//
// Public API only (`GitDb.open`, `openNativeGitDatabases`), real temporary
// bare remote over file://, default batch settings (concurrency 8).
//
//   corepack pnpm build && node scripts/multi-ref/repro-batch-open-group-block-race.mjs \
//     [--refs 10] [--rounds 20]
//
// Exit 1 (red) when any healthy ref failed to open; 0 when none did.
import { execFile } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { z } from "zod"

const run = promisify(execFile)
const args = process.argv.slice(2)
const option = (name, fallback) => {
  const index = args.indexOf(name)
  return index === -1 ? fallback : args[index + 1]
}
const REFS = Number.parseInt(option("--refs", "10"), 10)
const ROUNDS = Number.parseInt(option("--rounds", "20"), 10)

Object.assign(process.env, {
  GIT_AUTHOR_EMAIL: "repro@gitdb.invalid",
  GIT_AUTHOR_NAME: "GitDB repro",
  GIT_COMMITTER_EMAIL: "repro@gitdb.invalid",
  GIT_COMMITTER_NAME: "GitDB repro",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
})

const { defineTable, GitDb, NativeGitPlaintextStore, openNativeGitDatabases } = await import(
  "../../dist/src/index.js"
)
const Item = defineTable({
  columns: { id: "STRING", n: "INT" },
  name: "items",
  primaryKey: "id",
  row: z.object({ id: z.string(), n: z.number() }),
})

const root = await mkdtemp(join(tmpdir(), "gitdb-repro-block-race-"))
const git = async (...argv) => (await run("git", argv)).stdout.trim()
try {
  const gitDir = join(root, "remote.git")
  await git("init", "--bare", "--quiet", "--initial-branch=main", gitDir)
  const url = `file://${gitDir}`
  const refs = Array.from({ length: REFS }, (_, i) => `refs/gitdb-repro/db/${i}`)
  const seed = join(root, "seed.git")
  for (const [i, ref] of refs.entries()) {
    const db = await GitDb.open({
      initialize: "ifMissing",
      store: new NativeGitPlaintextStore({
        cacheDir: seed,
        publication: "remoteAuthoritative",
        ref,
        remote: url,
      }),
      syncSchema: true,
      tables: [Item],
    })
    await db.execute(`INSERT INTO items (id, n) VALUES ('row-${i}', ${i})`)
  }
  const tips = new Map(
    (await git("--git-dir", gitDir, "for-each-ref", "--format=%(refname) %(objectname)"))
      .split("\n")
      .map((line) => line.split(" ")),
  )
  const failures = []
  let opened = 0
  for (let round = 0; round < ROUNDS; round += 1) {
    const cacheDir = join(root, `cache-${round}.git`)
    const result = await openNativeGitDatabases({
      cacheDir,
      publication: "remoteAuthoritative",
      refs,
      remote: url,
    })
    for (const entry of result.entries) {
      if (entry.status === "opened" && entry.revision === tips.get(entry.ref)) opened += 1
      else
        failures.push({
          message: entry.error?.message?.replace(root, "<tmp>") ?? null,
          name: entry.error?.name ?? null,
          ref: entry.ref,
          round,
          stage: entry.stage ?? null,
          status: entry.status,
        })
    }
    // The remote is unchanged by any failure (read-only open).
    for (const ref of refs) {
      if ((await git("--git-dir", gitDir, "rev-parse", ref)) !== tips.get(ref)) {
        throw new Error(`remote ref ${ref} changed`)
      }
    }
  }
  const blockRace = failures.filter((failure) =>
    /refs\/gitdb\/groups\/blocks\/.*unable to create directory/.test(failure.message ?? ""),
  ).length
  const report = {
    attempts: REFS * ROUNDS,
    failed: failures.length,
    failedWithGroupBlockRace: blockRace,
    git: (await run("git", ["--version"])).stdout.trim(),
    node: process.version,
    opened,
    remoteUnchanged: true,
    sampleFailures: failures.slice(0, 3),
    verdict: failures.length === 0 ? "green" : "red",
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  process.exitCode = failures.length === 0 ? 0 : 1
} finally {
  await rm(root, { force: true, recursive: true })
}
