// Read-only live refusal check of database lifecycle operations (#39) on GitHub.
//
//   corepack pnpm build && GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
//     node scripts/multi-ref/check-lifecycle-github.mjs --run-id <id> [--reuse-run 20261129T0330Z-multiref]
//
// Target: only the private teabone113/gitdb_store, and only the existing
// synthetic #28 probe refs `refs/gitdb-multiref-probe/<reuse run>/db-0..db-4`
// (`never-created` must be absent). Nothing is written: no ref is created,
// moved or deleted, no setting is read or changed, and no push may run.
//
// 1. REST: exact repository identity and `private: true` (before and after).
// 2. The probe namespace through `ls-remote` and REST `matching-refs`
//    (before and after; must be identical and hold exactly the expected refs).
// 3. Two existing probe refs are opened remote-authoritative on a fresh cache
//    (one read-only fetch each).
// 4. Through the public API, each must be refused before anything is
//    claimed, run, recorded or pushed, with `GitDbGroupTransportUnsupportedError`
//    (`provider`): `deleteDatabase`, `moveDatabase` to a never-created
//    archive ref of the namespace, and a `transactAcross` that writes one
//    database and archives the other (its callback must never run).
// 5. Every Git process is logged by a wrapper: zero pushes over the run.
//
// The credential comes from `gh auth token` (or GITDB_GITHUB_TOKEN) through a
// credential helper that reads it from the Git process environment; it never
// enters an argument, URL or the evidence, which is scanned before writing.
import { execFile } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { checkRepository, validateRunId } from "../baseline/remote.mjs"
import { assertNoSecrets } from "../baseline/stats.mjs"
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
const reuseRun = validateRunId(option("--reuse-run", "20261129T0330Z-multiref"))
const outDir = resolve(repoRoot, option("--out", "evidence/multi-ref"))
const owner = process.env.GITDB_BASELINE_OWNER?.trim() ?? ""
const repo = process.env.GITDB_BASELINE_REPO?.trim() ?? ""
if (owner !== "teabone113" || repo !== "gitdb_store") {
  throw new Error("the live target of #39 is only the private teabone113/gitdb_store")
}
const gitEnvKeys = applyNativeGitEnv()
const credential = resolveGitHubToken()
process.env.GITDB_GITHUB_TOKEN = credential.token
const remote = httpsRemote({ owner, repo })

const {
  deleteDatabase,
  GitDb,
  GitDbGroupTransportUnsupportedError,
  moveDatabase,
  NativeGitPlaintextStore,
  transactAcross,
} = await import("../../dist/src/index.js")

const NS = `refs/gitdb-multiref-probe/${reuseRun}/`
const EXPECTED = Array.from({ length: 5 }, (_, i) => `${NS}db-${i}`)
const ABSENT = `${NS}never-created`
const ARCHIVE = `${NS}archive-never-created`

