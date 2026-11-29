// Small live GitHub check of prefix discovery and batched open (#28).
//
//   corepack pnpm build && GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
//     node scripts/multi-ref/probe-github-multi-ref.mjs --run-id <id> [--refs 5] [--samples 5]
//
// Target: only the private teabone113/gitdb_store. Guards (as #27's probe):
// exact repository identity and `private: true` through REST before and
// after; the run namespace `refs/gitdb-multiref-probe/<run>/` empty through
// the authenticated `ls-remote` and REST `matching-refs` before anything is
// written; every database ref is created by GitDB's conditional
// initialization (a create-only lease, `--force-with-lease=<ref>:`) and then
// advanced by one exact-base write; every SHA is read back through
// `ls-remote` and REST. Nothing is deleted, forced or retried, and no
// preexisting ref (the default branch included) is named in a push. The
// credential comes from `gh auth token` (or GITDB_GITHUB_TOKEN) through a
// credential helper that reads it from the Git process environment; it never
// enters an argument, URL or the evidence, which is scanned before writing.
//
// Measured (live, separate from the hermetic benchmark): discovery of the run
// namespace (one listing; whole-repository advertisement size from a packet
// trace where Git exposes it), and on the same refs plus one absent ref,
// batched versus sequential remote-authoritative opens on a fresh cache, a
// warm validating cache and a cached open (zero network).
//
// Read-only reuse (#33): `--reuse-run <earlier run id>` writes nothing. It
// requires the earlier run's namespace to hold exactly its `db-0..db-<n-1>`
// refs, identical through `ls-remote` and REST, and `never-created` absent,
// skips seeding, measures the same discovery and opens on those refs, then
// checks that the namespace is unchanged and that no Git process of the run
// was a push. `--run-id` names only the evidence file.
import { execFile } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { z } from "zod"
import { checkRepository, validateRunId } from "../baseline/remote.mjs"
import { assertNoSecrets, summarize } from "../baseline/stats.mjs"
import { resolveGitHubToken } from "../baseline/targets.mjs"
import { applyNativeGitEnv, httpsRemote } from "../compare/native-env.mjs"

const run = promisify(execFile)
const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)))
const args = process.argv.slice(2)
const option = (name, fallback) => {
  const index = args.indexOf(name)
  return index === -1 ? fallback : args[index + 1]
}
const runId = validateRunId(option("--run-id"))
const reuseRun = option("--reuse-run", null)
if (reuseRun !== null) validateRunId(reuseRun)
const REF_COUNT = Number.parseInt(option("--refs", "5"), 10)
const SAMPLES = Number.parseInt(option("--samples", "5"), 10)
const outDir = resolve(repoRoot, option("--out", "evidence/multi-ref"))
if (!(REF_COUNT >= 1 && REF_COUNT <= 10))
  throw new Error("--refs must be 1..10 (small live checks only)")

const owner = process.env.GITDB_BASELINE_OWNER?.trim() ?? ""
const repo = process.env.GITDB_BASELINE_REPO?.trim() ?? ""
if (owner !== "teabone113" || repo !== "gitdb_store") {
  throw new Error("the live target of #28 is only the private teabone113/gitdb_store")
}
const gitEnvKeys = applyNativeGitEnv()
Object.assign(process.env, {
  GIT_AUTHOR_EMAIL: "gitdb-probe@example.invalid",
  GIT_AUTHOR_NAME: "GitDB probe",
  GIT_COMMITTER_EMAIL: "gitdb-probe@example.invalid",
  GIT_COMMITTER_NAME: "GitDB probe",
})
const credential = resolveGitHubToken()
process.env.GITDB_GITHUB_TOKEN = credential.token
const remote = httpsRemote({ owner, repo })

const {
  defineTable,
  discoverNativeGitRefs,
  GitDb,
  NativeGitPlaintextStore,
  openNativeGitDatabases,
} = await import("../../dist/src/index.js")
const Task = defineTable({
  columns: { id: "STRING", owner: "STRING", status: "STRING" },
  name: "tasks",
  primaryKey: "id",
  row: z.object({ id: z.string(), owner: z.string(), status: z.string() }),
})

