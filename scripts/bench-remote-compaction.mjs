#!/usr/bin/env node
/**
 * Repeatable local benchmark for remote-authoritative native Git SQL compaction (#61).
 *
 * Seeds temporary bare Git remotes with 1,000 and 10,000 historical SQL journal segments
 * outside timed windows, then measures before and after `db.compact()`:
 * - manifest size (bytes), live tree entry count, log segment count
 * - compaction duration
 * - cold open latency (fresh cache, freshness: "validate")
 * - validating refresh latency (after 1 new remote write)
 * - write latency (1 exact-base SQL UPDATE publication)
 *
 * Usage:
 *   corepack pnpm build
 *   node scripts/bench-remote-compaction.mjs [--counts 1000,10000] [--samples 5]
 */
import { execFile } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { arch, cpus, platform, tmpdir } from "node:os"
import { join } from "node:path"
import { performance } from "node:perf_hooks"
import { promisify } from "node:util"
import { GitDb, NativeGitPlaintextStore } from "../dist/src/index.js"

const execFileAsync = promisify(execFile)
const PREFIX = "gitdb/v1"
const ACTIVE_ROWS = 200
const NO_SNAPSHOT = { mode: "interval", mutations: 1_000_000 }

function parseArgs(argv) {
  let counts = [1000, 10000]
  let samples = 5
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--counts" && argv[i + 1]) {
      counts = argv[++i].split(",").map((v) => Number.parseInt(v.trim(), 10))
    } else if (argv[i] === "--samples" && argv[i + 1]) {
      samples = Number.parseInt(argv[++i], 10)
    }
  }
  return { counts, samples }
}

async function git(args, options = {}) {
  const { stdout } = await execFileAsync("git", args, {
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  })
  return stdout
}

async function gitWithInput(args, input, env = process.env) {
  const { spawn } = await import("node:child_process")
  return await new Promise((resolve, reject) => {
    const child = spawn("git", args, { env, stdio: ["pipe", "pipe", "pipe"] })
    const chunks = []
    const errChunks = []
    child.stdout.on("data", (c) => chunks.push(c))
    child.stderr.on("data", (c) => errChunks.push(c))
    child.on("error", reject)
    child.on("close", (code) => {
      if (code === 0) resolve(Buffer.concat(chunks).toString("utf8"))
      else
        reject(
          new Error(
            `git ${args.join(" ")} failed (${code}): ${Buffer.concat(errChunks).toString("utf8")}`,
          ),
        )
    })
    child.stdin.end(input)
  })
}

function segmentId(seq) {
  return String(seq).padStart(20, "0")
}

/**
 * Seeds a temporary bare Git remote with `totalWrites` historical SQL journal
 * segments (1 CREATE TABLE, 1 CREATE INDEX, ACTIVE_ROWS INSERTs, and remaining
 * UPDATEs across those ACTIVE_ROWS rows) in one initial commit outside timed
 * windows. The live tree, manifest, and segment blobs are byte-identical to
 * running `totalWrites` individual SQL writes without intermediate snapshots.
 */