const scratch = await mkdtemp(join(tmpdir(), "gitdb-lifecycle-github-"))
const log = join(scratch, "git.log")
const wrapper = join(scratch, "git")
const realGit = (await run("sh", ["-c", "command -v git"])).stdout.trim()
await writeFile(wrapper, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${realGit}' "$@"\n`)
await chmod(wrapper, 0o755)
const say = (message) => process.stderr.write(`[lifecycle-github] ${message}\n`)

async function logLines() {
  try {
    return (await readFile(log, "utf8")).split("\n").filter(Boolean)
  } catch {
    return []
  }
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

async function namespaceState() {
  const { stdout } = await run(realGit, ["ls-remote", "--refs", "--", remote, `${NS}*`], {
    cwd: scratch,
  })
  const transport = stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\t"))
    .filter(([, ref]) => ref.startsWith(NS))
  const matching = await rest(`/git/matching-refs/${NS.slice("refs/".length, -1)}/`)
  return {
    lsRemote: Object.fromEntries(transport.map(([sha, ref]) => [ref, sha])),
    rest: Array.isArray(matching.body)
      ? Object.fromEntries(matching.body.map((entry) => [entry.ref, entry.object?.sha]))
      : { status: matching.status },
  }
}

const evidence = {
  issue: 39,
  run: {
    command: `node scripts/multi-ref/check-lifecycle-github.mjs --run-id ${runId} --reuse-run ${reuseRun}`,
    credentialSource: credential.source,
    gitEnvKeys,
    mode: "readOnly",
    runId,
    startedAt: new Date().toISOString(),
    transport:
      "https (one credential helper scoped to https://github.com; no user or system Git config)",
  },
  refs: { absent: ABSENT, archiveDestination: ARCHIVE, databases: EXPECTED, namespace: NS },
  repository: {},
}

const sorted = (object) => JSON.stringify(Object.entries(object).sort())
try {
  evidence.run.gitVersion = (await run(realGit, ["--version"])).stdout.trim()
  evidence.repository.before = await checkRepository({ owner, repo, token: credential.token })
  const before = await namespaceState()
  evidence.namespace = { before }
  const listed = Object.keys(before.lsRemote).sort()
  if (sorted(before.lsRemote) !== sorted(before.rest) || listed.join() !== EXPECTED.join()) {
    throw new Error(
      `the probe namespace does not hold exactly ${EXPECTED.length} refs identical through ls-remote and REST; nothing was attempted`,
    )
  }
  const cacheDir = join(await mkdtemp(join(scratch, "cache-")), "cache.git")
  const open = async (ref) =>
    await GitDb.open({
      store: new NativeGitPlaintextStore({
        cacheDir,
        gitBinary: wrapper,
        publication: "remoteAuthoritative",
        ref,
        remote,
      }),
    })
  const [a, b] = [await open(EXPECTED[0]), await open(EXPECTED[1])]
  evidence.opened = [
    { ref: EXPECTED[0], revision: a.getRevision()?.revision ?? null },
    { ref: EXPECTED[1], revision: b.getRevision()?.revision ?? null },
  ]
  for (const entry of evidence.opened) {
    if (entry.revision !== before.lsRemote[entry.ref]) {
      throw new Error(`${entry.ref} opened at ${entry.revision}, not at its advertised revision`)
    }
  }
  let callbackRan = false
  const attempts = [
    [
      "deleteDatabase",
      async () => await deleteDatabase(a, { expectedRevision: evidence.opened[0].revision }),
    ],
    [
      "moveDatabase (archive)",
      async () =>
        await moveDatabase(a, { expectedRevision: evidence.opened[0].revision, to: ARCHIVE }),
    ],
    [
      "transactAcross write + archive",
      async () =>
        await transactAcross({ index: b, log: a }, async (tx) => {
          callbackRan = true
          await tx.index.execute("SELECT 1")
          tx.log.moveTo(ARCHIVE)
        }),
    ],
  ]
  evidence.attempts = []
  for (const [label, attempt] of attempts) {
    const start = (await logLines()).length
    let outcome
    try {
      await attempt()
      outcome = { refused: false }
    } catch (error) {
      outcome = {
        name: error?.name,
        refused: error instanceof GitDbGroupTransportUnsupportedError,
        requirement: error?.requirement ?? null,
      }
    }
    const lines = (await logLines()).slice(start)
    evidence.attempts.push({
      label,
      ...outcome,
      gitProcesses: lines.length,
      network: lines.filter((line) => /(?:^| )(fetch|push|ls-remote)(?: |$)/.test(line)).length,
      pushes: lines.filter((line) => / push /.test(` ${line} `)).length,
    })
    say(`${label}: ${outcome.refused ? `refused (${outcome.requirement})` : "NOT refused"}`)
  }
  evidence.callbackRan = callbackRan
  const after = await namespaceState()
  evidence.namespace.after = after
  evidence.namespace.unchanged =
    sorted(after.lsRemote) === sorted(before.lsRemote) && sorted(after.rest) === sorted(before.rest)
  evidence.repository.after = await checkRepository({ owner, repo, token: credential.token })
  evidence.pushes = (await logLines()).filter((line) => / push /.test(` ${line} `)).length
  evidence.ok =
    evidence.namespace.unchanged &&
    evidence.pushes === 0 &&
    !callbackRan &&
    evidence.attempts.every((entry) => entry.refused && entry.requirement === "provider")
} finally {
  await rm(scratch, { force: true, recursive: true })
}
const serialized = `${JSON.stringify(evidence, null, 2)}\n`
assertNoSecrets(serialized, [credential.token])
await mkdir(outDir, { recursive: true })
const file = join(outDir, `${runId}-lifecycle-github-check.json`)
await writeFile(file, serialized)
console.log(file)
if (!evidence.ok) process.exitCode = 1
