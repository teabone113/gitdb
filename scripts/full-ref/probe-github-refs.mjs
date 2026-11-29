// Live GitHub capability probe for custom (non-branch) database refs (#27).
//
//   GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
//     node scripts/full-ref/probe-github-refs.mjs --run-id <id> [--out evidence/full-ref]
//
// Every mutation targets fresh synthetic refs named by the run ID:
//
//   refs/gitdb-fullref-probe/<run>/a        custom ref (single-ref probes, atomic pair)
//   refs/gitdb-fullref-probe/<run>/b        custom ref (atomic pair)
//   refs/heads/gitdb-fullref-probe/<run>/control   branch control
//   refs/pull/gitdb-fullref-probe-<run>/head       provider-reserved namespace (expected refusal)
//
// Guards (as the #3/#13 harnesses): exact repository identity and private
// visibility through REST before and after, every ref absent through REST and
// the authenticated Git transport before its first push, create-only leases
// (`--force-with-lease=<ref>:`), and independent read-back through `ls-remote`
// and a fresh bare fetch. Nothing is deleted, forced or retried. The default
// branch and preexisting refs are never named in a push. The credential comes
// from `gh auth token` (or GITDB_GITHUB_TOKEN) through a credential helper
// that reads it from the Git process environment; it never enters an argument,
// URL or the evidence file.
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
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
const option = (name) => {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}
const runId = validateRunId(option("--run-id"))
const outDir = resolve(repoRoot, option("--out") ?? "evidence/full-ref")

const owner = process.env.GITDB_BASELINE_OWNER?.trim() ?? ""
const repo = process.env.GITDB_BASELINE_REPO?.trim() ?? ""
if (owner !== "teabone113" || repo !== "gitdb_store") {
  throw new Error("the live target of #27 is only the private teabone113/gitdb_store")
}
const gitEnvKeys = applyNativeGitEnv()
const credential = resolveGitHubToken()
process.env.GITDB_GITHUB_TOKEN = credential.token
const remote = httpsRemote({ owner, repo })

const NS = `refs/gitdb-fullref-probe/${runId}`
const REFS = {
  a: `${NS}/a`,
  b: `${NS}/b`,
  control: `refs/heads/gitdb-fullref-probe/${runId}/control`,
  reserved: `refs/pull/gitdb-fullref-probe-${runId}/head`,
}

const scratch = await mkdtemp(join(tmpdir(), "gitdb-fullref-probe-"))
const work = join(scratch, "work.git")
const evidence = {
  issue: 27,
  run: {
    command: `node scripts/full-ref/probe-github-refs.mjs --run-id ${runId}`,
    credentialSource: credential.source,
    gitEnvKeys,
    gitVersion: null,
    runId,
    startedAt: new Date().toISOString(),
    transport:
      "https (one credential helper scoped to https://github.com; no user or system Git config)",
  },
  repository: {},
  refs: REFS,
  commits: {},
  probes: [],
  conclusions: {},
}

function log(message) {
  process.stderr.write(`[full-ref-probe] ${message}\n`)
}