async function seedBareRemote(root, totalWrites) {
  const remoteDir = join(root, `remote-${totalWrites}.git`)
  await git(["init", "--bare", "--initial-branch=main", remoteDir])

  const scratch = join(root, `seed-${totalWrites}`)
  const { mkdir } = await import("node:fs/promises")
  await mkdir(scratch, { recursive: true })

  const now = "2026-12-07T00:00:00.000Z"
  const logSegments = []
  const filePaths = []
  const treePaths = []

  // Build segment files in batches to keep open FDs low.
  const entries = []
  for (let seq = 1; seq <= totalWrites; seq += 1) {
    const id = segmentId(seq)
    logSegments.push(id)
    let sql
    if (seq === 1) {
      sql =
        "CREATE TABLE items (id INT PRIMARY KEY, bucket STRING, score INT, note STRING DEFAULT 'init')"
    } else if (seq === 2) {
      sql = "CREATE INDEX ix_bucket ON items (bucket)"
    } else if (seq <= 2 + ACTIVE_ROWS) {
      const rowId = seq - 2
      sql = `INSERT INTO items (id, bucket, score) VALUES (${rowId}, 'b${rowId % 10}', ${seq})`
    } else {
      const rowId = ((seq - 3) % ACTIVE_ROWS) + 1
      sql = `UPDATE items SET score = ${seq} WHERE id = ${rowId}`
    }
    const content = JSON.stringify({ at: now, sequence: seq, sql }, null, 2)
    entries.push({ content, path: `${PREFIX}/log/${id}.json` })
  }

  const manifest = {
    createdAt: now,
    logSegments,
    metadata: { storageEngine: "gitdb" },
    sequence: totalWrites,
    updatedAt: now,
    version: 2,
  }
  entries.push({ content: JSON.stringify(manifest, null, 2), path: `${PREFIX}/manifest.json` })

  // Hash blobs in chunks of 1000 via stdin-paths.
  const blobIds = []
  const CHUNK = 1000
  for (let offset = 0; offset < entries.length; offset += CHUNK) {
    const slice = entries.slice(offset, offset + CHUNK)
    const paths = []
    for (let i = 0; i < slice.length; i += 1) {
      const file = join(scratch, `b-${offset + i}`)
      await writeFile(file, slice[i].content, "utf8")
      paths.push(file)
    }
    const out = await gitWithInput(
      ["--git-dir", remoteDir, "hash-object", "-w", "--no-filters", "--stdin-paths"],
      paths.join("\n"),
    )
    const ids = out
      .trim()
      .split("\n")
      .filter((l) => l.length > 0)
    blobIds.push(...ids)
    filePaths.push(...paths)
    treePaths.push(...slice.map((e) => e.path))
  }

  const indexEnv = {
    ...process.env,
    GIT_AUTHOR_EMAIL: "bench@gitdb.local",
    GIT_AUTHOR_NAME: "GitDB Bench",
    GIT_COMMITTER_EMAIL: "bench@gitdb.local",
    GIT_COMMITTER_NAME: "GitDB Bench",
    GIT_INDEX_FILE: join(scratch, "index"),
  }
  await git(["--git-dir", remoteDir, "read-tree", "--empty"], { env: indexEnv })
  const indexInfo = treePaths.map((p, i) => `100644 ${blobIds[i]}\t${p}\0`).join("")
  await gitWithInput(
    ["--git-dir", remoteDir, "update-index", "-z", "--index-info"],
    indexInfo,
    indexEnv,
  )
  const tree = (await git(["--git-dir", remoteDir, "write-tree"], { env: indexEnv })).trim()
  const commit = (
    await gitWithInput(
      ["--git-dir", remoteDir, "commit-tree", tree, "-F", "-"],
      `seed ${totalWrites} historical SQL writes\n`,
      indexEnv,
    )
  ).trim()
  await git(["--git-dir", remoteDir, "update-ref", "refs/heads/main", commit])
  await rm(scratch, { force: true, recursive: true })
  return remoteDir
}

async function inspectTree(remoteDir) {
  const head = (await git(["--git-dir", remoteDir, "rev-parse", "refs/heads/main"])).trim()
  const lsTree = await git(["--git-dir", remoteDir, "ls-tree", "-r", "--name-only", head])
  const paths = lsTree
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
  const manifestRaw = await git(["--git-dir", remoteDir, "show", `${head}:${PREFIX}/manifest.json`])
  const manifest = JSON.parse(manifestRaw)
  return {
    head,
    logSegmentCount: manifest.logSegments.length,
    manifestBytes: Buffer.byteLength(manifestRaw, "utf8"),
    sequence: manifest.sequence,
    treeEntryCount: paths.length,
  }
}

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
  const p95Index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)
  return {
    maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
    medianMs: Number(median.toFixed(2)),
    minMs: Number(sorted[0].toFixed(2)),
    p95Ms: Number(sorted[p95Index].toFixed(2)),
    samples: sorted.length,
  }
}