const NS = `refs/gitdb-multiref-probe/${reuseRun ?? runId}/`
const REFS = Array.from({ length: REF_COUNT }, (_, i) => `${NS}db-${i}`)
const ABSENT = `${NS}never-created`

const scratch = await mkdtemp(join(tmpdir(), "gitdb-multiref-probe-"))
const log = join(scratch, "git.log")
const wrapper = join(scratch, "git")
const realGit = (await run("sh", ["-c", "command -v git"])).stdout.trim()
await writeFile(wrapper, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${realGit}' "$@"\n`)
await chmod(wrapper, 0o755)
const NETWORK = /(?:^| )(fetch|push|ls-remote)(?: |$)/

const say = (message) => process.stderr.write(`[multi-ref-probe] ${message}\n`)

async function logLines() {
  try {
    return (await readFile(log, "utf8")).split("\n").filter(Boolean)
  } catch {
    return []
  }
}

async function measure(action) {
  const before = (await logLines()).length
  const started = performance.now()
  const value = await action()
  const ms = performance.now() - started
  const lines = (await logLines()).slice(before)
  return { ms, network: lines.filter((line) => NETWORK.test(line)).length, value }
}

async function rest(path) {
  const response = await fetch(`https://api.github.com/repos/${owner}/${repo}${path}`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${credential.token}`,
      "x-github-api-version": "2022-11-28",
    },
  })
  return { body: await response.json().catch(() => null), status: response.status }
}

async function lsRemote(patterns) {
  const { stdout } = await run(realGit, ["ls-remote", "--refs", "--", remote, ...patterns], {
    cwd: scratch,
    maxBuffer: 64 * 1024 * 1024,
  })
  return stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\t"))
}

async function namespaceState() {
  const transport = (await lsRemote([`${NS}*`])).filter(([, ref]) => ref.startsWith(NS))
  const matching = await rest(`/git/matching-refs/${NS.slice("refs/".length, -1)}/`)
  return {
    lsRemote: Object.fromEntries(transport.map(([sha, ref]) => [ref, sha])),
    rest: Array.isArray(matching.body)
      ? Object.fromEntries(matching.body.map((entry) => [entry.ref, entry.object?.sha]))
      : { status: matching.status },
  }
}

/** Advertisement bytes and refs the client read during ls-refs, from a packet trace. */
async function tracedAdvertisement(action) {
  const trace = join(scratch, `trace-${Date.now()}.log`)
  process.env.GIT_TRACE_PACKET = trace
  try {
    await action()
  } finally {
    delete process.env.GIT_TRACE_PACKET
  }
  let text = ""
  try {
    text = await readFile(trace, "utf8")
  } catch {
    return { available: false }
  }
  // Over HTTPS the ls-refs request is carried by the remote helper, so the
  // trace has no "command=ls-refs" line on the client side: every ref line
  // the listing process read is advertisement.
  let bytes = 0
  let refs = 0
  for (const line of text.split("\n")) {
    const match = /packet:\s+(\S+)< (.*)$/.exec(line)
    if (match === null || match[1] === "upload-pack") continue
    if (/^[0-9a-f]{40,64} refs\//.test(match[2])) {
      refs += 1
      bytes += Buffer.byteLength(match[2], "utf8") + 4
    }
  }
  await rm(trace, { force: true })
  return { available: refs > 0, bytes, refs }
}

const evidence = {
  issue: reuseRun === null ? 28 : 33,
  run: {
    command: `node scripts/multi-ref/probe-github-multi-ref.mjs --run-id ${runId}${reuseRun === null ? "" : ` --reuse-run ${reuseRun}`} --refs ${REF_COUNT} --samples ${SAMPLES}`,
    mode: reuseRun === null ? "seed" : "readOnlyReuse",
    reusedRun: reuseRun,
    credentialSource: credential.source,
    gitEnvKeys,
    runId,
    startedAt: new Date().toISOString(),
    transport:
      "https (one credential helper scoped to https://github.com; no user or system Git config)",
  },
  refs: { absent: ABSENT, databases: REFS, namespace: NS },
  repository: {},
}

const newCache = async (label) => join(await mkdtemp(join(scratch, `cache-${label}-`)), "cache.git")
const store = (cacheDir, ref) =>
  new NativeGitPlaintextStore({
    cacheDir,
    gitBinary: wrapper,
    publication: "remoteAuthoritative",
    ref,
    remote,
  })

try {
  evidence.run.gitVersion = (await run(realGit, ["--version"])).stdout.trim()
  evidence.repository.before = await checkRepository({ owner, repo, token: credential.token })
  const preflight = await namespaceState()
  evidence.preflight = preflight
  if (reuseRun === null) {
    if (
      Object.keys(preflight.lsRemote).length > 0 ||
      "status" in preflight.rest ||
      Object.keys(preflight.rest).length > 0
    ) {
      throw new Error(`refusing to reuse populated or unreadable namespace ${NS}`)
    }

    // Seed: conditional initialization (create-only lease) and one exact-base write per ref.
    const seedCache = await newCache("seed")
    evidence.seeded = {}
    for (const ref of REFS) {
      const db = await GitDb.open({
        initialize: "ifMissing",
        store: store(seedCache, ref),
        syncSchema: true,
        tables: [Task],
      })
      await db.table(Task).insert({ id: ref.slice(NS.length), owner: "probe", status: "open" })
      evidence.seeded[ref] = db.getRevision()?.revision ?? null
    }
  } else {
    // Read-only: the earlier run's refs exactly, identical through both views.
    const expected = JSON.stringify([...REFS].sort())
    if (
      "status" in preflight.rest ||
      JSON.stringify(Object.keys(preflight.lsRemote).sort()) !== expected ||
      JSON.stringify(Object.keys(preflight.rest).sort()) !== expected ||
      REFS.some((ref) => preflight.lsRemote[ref] !== preflight.rest[ref])
    ) {
      throw new Error(`namespace ${NS} does not hold exactly the earlier run's refs`)
    }
    evidence.seeded = Object.fromEntries(REFS.map((ref) => [ref, preflight.lsRemote[ref]]))
  }
  const readBack = await namespaceState()
  evidence.readBack = readBack
  for (const ref of REFS) {
    if (
      readBack.lsRemote[ref] !== evidence.seeded[ref] ||
      readBack.rest[ref] !== evidence.seeded[ref]
    ) {
      throw new Error(`read-back of ${ref} does not match the acknowledged revision`)
    }
  }
  if (readBack.lsRemote[ABSENT] !== undefined) throw new Error("the absent ref exists")
  say(reuseRun === null ? `seeded ${REFS.length} refs` : `reusing ${REFS.length} refs read-only`)

  // Discovery.
  const discoveries = []
  for (let i = 0; i < SAMPLES; i += 1) {
    discoveries.push(
      await measure(
        async () => await discoverNativeGitRefs({ gitBinary: wrapper, prefix: NS, remote }),
      ),
    )
  }
  const listing = discoveries[0].value
  evidence.discovery = {
    advertisement: await tracedAdvertisement(
      async () => await discoverNativeGitRefs({ prefix: NS, remote }),
    ),
    exact: JSON.stringify(listing.refs.map((entry) => entry.ref)) === JSON.stringify(REFS),
    advertisedMatchesSeeded: listing.refs.every(
      (entry) => entry.advertised === evidence.seeded[entry.ref],
    ),
    ignored: listing.ignored.length,
    msRaw: discoveries.map((sample) => sample.ms),
    ms: summarize(discoveries.map((sample) => sample.ms)),
    network: discoveries.map((sample) => sample.network),
    outsidePrefix: listing.outsidePrefix,
  }
  say(`discovery median ${evidence.discovery.ms.median?.toFixed(0)} ms`)

  // Batched versus sequential, the same refs; the absent ref only in the batch with a missing ref.
  const samples = []
  const primedBatch = await newCache("primed-batch")
  await openNativeGitDatabases({ cacheDir: primedBatch, gitBinary: wrapper, refs: REFS, remote })
  const primedSequential = await newCache("primed-seq")
  for (const ref of REFS) await GitDb.open({ store: store(primedSequential, ref) })
  for (let i = 0; i < SAMPLES; i += 1) {
    const sample = {}
    const order = i % 2 === 0 ? ["batch", "sequential"] : ["sequential", "batch"]
    for (const path of order) {
      const fresh = await newCache(`fresh-${path}`)
      const batch = (cacheDir, freshness, refs = REFS) =>
        openNativeGitDatabases({
          cacheDir,
          freshness,
          gitBinary: wrapper,
          refs,
          remote,
          transferDiagnostics: true,
        })
      const sequential = async (cacheDir, freshness) => {
        for (const ref of REFS) await GitDb.open({ freshness, store: store(cacheDir, ref) })
      }
      const run = async (cacheDir, freshness) =>
        path === "batch" ? await batch(cacheDir, freshness) : await sequential(cacheDir, freshness)
      const warmCache = path === "batch" ? primedBatch : primedSequential
      const coldMeasured = await measure(async () => await run(fresh, "validate"))
      const warmMeasured = await measure(async () => await run(warmCache, "validate"))
      const cachedMeasured = await measure(async () => await run(warmCache, "cached"))
      const strip = ({ ms, network, value }) => ({
        ms,
        network,
        ...(value?.remoteOperations === undefined
          ? {}
          : {
              packBytes: value.remoteOperations.reduce(
                (sum, op) => sum + (op.receivedPackBytes ?? 0),
                0,
              ),
              statuses: value.entries.map((entry) => entry.status),
              openedAtAcknowledgedTip: value.entries.filter(
                (entry) =>
                  entry.status === "opened" && entry.revision === evidence.seeded[entry.ref],
              ).length,
            }),
      })
      sample[path] = {
        cached: strip(cachedMeasured),
        fresh: strip(coldMeasured),
        warm: strip(warmMeasured),
      }
    }
    samples.push(sample)
  }
  const stat = (path, phase) => summarize(samples.map((sample) => sample[path][phase].ms))
  evidence.open = {
    refs: REFS.length,
    samples,
    summary: Object.fromEntries(
      ["batch", "sequential"].map((path) => [
        path,
        Object.fromEntries(["fresh", "warm", "cached"].map((phase) => [phase, stat(path, phase)])),
      ]),
    ),
  }
  // One batch with the absent ref: bounded fallback (failed fetch, one listing, one refetch).
  const withAbsent = await measure(
    async () =>
      await openNativeGitDatabases({
        cacheDir: await newCache("absent"),
        gitBinary: wrapper,
        refs: [...REFS, ABSENT],
        remote,
      }),
  )
  evidence.missingRefBatch = {
    ms: withAbsent.ms,
    network: withAbsent.network,
    remoteOperations: withAbsent.value.remoteOperations.map(({ operation, outcome, refs }) => ({
      operation,
      outcome,
      refs,
    })),
    statuses: withAbsent.value.entries.map((entry) => ({
      ref: entry.ref,
      status: entry.status,
      ...(entry.status === "missing" ? { reason: entry.reason } : {}),
    })),
  }
  say(`open: ${JSON.stringify(evidence.open.summary)}`)

  evidence.repository.after = await checkRepository({ owner, repo, token: credential.token })
  evidence.final = await namespaceState()
  evidence.pushes = (await logLines()).filter((line) => /(?:^| )push(?: |$)/.test(line)).length
  if (reuseRun !== null) {
    evidence.unchanged =
      JSON.stringify(evidence.final.lsRemote) === JSON.stringify(preflight.lsRemote) &&
      JSON.stringify(evidence.final.rest) === JSON.stringify(preflight.rest)
    if (evidence.pushes !== 0 || !evidence.unchanged) {
      throw new Error(`read-only run pushed ${evidence.pushes} times or changed the namespace`)
    }
  }
  evidence.run.finishedAt = new Date().toISOString()
  await mkdir(outDir, { recursive: true })
  const file = join(outDir, `${runId}-github-probe.json`)
  const serialized = `${JSON.stringify(evidence, null, 2)}\n`
  assertNoSecrets(serialized, [credential.token])
  await writeFile(file, serialized)
  say(`wrote ${file}`)
} finally {
  await rm(scratch, { force: true, recursive: true })
}