async function git(cwd, gitArgs, { allowFailure = false } = {}) {
  try {
    const { stdout, stderr } = await run("git", gitArgs, {
      cwd,
      env: process.env,
      maxBuffer: 16 * 1024 * 1024,
    })
    return { code: 0, stderr: stderr.trim(), stdout: stdout.trim() }
  } catch (error) {
    if (!allowFailure) throw error
    return {
      code: typeof error.code === "number" ? error.code : 1,
      stderr: String(error.stderr ?? "").trim(),
      stdout: String(error.stdout ?? "").trim(),
    }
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
  const body = response.status === 204 ? null : await response.json().catch(() => null)
  return { body, status: response.status }
}

/** REST view of one exact ref (`git/ref/<ref without refs/>`); a prefix match is not the ref. */
async function restRef(ref) {
  const { body, status } = await rest(`/git/ref/${ref.slice("refs/".length)}`)
  if (status === 404) return { sha: null, status }
  if (Array.isArray(body) || body?.ref !== ref)
    return { sha: null, status, note: "prefix match only" }
  return { sha: body.object?.sha ?? null, status }
}

/** Authenticated Git ref discovery of the exact refs (no pattern widening). */
async function lsRemote(refs) {
  const result = await git(scratch, ["ls-remote", "--", remote, ...refs])
  const found = Object.fromEntries(refs.map((ref) => [ref, null]))
  for (const line of result.stdout.split("\n")) {
    const [sha, ref] = line.split(/\s+/)
    if (ref !== undefined && ref in found) found[ref] = sha
  }
  return found
}

/** Independent read-back: a fresh bare repository fetches each ref by its full name. */
async function freshFetch(ref) {
  const dir = await mkdtemp(join(scratch, "fetch-"))
  await git(dir, ["init", "--bare", "--quiet", dir])
  const fetched = await git(
    dir,
    ["fetch", "--no-tags", "--quiet", "--", remote, `+${ref}:refs/probe/fetched`],
    { allowFailure: true },
  )
  const sha =
    fetched.code === 0
      ? (await git(dir, ["rev-parse", "--verify", "refs/probe/fetched^{commit}"])).stdout
      : null
  await rm(dir, { force: true, recursive: true })
  return { code: fetched.code, sha, stderr: fetched.code === 0 ? "" : fetched.stderr }
}

async function inspect(refs) {
  const transport = await lsRemote(refs)
  const restView = {}
  for (const ref of refs) restView[ref] = await restRef(ref)
  return { lsRemote: transport, rest: restView }
}

function parsePorcelain(stdout) {
  const statuses = {}
  for (const line of stdout.split("\n")) {
    const match = /^([ +\-*!=])\t([^:]*):([^\t]+)\t(.*)$/.exec(line)
    if (match !== null) statuses[match[3]] = { flag: match[1], summary: match[4] }
  }
  return statuses
}

async function push({ atomic = false, updates }) {
  const leases = updates.map((u) => `--force-with-lease=${u.ref}:${u.expected ?? ""}`)
  const specs = updates.map((u) => `${u.commit}:${u.ref}`)
  const result = await git(
    work,
    [
      "push",
      "--porcelain",
      "--no-follow-tags",
      ...(atomic ? ["--atomic"] : []),
      ...leases,
      "--",
      remote,
      ...specs,
    ],
    { allowFailure: true },
  )
  return { code: result.code, statuses: parsePorcelain(result.stdout), stderr: result.stderr }
}

async function probe(name, refs, action) {
  log(name)
  const before = await inspect(refs)
  const outcome = await action()
  const after = await inspect(refs)
  const entry = { after, before, name, outcome }
  evidence.probes.push(entry)
  return entry
}

async function syntheticCommit(label, parent) {
  const content = `gitdb #27 full-ref probe ${runId} ${label}\n`
  const blobSha = await new Promise((resolveSha, reject) => {
    const child = execFile(
      "git",
      ["--git-dir", work, "hash-object", "-w", "--stdin"],
      { env: process.env },
      (error, stdout) => (error ? reject(error) : resolveSha(stdout.trim())),
    )
    child.stdin.end(content)
  })
  const tree = await new Promise((resolveSha, reject) => {
    const child = execFile(
      "git",
      ["--git-dir", work, "mktree"],
      { env: process.env },
      (error, stdout) => (error ? reject(error) : resolveSha(stdout.trim())),
    )
    child.stdin.end(`100644 blob ${blobSha}\tPROBE.txt\n`)
  })
  const commitEnv = {
    ...process.env,
    GIT_AUTHOR_DATE: "2026-11-29T00:00:00Z",
    GIT_AUTHOR_EMAIL: "gitdb-probe@example.invalid",
    GIT_AUTHOR_NAME: "GitDB probe",
    GIT_COMMITTER_DATE: "2026-11-29T00:00:00Z",
    GIT_COMMITTER_EMAIL: "gitdb-probe@example.invalid",
    GIT_COMMITTER_NAME: "GitDB probe",
  }
  const { stdout } = await run(
    "git",
    [
      "--git-dir",
      work,
      "commit-tree",
      tree,
      ...(parent ? ["-p", parent] : []),
      "-m",
      `gitdb #27 probe ${runId} ${label}`,
    ],
    { env: commitEnv },
  )
  return stdout.trim()
}

try {
  evidence.run.gitVersion = (await git(scratch, ["--version"])).stdout
  await git(scratch, ["init", "--bare", "--quiet", work])

  // Identity and visibility; every probe ref must be absent on both views.
  evidence.repository.before = await checkRepository({ owner, repo, token: credential.token })
  const absent = await inspect(Object.values(REFS))
  evidence.preflight = absent
  for (const ref of Object.values(REFS)) {
    if (absent.lsRemote[ref] !== null || absent.rest[ref].sha !== null) {
      throw new Error(`refusing to reuse existing ref ${ref}`)
    }
  }
  const namespaceListing = await git(scratch, ["ls-remote", "--", remote, `${NS}/*`])
  if (namespaceListing.stdout.length > 0) {
    throw new Error(`refusing to reuse populated namespace ${NS}`)
  }

  const c1 = await syntheticCommit("c1")
  const c2 = await syntheticCommit("c2", c1)
  const c3 = await syntheticCommit("c3", c2)
  const c4 = await syntheticCommit("c4", c3)
  const c5 = await syntheticCommit("c5", c4)
  evidence.commits = { c1, c2, c3, c4, c5 }

  // 1. Create a custom ref with a create-only lease.
  await probe("create custom ref (create-only lease)", [REFS.a], () =>
    push({ updates: [{ commit: c1, expected: null, ref: REFS.a }] }),
  )
  // 2. Visibility through ref discovery: exact, pattern and full advertisement.
  {
    const pattern = await git(scratch, ["ls-remote", "--", remote, `${NS}/*`])
    const all = await git(scratch, ["ls-remote", "--refs", "--", remote])
    const advertised = all.stdout.split("\n").some((line) => line.endsWith(`\t${REFS.a}`))
    const matching = await rest(`/git/matching-refs/${NS.slice("refs/".length)}/`)
    evidence.probes.push({
      name: "discover custom ref",
      outcome: {
        fullAdvertisementContainsRef: advertised,
        lsRemotePattern: pattern.stdout.split("\n").filter(Boolean),
        restMatchingRefs: {
          refs: Array.isArray(matching.body)
            ? matching.body.map((r) => `${r.ref} ${r.object?.sha}`)
            : null,
          status: matching.status,
        },
      },
    })
  }
  // 3. Fetch by full name into a fresh bare repository.
  evidence.probes.push({ name: "fetch custom ref (fresh bare)", outcome: await freshFetch(REFS.a) })
  // 4. Exact leased advance c1 -> c2.
  await probe("exact leased advance c1->c2", [REFS.a], () =>
    push({ updates: [{ commit: c2, expected: c1, ref: REFS.a }] }),
  )
  // 5. Deliberately stale lease (expects c1, ref is at c2).
  await probe("stale lease single ref (expects c1, ref at c2)", [REFS.a], () =>
    push({ updates: [{ commit: c3, expected: c1, ref: REFS.a }] }),
  )
  // 6. Create-only lease on an existing ref.
  await probe("create-only lease on existing ref", [REFS.a], () =>
    push({ updates: [{ commit: c3, expected: null, ref: REFS.a }] }),
  )
  // 7. Atomic two-ref push: advance a c2->c3 and create b at c1.
  await probe("atomic two-ref push (advance a, create b)", [REFS.a, REFS.b], () =>
    push({
      atomic: true,
      updates: [
        { commit: c3, expected: c2, ref: REFS.a },
        { commit: c1, expected: null, ref: REFS.b },
      ],
    }),
  )
  // 8. Atomic two-ref push with one deliberately stale lease: a valid (c3->c4),
  //    b stale (expects c2, is c1). Neither ref may move.
  await probe("atomic two-ref push with one stale lease", [REFS.a, REFS.b], () =>
    push({
      atomic: true,
      updates: [
        { commit: c4, expected: c3, ref: REFS.a },
        { commit: c2, expected: c2, ref: REFS.b },
      ],
    }),
  )
  // 9. Branch control: create, then atomic mixed branch + custom ref advance.
  await probe("create branch control (create-only lease)", [REFS.control], () =>
    push({ updates: [{ commit: c1, expected: null, ref: REFS.control }] }),
  )
  await probe("atomic mixed branch + custom ref advance", [REFS.a, REFS.control], () =>
    push({
      atomic: true,
      updates: [
        { commit: c4, expected: c3, ref: REFS.a },
        { commit: c2, expected: c1, ref: REFS.control },
      ],
    }),
  )
  // 10. Provider-reserved namespace: GitHub manages refs/pull/*.
  await probe("push to provider-reserved refs/pull/* (create-only lease)", [REFS.reserved], () =>
    push({ updates: [{ commit: c5, expected: null, ref: REFS.reserved }] }),
  )

  // 11. Server-side atomicity: the client accepts both leases, the server
  //     refuses the hidden ref, so the valid custom-ref advance must not land.
  await probe(
    "atomic push: valid custom advance + server-refused hidden ref",
    [REFS.a, REFS.reserved],
    () =>
      push({
        atomic: true,
        updates: [
          { commit: c5, expected: c4, ref: REFS.a },
          { commit: c5, expected: null, ref: REFS.reserved },
        ],
      }),
  )
  // 12. Server-side lease race: two concurrent atomic pushes read the same
  //     advertisement (a at c4, b at c1) and both pass the client lease check;
  //     the server must apply exactly one pair and refuse the other whole.
  {
    // Probe 11 may have moved `a` (it did on GitHub); race from its actual tip.
    const aNow = (await lsRemote([REFS.a]))[REFS.a]
    const x = await syntheticCommit("race-x", aNow)
    const y = await syntheticCommit("race-y", aNow)
    const bx = await syntheticCommit("race-bx", c1)
    const by = await syntheticCommit("race-by", c1)
    evidence.commits.race = { aBase: aNow, bx, by, x, y }
    await probe("concurrent atomic pushes race on both refs", [REFS.a, REFS.b], async () => {
      const [first, second] = await Promise.all([
        push({
          atomic: true,
          updates: [
            { commit: x, expected: aNow, ref: REFS.a },
            { commit: bx, expected: c1, ref: REFS.b },
          ],
        }),
        push({
          atomic: true,
          updates: [
            { commit: y, expected: aNow, ref: REFS.a },
            { commit: by, expected: c1, ref: REFS.b },
          ],
        }),
      ])
      return { first, second }
    })
  }

  evidence.repository.after = await checkRepository({ owner, repo, token: credential.token })
  evidence.final = await inspect(Object.values(REFS))
  const finalA = evidence.final.lsRemote[REFS.a]
  const finalB = evidence.final.lsRemote[REFS.b]
  const atomicReject = evidence.probes.find(
    (p) => p.name === "atomic two-ref push with one stale lease",
  )
  evidence.conclusions = {
    atomicMultiRefPublication:
      evidence.probes.find((p) => p.name === "atomic two-ref push (advance a, create b)")?.after
        .lsRemote[REFS.b] === c1,
    atomicStaleLeaseRejectsAll:
      atomicReject.after.lsRemote[REFS.a] === c3 && atomicReject.after.lsRemote[REFS.b] === c1,
    atomicServerRefusalRejectsAll: (() => {
      const p = evidence.probes.find((entry) => entry.name.startsWith("atomic push: valid custom"))
      const a = p.after.lsRemote[REFS.a]
      return a === c4 && p.after.lsRemote[REFS.reserved] === null
        ? "no ref moved"
        : `NOT ATOMIC: custom ref moved to ${a} while the hidden ref was refused`
    })(),
    concurrentAtomicRace: (() => {
      const p = evidence.probes.find((entry) => entry.name.startsWith("concurrent atomic"))
      const { bx, by, x, y } = evidence.commits.race
      const a = p.after.lsRemote[REFS.a]
      const b = p.after.lsRemote[REFS.b]
      if ((a === x && b === bx) || (a === y && b === by)) return "one pair applied whole"
      if (a === p.before.lsRemote[REFS.a] && b === p.before.lsRemote[REFS.b])
        return "neither applied"
      return `MIXED: a=${a} b=${b}`
    })(),
    customRefRoundTrip: [finalA, finalB].every((sha) => typeof sha === "string"),
    customRefVisibleToGitTransport: evidence.probes
      .find((p) => p.name === "discover custom ref")
      .outcome.lsRemotePattern.some((line) => line.endsWith(REFS.a)),
    reservedNamespaceRefused: evidence.final.lsRemote[REFS.reserved] === null,
  }
  evidence.run.finishedAt = new Date().toISOString()
  await mkdir(outDir, { recursive: true })
  const stamp = runId
  const file = join(outDir, `${stamp}-github-probe.json`)
  const serialized = `${JSON.stringify(evidence, null, 2)}\n`
  assertNoSecrets(serialized, [credential.token])
  await writeFile(file, serialized)
  log(`wrote ${file}`)
  log(JSON.stringify(evidence.conclusions))
} finally {
  await rm(scratch, { force: true, recursive: true })
}