async function openHandle(remoteDir, cacheDir) {
  const store = new NativeGitPlaintextStore({
    branch: "main",
    cacheDir,
    prefix: PREFIX,
    publication: "remoteAuthoritative",
    remote: remoteDir,
  })
  return await GitDb.open({
    freshness: "validate",
    snapshotPolicy: NO_SNAPSHOT,
    store,
  })
}

async function measurePhase(root, label, remoteDir, samples) {
  const tree = await inspectTree(remoteDir)

  // 1. Cold open (fresh cache per sample).
  const coldOpenSamples = []
  for (let i = 0; i < samples; i += 1) {
    const cacheDir = join(root, `cold-${label}-${i}.git`)
    const t0 = performance.now()
    await openHandle(remoteDir, cacheDir)
    coldOpenSamples.push(performance.now() - t0)
  }

  // 2. Write + Validating refresh (two handles: writer publishes 1 UPDATE, reader refreshes).
  const writer = await openHandle(remoteDir, join(root, `writer-${label}.git`))
  const reader = await openHandle(remoteDir, join(root, `reader-${label}.git`))
  const writeSamples = []
  const refreshSamples = []
  for (let i = 0; i < samples; i += 1) {
    const rowId = (i % ACTIVE_ROWS) + 1
    const tWrite = performance.now()
    await writer.execute(`UPDATE items SET score = ${100000 + i} WHERE id = ${rowId}`)
    writeSamples.push(performance.now() - tWrite)

    const tRefresh = performance.now()
    await reader.refresh({ freshness: "validate" })
    refreshSamples.push(performance.now() - tRefresh)
  }

  return {
    coldOpen: stats(coldOpenSamples),
    tree,
    validatingRefresh: stats(refreshSamples),
    write: stats(writeSamples),
  }
}

async function runScenario(totalWrites, samples) {
  const root = await mkdtemp(join(tmpdir(), `gitdb-bench-compact-${totalWrites}-`))
  try {
    const seedT0 = performance.now()
    const remoteDir = await seedBareRemote(root, totalWrites)
    const seedMs = Number((performance.now() - seedT0).toFixed(2))

    // Clone a separate bare copy for the "before" measurements so writes during
    // "before" do not alter the exact N-segment baseline compacted for "after".
    const beforeRemote = join(root, `before-${totalWrites}.git`)
    await git(["clone", "--bare", remoteDir, beforeRemote])
    const before = await measurePhase(root, `before-${totalWrites}`, beforeRemote, samples)

    // Compact the exact N-segment remote and measure compaction duration.
    const compactor = await openHandle(remoteDir, join(root, `compactor-${totalWrites}.git`))
    const tCompact = performance.now()
    const compactResult = await compactor.compact()
    const compactMs = Number((performance.now() - tCompact).toFixed(2))

    const after = await measurePhase(root, `after-${totalWrites}`, remoteDir, samples)

    return {
      after,
      before,
      compactMs,
      deletedSegments: compactResult.deletedSegments.length,
      seedMs,
      totalWrites,
    }
  } finally {
    await rm(root, { force: true, recursive: true })
  }
}

async function main() {
  const { counts, samples } = parseArgs(process.argv.slice(2))
  const gitVersion = (await git(["--version"])).trim()
  const gitRevision = (await git(["rev-parse", "HEAD"])).trim()
  const environment = {
    arch: arch(),
    cpu: cpus()[0]?.model ?? "unknown",
    gitRevision,
    gitVersion,
    nodeVersion: process.version,
    platform: platform(),
  }
  const results = []
  for (const count of counts) {
    results.push(await runScenario(count, samples))
  }
  console.log(
    JSON.stringify(
      {
        environment,
        fixture: { activeRows: ACTIVE_ROWS, prefix: PREFIX, samples, snapshotPolicy: NO_SNAPSHOT },
        results,
      },
      null,
      2,
    ),
  )
}

await main()
