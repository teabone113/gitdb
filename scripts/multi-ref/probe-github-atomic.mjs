// Live capability probe: is `git push --atomic` all-or-nothing on GitHub for
// writable GitDB custom-ref namespaces, including lifecycle groups (delete,
// move, write + move), under real server-side rejections and races?
//
//   GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
//     node scripts/multi-ref/probe-github-atomic.mjs --run-id <id> [--reps 3] [--out evidence/multi-ref]
//   node scripts/multi-ref/probe-github-atomic.mjs --target local [--ref-format reftable|files] --run-id <id>
//
// Builds on scripts/full-ref/probe-github-refs.mjs (same identity, visibility,
// credential and read-back guards). Differences:
//
// - Every ref lives under one fresh namespace `refs/gitdb-atomic-probe/<run>/`,
//   verified empty (authenticated ls-remote and REST matching-refs) before the
//   first push; each scenario repetition uses its own subnamespace.
// - Every push carries exact leases: create-only (`<ref>:`) for creates, the
//   exact SHA for updates and deletes. A guard refuses any ref outside the
//   namespace and any non-create update of a ref this run did not create.
// - A `pre-push` gate (core.hooksPath of the private scratch repository)
//   records the exact commands Git is about to send and refuses the push
//   unless they equal the expected set (GitDB's lifecycle push fence). If the
//   hook did not run, the outcome was decided by the client (nothing sent).
//   The gate can also hold a push after the client lease check: the probe then
//   runs an external writer (or a competing atomic push) and releases it, so
//   server-side lease conflicts are injected deterministically.
// - Every outcome is classified against the complete possible states
//   (nothing applied / group applied whole); anything else is PARTIAL.
// - At the end, refs this run created are deleted with exact leases (only if
//   still at a commit this run made) and their absence is verified.
//
// The default branch, preexisting refs, hidden/provider refs (refs/pull/...),
// protection, rules, permissions and visibility are never written. Branch
// protection and ruleset endpoints are read only (GET) for availability.
import { execFile, execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { checkRepository, validateRunId } from "../baseline/remote.mjs"
import { assertNoSecrets } from "../baseline/stats.mjs"
import { applyNativeGitEnv, httpsRemote } from "../compare/native-env.mjs"

// As scripts/baseline/targets.mjs resolveGitHubToken (inlined: that module needs dist/).
function resolveGitHubToken() {
  const fromEnv = process.env.GITDB_GITHUB_TOKEN?.trim()
  if (fromEnv) return { source: "env:GITDB_GITHUB_TOKEN", token: fromEnv }
  const token = execFileSync("gh", ["auth", "token"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim()
  if (!token) throw new Error("no GitHub credential (set GITDB_GITHUB_TOKEN or gh auth login)")
  return { source: "gh auth token (in-process)", token }
}
const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)))
const ZERO = "0".repeat(40)
const OK_FLAGS = new Set([" ", "*", "-", "+"])

const args = process.argv.slice(2)
const option = (name) => {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}
// Evidence compaction (also `--compact <file>`: rewrites an existing evidence
// file, no network): refs are shown relative to the run namespace, and setup
// pushes keep only their outcome. Nothing else is dropped.
function compactEvidence(evidence) {
  const ns = evidence.namespace
  const text = JSON.stringify(evidence, (key, value) => {
    if (key === "setup" && value && typeof value === "object" && "code" in value) {
      return { code: value.code, decidedBy: value.decidedBy }
    }
    if (key === "sentCommands") return undefined // equal to the fenced expected set when sent
    return value
  })
  const compact = JSON.parse(text.split(ns).join("<ns>/"))
  compact.namespace = ns
  compact.compacted = "refs relative to <ns>/ = namespace; setup pushes reduced to outcome"
  return compact
}
const compactFile = option("--compact")
if (compactFile !== undefined) {
  const parsed = JSON.parse(await readFile(compactFile, "utf8"))
  const serialized = `${JSON.stringify(compactEvidence(parsed), null, 1)}\n`
  assertNoSecrets(serialized)
  await writeFile(compactFile, serialized)
  process.exit(0)
}
const runId = validateRunId(option("--run-id"))
const target = option("--target") ?? "github"
if (target !== "github" && target !== "local") throw new Error("--target is github or local")
const refFormat = option("--ref-format") ?? "reftable"
const reps = Number(option("--reps") ?? "3")
const only = option("--only")?.split(",")
const outDir = resolve(repoRoot, option("--out") ?? "evidence/multi-ref")

const gitEnvKeys = applyNativeGitEnv()
let credential = { source: "none (local target)", token: "" }
let remote
const owner = process.env.GITDB_BASELINE_OWNER?.trim() ?? ""
const repo = process.env.GITDB_BASELINE_REPO?.trim() ?? ""
if (target === "github") {
  if (owner !== "teabone113" || repo !== "gitdb_store") {
    throw new Error("the only live target is the private teabone113/gitdb_store")
  }
  credential = resolveGitHubToken()
  process.env.GITDB_GITHUB_TOKEN = credential.token
  remote = httpsRemote({ owner, repo })
}

const NS = `refs/gitdb-atomic-probe/${runId}`
const scratch = await mkdtemp(join(tmpdir(), "gitdb-atomic-probe-"))
const work = join(scratch, "work.git")
const hooks = join(scratch, "hooks")

const evidence = {
  purpose:
    "GitHub --atomic all-or-nothing capability for GitDB custom-ref and lifecycle groups (Phase 4 follow-up)",
  run: {
    base: null,
    command: `node scripts/multi-ref/probe-github-atomic.mjs --target ${target}${target === "local" ? ` --ref-format ${refFormat}` : ""} --run-id ${runId} --reps ${reps}${only ? ` --only ${only.join(",")}` : ""}`,
    credentialSource: credential.source,
    gitEnvKeys,
    gitVersion: null,
    nodeVersion: process.version,
    runId,
    startedAt: new Date().toISOString(),
    target:
      target === "github"
        ? "https://github.com/teabone113/gitdb_store.git (private)"
        : `local bare repository (${refFormat}), stock git-receive-pack`,
    transport:
      target === "github"
        ? "https (one credential helper scoped to https://github.com; no user or system Git config)"
        : "local transport",
  },
  namespace: `${NS}/`,
  repository: {},
  protectionApis: null,
  scenarios: [],
  cleanup: null,
  summary: null,
}

function log(message) {
  process.stderr.write(`[atomic-probe] ${message}\n`)
}

function redact(text) {
  let out = String(text ?? "")
  if (credential.token) out = out.split(credential.token).join("[REDACTED]")
  return out.replace(/(https:\/\/)[^@/\s]+@/g, "$1[REDACTED]@")
}

async function git(cwd, gitArgs, { allowFailure = false, env = process.env, input } = {}) {
  return new Promise((resolveRun, reject) => {
    const child = execFile(
      "git",
      gitArgs,
      { cwd, env, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const result = {
          code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
          stderr: redact(String(stderr).trim()),
          stdout: String(stdout).trim(),
        }
        if (error && !allowFailure) reject(new Error(`git ${gitArgs[0]} failed: ${result.stderr}`))
        else resolveRun(result)
      },
    )
    if (input !== undefined) child.stdin.end(input)
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function rest(path, { base = `https://api.github.com/repos/${owner}/${repo}` } = {}) {
  const response = await fetch(`${base}${path}`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${credential.token}`,
      "x-github-api-version": "2022-11-28",
    },
  })
  const body = response.status === 204 ? null : await response.json().catch(() => null)
  return { body, status: response.status }
}

async function restRef(ref) {
  const { body, status } = await rest(`/git/ref/${encodeURI(ref.slice("refs/".length))}`)
  if (status === 404) return null
  if (Array.isArray(body) || body?.ref !== ref) return null
  return body.object?.sha ?? null
}

async function lsRemote(refs) {
  const result = await git(scratch, ["ls-remote", "--", remote, ...refs])
  const found = Object.fromEntries(refs.map((ref) => [ref, null]))
  for (const line of result.stdout.split("\n")) {
    const [sha, ref] = line.split(/\s+/)
    if (ref !== undefined && ref in found) found[ref] = sha
  }
  return found
}

async function listNamespace() {
  const result = await git(scratch, ["ls-remote", "--", remote, `${NS}/*`])
  return result.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(/\s+/))
    .filter(([, ref]) => ref?.startsWith(`${NS}/`))
    .map(([sha, ref]) => ({ ref, sha }))
}

// ---- ownership guard -------------------------------------------------------
const owned = new Set() // refs this run has named in a create-only push
const knownCommits = new Set()

function guard(updates) {
  for (const u of updates) {
    if (!u.ref.startsWith(`${NS}/`)) throw new Error(`guard: ${u.ref} is outside ${NS}/`)
    if (u.expected === null) {
      if (u.commit === null) throw new Error(`guard: delete of ${u.ref} without an exact lease`)
      owned.add(u.ref)
    } else if (!owned.has(u.ref)) {
      throw new Error(`guard: ${u.ref} was not created by this run`)
    }
  }
}

function parsePorcelain(stdout) {
  const statuses = {}
  for (const line of stdout.split("\n")) {
    const match = /^([ +\-*!=])\t([^:]*):([^\t]+)\t(.*)$/.exec(line)
    if (match !== null) statuses[match[3]] = { flag: match[1], summary: match[4] }
  }
  return statuses
}

const expectedLines = (updates) =>
  updates
    .map((u) => `${u.commit ?? ZERO} ${u.ref} ${u.expected ?? ZERO}`)
    .sort()
    .join("\n")

/** Starts a push. `gate: { hold }` installs the fence (and optionally holds). */
async function startPush({ atomic = true, fenced = true, hold = false, label, updates }) {
  guard(updates)
  const gate = await mkdtemp(join(scratch, "gate-"))
  if (fenced) await writeFile(join(gate, "expected"), `${expectedLines(updates)}\n`)
  if (hold) await writeFile(join(gate, "hold"), "")
  const leases = updates.map((u) => `--force-with-lease=${u.ref}:${u.expected ?? ""}`)
  const specs = updates.map((u) => (u.commit === null ? `:${u.ref}` : `${u.commit}:${u.ref}`))
  const gitArgs = [
    "push",
    "--porcelain",
    "--no-follow-tags",
    ...(atomic ? ["--atomic"] : []),
    ...leases,
    "--",
    remote,
    ...specs,
  ]
  const env = { ...process.env, GITDB_PROBE_GATE: gate }
  const command = `git ${gitArgs.map((a) => (a === remote ? "<remote>" : a)).join(" ")}`
  const promise = git(work, gitArgs, { allowFailure: true, env }).then(async (result) => {
    const sentPath = join(gate, "sent")
    const hookRan = existsSync(sentPath)
    const sent = hookRan ? (await readFile(sentPath, "utf8")).trim() : null
    const fenceRefused = result.stderr.includes("probe fence:")
    const statuses = parsePorcelain(result.stdout)
    const remoteRejected = Object.values(statuses).some((s) =>
      s.summary.includes("remote rejected"),
    )
    return {
      label,
      atomic,
      fenced,
      command,
      code: result.code,
      statuses,
      stderr: result.stderr.split("\n").filter((l) => !/^To |^Done$/.test(l)),
      hookRan,
      sentCommands: sent,
      decidedBy: fenceRefused
        ? "fence (client side, nothing sent)"
        : !hookRan && result.code !== 0
          ? "client preflight (nothing sent)"
          : result.code === 0
            ? "server accepted"
            : remoteRejected
              ? "server rejected"
              : "server (nonzero exit, no remote-rejected line)",
    }
  })
  return { gate, promise }
}

async function waitHeld(p) {
  let settled = false
  p.promise.then(() => (settled = true))
  const deadline = Date.now() + 90_000
  while (!existsSync(join(p.gate, "held"))) {
    if (settled) return false
    if (Date.now() > deadline) throw new Error("gate: push never reached pre-push")
    await sleep(25)
  }
  return true
}

const release = (p) => writeFile(join(p.gate, "go"), "")

// ---- commits ---------------------------------------------------------------
let commitCounter = 0
async function commit(label, parent, { bigFile = false } = {}) {
  commitCounter += 1
  const content = `gitdb atomic probe ${runId} ${label} #${commitCounter}\n`
  const blob = (await git(work, ["hash-object", "-w", "--stdin"], { input: content })).stdout
  let entries = `100644 blob ${blob}\tPROBE.txt\n`
  if (bigFile) {
    const big = (
      await git(work, ["hash-object", "-w", "--stdin"], { input: Buffer.alloc(101 * 1024 * 1024) })
    ).stdout
    entries += `100644 blob ${big}\tzeros-101MiB.bin\n`
  }
  const tree = (await git(work, ["mktree"], { input: entries })).stdout
  const env = {
    ...process.env,
    GIT_AUTHOR_DATE: "2026-11-30T00:00:00Z",
    GIT_AUTHOR_EMAIL: "gitdb-probe@example.invalid",
    GIT_AUTHOR_NAME: "GitDB probe",
    GIT_COMMITTER_DATE: "2026-11-30T00:00:00Z",
    GIT_COMMITTER_EMAIL: "gitdb-probe@example.invalid",
    GIT_COMMITTER_NAME: "GitDB probe",
  }
  const sha = (
    await git(
      work,
      ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", `atomic probe ${label}`],
      { env },
    )
  ).stdout
  knownCommits.add(sha)
  return sha
}

// ---- scenarios -------------------------------------------------------------
// Each scenario returns { setup: [{ref, commit, outOfGroup?}], groups: [updates[]],
// external?: updates[] (non-atomic, applied while the groups are held),
// fenced?: boolean, note }.
const longComponent = `l${"x".repeat(299)}`
const SCENARIOS = [
  {
    key: "create-pair",
    cls: "baseline",
    title: "atomic create of two custom refs",
    build: async (S) => {
      const c = await commit("c")
      return { setup: [], groups: [[u(`${S}/a`, c, null), u(`${S}/b`, c, null)]] }
    },
  },
  {
    key: "update-pair",
    cls: "baseline",
    title: "atomic exact-lease advance of two custom refs",
    build: async (S) => {
      const a = await commit("a"),
        b = await commit("b")
      return {
        setup: [s(`${S}/a`, a), s(`${S}/b`, b)],
        groups: [[u(`${S}/a`, await commit("a2", a), a), u(`${S}/b`, await commit("b2", b), b)]],
      }
    },
  },
  {
    key: "delete-plus-advance",
    cls: "lifecycle",
    title: "lifecycle delete: leased delete of a + advance of b",
    build: async (S) => {
      const a = await commit("a"),
        b = await commit("b")
      return {
        setup: [s(`${S}/a`, a), s(`${S}/b`, b)],
        groups: [[u(`${S}/a`, null, a), u(`${S}/b`, await commit("b2", b), b)]],
      }
    },
  },
  {
    key: "move",
    cls: "lifecycle",
    title:
      "lifecycle move: leased delete of active/src + create-only archive/src at the same commit",
    build: async (S) => {
      const src = await commit("src")
      return {
        setup: [s(`${S}/active/src`, src)],
        groups: [[u(`${S}/active/src`, null, src), u(`${S}/archive/src`, src, null)]],
      }
    },
  },
  {
    key: "write-move",
    cls: "lifecycle",
    title: "lifecycle write+move: delete src, create dst at child of src, advance index",
    build: async (S) => {
      const src = await commit("src"),
        idx = await commit("idx")
      return {
        setup: [s(`${S}/active/src`, src), s(`${S}/index`, idx)],
        groups: [
          [
            u(`${S}/active/src`, null, src),
            u(`${S}/archive/src`, await commit("w", src), null),
            u(`${S}/index`, await commit("idx2", idx), idx),
          ],
        ],
      }
    },
  },
  {
    key: "race-external-advance",
    cls: "race-external",
    title: "held atomic {advance a, advance b, create p}; external non-atomic writer advances b",
    build: async (S) => {
      const a = await commit("a"),
        b = await commit("b")
      return {
        setup: [s(`${S}/a`, a), s(`${S}/b`, b)],
        groups: [
          [
            u(`${S}/a`, await commit("a2", a), a),
            u(`${S}/b`, await commit("b2", b), b),
            u(`${S}/p`, await commit("p"), null),
          ],
        ],
        external: [u(`${S}/b`, await commit("bx", b), b)],
      }
    },
  },
  {
    key: "race-external-delete",
    cls: "race-external",
    title: "held atomic {advance a, advance b, create p}; external writer deletes b",
    build: async (S) => {
      const a = await commit("a"),
        b = await commit("b")
      return {
        setup: [s(`${S}/a`, a), s(`${S}/b`, b)],
        groups: [
          [
            u(`${S}/a`, await commit("a2", a), a),
            u(`${S}/b`, await commit("b2", b), b),
            u(`${S}/p`, await commit("p"), null),
          ],
        ],
        external: [u(`${S}/b`, null, b)],
      }
    },
  },
  {
    key: "race-move-dst-created",
    cls: "race-external",
    title:
      "held move {delete src, create dst, advance index}; external creates dst at another commit",
    build: async (S) =>
      moveRace(S, async () => [u(`${S}/archive/src`, await commit("other"), null)]),
  },
  {
    key: "race-move-dst-created-same",
    cls: "race-external",
    title: "held move; external creates dst at exactly the moved commit",
    build: async (S) => moveRace(S, async (src) => [u(`${S}/archive/src`, src, null)]),
  },
  {
    key: "race-move-src-deleted",
    cls: "race-external",
    title: "held move; external deletes src",
    build: async (S) => moveRace(S, async (src) => [u(`${S}/active/src`, null, src)]),
  },
  {
    key: "race-move-src-advanced",
    cls: "race-external",
    title: "held move; external advances src",
    build: async (S) =>
      moveRace(S, async (src) => [u(`${S}/active/src`, await commit("src2", src), src)]),
  },
  {
    key: "race-write-move-index-advanced",
    cls: "race-external",
    title: "held write+move; external advances the index participant",
    build: async (S) => {
      const src = await commit("src"),
        idx = await commit("idx")
      return {
        setup: [s(`${S}/active/src`, src), s(`${S}/index`, idx)],
        groups: [
          [
            u(`${S}/active/src`, null, src),
            u(`${S}/archive/src`, await commit("w", src), null),
            u(`${S}/index`, await commit("idx2", idx), idx),
          ],
        ],
        external: [u(`${S}/index`, await commit("idxX", idx), idx)],
      }
    },
  },
  {
    key: "competing-atomic",
    cls: "race-competing",
    title:
      "two held atomic groups {a, b, private p1|p2} released together; loser's private ref must not land",
    build: async (S) => {
      const a = await commit("a"),
        b = await commit("b")
      return {
        setup: [s(`${S}/a`, a), s(`${S}/b`, b)],
        groups: [
          [
            u(`${S}/a`, await commit("x", a), a),
            u(`${S}/b`, await commit("bx", b), b),
            u(`${S}/p1`, await commit("p1"), null),
          ],
          [
            u(`${S}/a`, await commit("y", a), a),
            u(`${S}/b`, await commit("by", b), b),
            u(`${S}/p2`, await commit("p2"), null),
          ],
        ],
      }
    },
  },
  {
    key: "competing-move-same-src",
    cls: "race-competing",
    title: "two held moves of one src to different destinations (delete race, private dsts)",
    build: async (S) => {
      const src = await commit("src")
      return {
        setup: [s(`${S}/active/src`, src)],
        groups: [
          [u(`${S}/active/src`, null, src), u(`${S}/archive1/src`, src, null)],
          [u(`${S}/active/src`, null, src), u(`${S}/archive2/src`, src, null)],
        ],
      }
    },
  },
  {
    key: "competing-move-same-dst",
    cls: "race-competing",
    title: "two held moves of different srcs into one destination (create race)",
    build: async (S) => {
      const s1 = await commit("s1"),
        s2 = await commit("s2")
      return {
        setup: [s(`${S}/active/s1`, s1), s(`${S}/active/s2`, s2)],
        groups: [
          [u(`${S}/active/s1`, null, s1), u(`${S}/archive/dst`, s1, null)],
          [u(`${S}/active/s2`, null, s2), u(`${S}/archive/dst`, s2, null)],
        ],
      }
    },
  },
  {
    key: "df-existing-parent",
    cls: "server-reject",
    title: "D/F: group {advance a, create X/y} while out-of-group X exists",
    build: async (S) => {
      const a = await commit("a"),
        x = await commit("x")
      return {
        setup: [s(`${S}/a`, a), s(`${S}/X`, x, true)],
        groups: [[u(`${S}/a`, await commit("a2", a), a), u(`${S}/X/y`, await commit("y"), null)]],
      }
    },
  },
  {
    key: "df-existing-child",
    cls: "server-reject",
    title: "D/F: group {advance a, create P} while out-of-group P/q exists",
    build: async (S) => {
      const a = await commit("a"),
        q = await commit("q")
      return {
        setup: [s(`${S}/a`, a), s(`${S}/P/q`, q, true)],
        groups: [[u(`${S}/a`, await commit("a2", a), a), u(`${S}/P`, await commit("p"), null)]],
      }
    },
  },
  {
    key: "df-within-group",
    cls: "server-reject",
    title: "D/F inside one group: {advance a, create Z, create Z/w}",
    build: async (S) => {
      const a = await commit("a")
      return {
        setup: [s(`${S}/a`, a)],
        groups: [
          [
            u(`${S}/a`, await commit("a2", a), a),
            u(`${S}/Z`, await commit("z"), null),
            u(`${S}/Z/w`, await commit("w"), null),
          ],
        ],
      }
    },
  },
  {
    key: "df-race",
    cls: "server-reject",
    title: "held group {advance a, create Q/r}; external creates out-of-group Q",
    build: async (S) => {
      const a = await commit("a")
      return {
        setup: [s(`${S}/a`, a)],
        groups: [[u(`${S}/a`, await commit("a2", a), a), u(`${S}/Q/r`, await commit("r"), null)]],
        external: [u(`${S}/Q`, await commit("q"), null)],
      }
    },
  },
  {
    key: "df-move-into-collision",
    cls: "server-reject",
    title: "move into D (with index advance) while out-of-group D/child exists",
    build: async (S) => {
      const src = await commit("src"),
        idx = await commit("idx"),
        child = await commit("child")
      return {
        setup: [s(`${S}/active/src`, src), s(`${S}/index`, idx), s(`${S}/D/child`, child, true)],
        groups: [
          [
            u(`${S}/active/src`, null, src),
            u(`${S}/D`, src, null),
            u(`${S}/index`, await commit("idx2", idx), idx),
          ],
        ],
      }
    },
  },
  {
    key: "df-delete-then-create-child",
    cls: "server-reject",
    title: "one group deletes X and creates X/y (move to a child path) with advance a",
    build: async (S) => {
      const a = await commit("a"),
        x = await commit("x")
      return {
        setup: [s(`${S}/a`, a), s(`${S}/X`, x)],
        groups: [
          [u(`${S}/a`, await commit("a2", a), a), u(`${S}/X`, null, x), u(`${S}/X/y`, x, null)],
        ],
      }
    },
  },
  {
    key: "long-component",
    cls: "server-reject",
    title:
      "group {advance a, create a ref with one 300-byte component} (valid per check-ref-format)",
    build: async (S) => {
      const a = await commit("a")
      return {
        setup: [s(`${S}/a`, a)],
        groups: [
          [
            u(`${S}/a`, await commit("a2", a), a),
            u(`${S}/${longComponent}`, await commit("l"), null),
          ],
        ],
      }
    },
  },
  {
    key: "large-file-policy",
    cls: "server-reject",
    githubOnly: true,
    title: "group {advance a to a commit with a 101 MiB file, advance b}: GitHub file-size policy",
    build: async (S) => {
      const a = await commit("a"),
        b = await commit("b")
      return {
        setup: [s(`${S}/a`, a), s(`${S}/b`, b)],
        groups: [
          [
            u(`${S}/a`, await commit("big", a, { bigFile: true }), a),
            u(`${S}/b`, await commit("b2", b), b),
          ],
        ],
      }
    },
  },
  {
    key: "policy-update-hook",
    cls: "server-reject",
    localOnly: true,
    title:
      "HERMETIC SUPPLEMENT (stock receive-pack, not GitHub): update hook refuses one ref of {advance a, create denied}",
    build: async (S) => {
      const a = await commit("a")
      return {
        setup: [s(`${S}/a`, a)],
        groups: [
          [u(`${S}/a`, await commit("a2", a), a), u(`${S}/denied`, await commit("d"), null)],
        ],
      }
    },
  },
  {
    key: "unfenced-move-dst-at-source",
    cls: "client-preflight",
    fenced: false,
    title:
      "UNFENCED move while out-of-group dst already exists at the moved commit (client 'up to date' skip)",
    build: async (S) => {
      const src = await commit("src")
      return {
        setup: [s(`${S}/active/src`, src), s(`${S}/archive/src`, src, true)],
        groups: [[u(`${S}/active/src`, null, src), u(`${S}/archive/src`, src, null)]],
      }
    },
  },
  {
    key: "unfenced-delete-with-stale-up-to-date",
    cls: "client-preflight",
    fenced: false,
    title:
      "UNFENCED {delete src, O:other with a STALE lease} while other is already at O (client skips the stale lease)",
    build: async (S) => {
      const src = await commit("src"),
        o = await commit("o")
      return {
        setup: [s(`${S}/active/src`, src), s(`${S}/other`, o)],
        groups: [[u(`${S}/active/src`, null, src), u(`${S}/other`, o, await commit("stale"))]],
      }
    },
  },
  {
    key: "fenced-move-dst-at-source",
    cls: "client-preflight",
    title: "the same move with GitDB's pre-push fence",
    build: async (S) => {
      const src = await commit("src")
      return {
        setup: [s(`${S}/active/src`, src), s(`${S}/archive/src`, src, true)],
        groups: [[u(`${S}/active/src`, null, src), u(`${S}/archive/src`, src, null)]],
      }
    },
  },
]

function u(ref, commitSha, expected) {
  return { ref, commit: commitSha, expected }
}
function s(ref, commitSha, outOfGroup = false) {
  return { ref, commit: commitSha, outOfGroup }
}
async function moveRace(S, external) {
  const src = await commit("src"),
    idx = await commit("idx")
  return {
    setup: [s(`${S}/active/src`, src), s(`${S}/index`, idx)],
    groups: [
      [
        u(`${S}/active/src`, null, src),
        u(`${S}/archive/src`, src, null),
        u(`${S}/index`, await commit("idx2", idx), idx),
      ],
    ],
    external: await external(src),
  }
}

function applyGroup(state, updates) {
  const next = { ...state }
  for (const up of updates) next[up.ref] = up.commit
  return next
}
const sameState = (x, y, refs) => refs.every((r) => (x[r] ?? null) === (y[r] ?? null))

async function runScenario(def, rep) {
  const S = `${NS}/${def.key}-r${rep}`
  const plan = await def.build(S)
  const fenced = def.fenced !== false
  const allRefs = [
    ...new Set([
      ...plan.setup.map((x) => x.ref),
      ...plan.groups.flat().map((x) => x.ref),
      ...(plan.external ?? []).map((x) => x.ref),
    ]),
  ].sort()
  const entry = {
    key: def.key,
    cls: def.cls,
    title: def.title,
    rep,
    subnamespace: `${S}/`,
    refs: allRefs,
  }
  log(`${def.key} r${rep}`)

  // Setup: one non-atomic fenced push, create-only leases, then exact read-back.
  if (plan.setup.length > 0) {
    const setup = await startPush({
      atomic: false,
      label: "setup",
      updates: plan.setup.map((x) => u(x.ref, x.commit, null)),
    })
    entry.setup = await setup.promise
    const readback = await lsRemote(plan.setup.map((x) => x.ref))
    if (!plan.setup.every((x) => readback[x.ref] === x.commit)) {
      entry.verdict = "SETUP FAILED"
      entry.setupReadback = readback
      return entry
    }
  }
  const before = await lsRemote(allRefs)
  entry.before = before
  const hold = (plan.external?.length ?? 0) > 0 || plan.groups.length > 1
  const pushes = []
  for (const [index, updates] of plan.groups.entries()) {
    pushes.push(await startPush({ fenced, hold, label: `group${index + 1}`, updates }))
  }
  let mid = before
  if (hold) {
    const held = await Promise.all(pushes.map(waitHeld))
    entry.held = held
    if (plan.external) {
      const ext = await startPush({ atomic: false, label: "external", updates: plan.external })
      entry.external = await ext.promise
    }
    mid = await lsRemote(allRefs)
    entry.mid = mid
    await Promise.all(pushes.map(release))
  }
  entry.groups = await Promise.all(pushes.map((p) => p.promise))
  const after = await lsRemote(allRefs)
  entry.after = after
  if (target === "github") {
    entry.afterRest = {}
    for (const ref of allRefs) entry.afterRest[ref] = await restRef(ref)
  }

  // Classify against every complete outcome.
  const candidates = [{ name: "nothing applied", state: mid }]
  for (const [i, updates] of plan.groups.entries()) {
    candidates.push({ name: `group${i + 1} applied whole`, state: applyGroup(mid, updates) })
  }
  const matches = candidates.filter((c) => sameState(c.state, after, allRefs)).map((c) => c.name)
  const outOfGroup = plan.setup.filter((x) => x.outOfGroup)
  const outOfGroupChanged = outOfGroup
    .filter((x) => !plan.groups.flat().some((g) => g.ref === x.ref))
    .filter((x) => after[x.ref] !== mid[x.ref])
  entry.outcome = matches.length > 0 ? matches.join(" | ") : "PARTIAL"
  entry.partial = matches.length === 0 || outOfGroupChanged.length > 0
  if (entry.partial) {
    entry.diff = allRefs
      .filter((r) => after[r] !== mid[r])
      .map((r) => ({ ref: r, mid: mid[r], after: after[r] }))
  }
  // A group that "applied" while one of its leases did not hold at the moment
  // it was sent (for example a client "up to date" skip) is unsafe too.
  entry.leaseViolations = []
  plan.groups.forEach((updates, i) => {
    if (!matches.includes(`group${i + 1} applied whole`)) return
    for (const up of updates) {
      if ((mid[up.ref] ?? null) !== (up.expected ?? null)) {
        entry.leaseViolations.push({
          group: i + 1,
          ref: up.ref,
          lease: up.expected,
          actual: mid[up.ref],
        })
      }
    }
  })
  // ACK reliability: the per-ref report versus whether that group really
  // applied (read-back). A success flag for a ref of a group that did not
  // apply is misleading even if another group wrote the same value.
  entry.ackMismatches = []
  plan.groups.forEach((updates, i) => {
    const result = entry.groups[i]
    const applied = matches.includes(`group${i + 1} applied whole`)
    for (const up of updates) {
      const status = result.statuses[up.ref]
      const reported = status !== undefined && OK_FLAGS.has(status.flag)
      const landed = entry.partial ? after[up.ref] === up.commit : applied
      if (reported !== landed && !(status?.flag === "=" && landed)) {
        entry.ackMismatches.push({
          group: i + 1,
          ref: up.ref,
          reported: status ?? null,
          landed,
          exitCode: result.code,
        })
      }
    }
    if ((result.code === 0) !== applied && !entry.partial) {
      entry.ackMismatches.push({ group: i + 1, exitCode: result.code, applied })
    }
  })
  return entry
}

// ---- protection / ruleset API availability (read-only GET) -----------------
async function probeProtectionApis() {
  const endpoints = [
    ["repository", ""],
    ["branch main", "/branches/main"],
    ["branch protection main", "/branches/main/protection"],
    ["protected branches", "/branches?protected=true&per_page=5"],
    ["rules for branch main", "/rules/branches/main"],
    ["rulesets", "/rulesets"],
  ]
  const results = []
  for (const [name, path] of endpoints) {
    const { body, status } = await rest(path)
    const summary =
      name === "repository"
        ? {
            private: body?.private,
            visibility: body?.visibility,
            defaultBranch: body?.default_branch,
            permissions: body?.permissions,
          }
        : name === "branch main"
          ? { protected: body?.protected, protectionEnabled: body?.protection?.enabled }
          : Array.isArray(body)
            ? { count: body.length, items: body.map((x) => x.name ?? x.type ?? null) }
            : { message: body?.message ?? null }
    results.push({ name, method: "GET", path: `/repos/{owner}/{repo}${path}`, status, summary })
  }
  const user = await rest("/user", { base: "https://api.github.com" })
  results.push({
    name: "authenticated user plan",
    method: "GET",
    path: "/user",
    status: user.status,
    summary: { plan: user.body?.plan?.name ?? null },
  })
  return results
}

// ---- cleanup ---------------------------------------------------------------
async function cleanup() {
  const listed = await listNamespace()
  const deletable = listed.filter((x) => owned.has(x.ref) && knownCommits.has(x.sha))
  const skipped = listed.filter((x) => !deletable.includes(x))
  const result = { listedBefore: listed.length, skipped, pushes: [] }
  for (let i = 0; i < deletable.length; i += 50) {
    const batch = deletable.slice(i, i + 50)
    const p = await startPush({
      atomic: false,
      label: "cleanup",
      updates: batch.map((x) => u(x.ref, null, x.sha)),
    })
    const r = await p.promise
    const deleted = batch.filter((x) => r.statuses[x.ref]?.flag === "-").length
    result.pushes.push({
      code: r.code,
      decidedBy: r.decidedBy,
      refs: batch.length,
      reportedDeleted: deleted,
      stderr: r.stderr,
    })
  }
  const remaining = await listNamespace()
  result.remainingLsRemote = remaining
  if (target === "github") {
    const m = await rest(`/git/matching-refs/${NS.slice("refs/".length)}/`)
    result.remainingRestMatchingRefs = Array.isArray(m.body) ? m.body.map((x) => x.ref) : m.status
    const sample = deletable.slice(0, 3).map((x) => x.ref)
    result.sampleRestExact = {}
    for (const ref of sample) result.sampleRestExact[ref] = await restRef(ref)
    result.sampleFreshFetch = {}
    for (const ref of sample) {
      const dir = await mkdtemp(join(scratch, "fetch-"))
      await git(dir, ["init", "--bare", "--quiet", dir])
      const f = await git(
        dir,
        ["fetch", "--no-tags", "--quiet", "--", remote, `+${ref}:refs/probe/f`],
        {
          allowFailure: true,
        },
      )
      result.sampleFreshFetch[ref] = { code: f.code, stderr: f.stderr }
    }
  }
  result.clean = remaining.length === 0 && skipped.length === 0
  return result
}

// ---- main ------------------------------------------------------------------
try {
  evidence.run.gitVersion = (await git(scratch, ["--version"])).stdout
  evidence.run.base = (await git(repoRoot, ["rev-parse", "HEAD"])).stdout
  await git(scratch, ["init", "--bare", "--quiet", work])
  await mkdir(hooks)
  await writeFile(
    join(hooks, "pre-push"),
    `#!/bin/sh
d="$GITDB_PROBE_GATE"
[ -n "$d" ] || exit 0
while read lref lsha rref rsha; do echo "$lsha $rref $rsha"; done | LC_ALL=C sort > "$d/sent"
if [ -f "$d/expected" ] && ! cmp -s "$d/sent" "$d/expected"; then
  echo "probe fence: the commands Git would send differ from the exact expected set" >&2
  exit 1
fi
if [ -f "$d/hold" ]; then
  touch "$d/held"; i=0
  while [ ! -f "$d/go" ]; do sleep 0.05; i=$((i+1)); [ $i -gt 2400 ] && { echo "probe gate timeout" >&2; exit 1; }; done
fi
exit 0
`,
  )
  await chmod(join(hooks, "pre-push"), 0o755)
  // Repository-local config, so a local receive-pack never inherits it.
  await git(work, ["config", "core.hooksPath", hooks])

  if (target === "local") {
    remote = join(scratch, "remote.git")
    await git(scratch, ["init", "--bare", "--quiet", `--ref-format=${refFormat}`, remote])
    await writeFile(
      join(remote, "hooks", "update"),
      `#!/bin/sh\ncase "$1" in */denied) echo "policy: $1 is denied" >&2; exit 1;; esac\nexit 0\n`,
    )
    await chmod(join(remote, "hooks", "update"), 0o755)
  } else {
    evidence.repository.before = await checkRepository({ owner, repo, token: credential.token })
    const listed = await listNamespace()
    const m = await rest(`/git/matching-refs/${NS.slice("refs/".length)}/`)
    evidence.preflight = {
      lsRemoteNamespace: listed,
      restMatchingRefs: { status: m.status, count: Array.isArray(m.body) ? m.body.length : null },
    }
    if (listed.length > 0 || (Array.isArray(m.body) && m.body.length > 0)) {
      throw new Error(`refusing to reuse populated namespace ${NS}/`)
    }
    evidence.protectionApis = await probeProtectionApis()
  }

  for (const def of SCENARIOS) {
    if (only && !only.includes(def.key)) continue
    if (def.localOnly && target !== "local") continue
    if (def.githubOnly && target !== "github") continue
    const n = def.key === "large-file-policy" ? 1 : reps
    for (let rep = 1; rep <= n; rep += 1) {
      try {
        evidence.scenarios.push(await runScenario(def, rep))
      } catch (error) {
        evidence.scenarios.push({ key: def.key, rep, error: redact(error.message) })
        if (String(error.message).startsWith("guard:")) throw error
      }
    }
  }

  evidence.cleanup = await cleanup()
  if (target === "github") {
    evidence.repository.after = await checkRepository({ owner, repo, token: credential.token })
  }

  const byKey = {}
  for (const sc of evidence.scenarios) {
    byKey[sc.key] ??= {
      cls: sc.cls,
      outcomes: {},
      partial: 0,
      ackMismatches: 0,
      decidedBy: {},
    }
    const k = byKey[sc.key]
    const o = sc.outcome ?? sc.verdict ?? `error: ${sc.error}`
    k.outcomes[o] = (k.outcomes[o] ?? 0) + 1
    if (sc.partial) k.partial += 1
    k.leaseViolations = (k.leaseViolations ?? 0) + (sc.leaseViolations?.length ?? 0)
    k.ackMismatches += sc.ackMismatches?.length ?? 0
    for (const g of sc.groups ?? []) k.decidedBy[g.decidedBy] = (k.decidedBy[g.decidedBy] ?? 0) + 1
  }
  evidence.summary = {
    partialPublications: evidence.scenarios
      .filter((x) => x.partial)
      .map((x) => `${x.key} r${x.rep}`),
    ackMismatches: evidence.scenarios
      .filter((x) => (x.ackMismatches?.length ?? 0) > 0)
      .map((x) => `${x.key} r${x.rep}`),
    byScenario: byKey,
    leaseViolations: evidence.scenarios
      .filter((x) => (x.leaseViolations?.length ?? 0) > 0)
      .map((x) => `${x.key} r${x.rep}`),
    cleanupClean: evidence.cleanup.clean,
  }
  evidence.run.finishedAt = new Date().toISOString()
  await mkdir(outDir, { recursive: true })
  const file = join(outDir, `${runId}-${target === "local" ? `local-${refFormat}` : "github"}.json`)
  const serialized = `${JSON.stringify(compactEvidence(evidence), null, 1)}\n`
  assertNoSecrets(serialized, [credential.token])
  await writeFile(file, serialized)
  log(`wrote ${file}`)
  log(
    JSON.stringify({
      partial: evidence.summary.partialPublications,
      ack: evidence.summary.ackMismatches,
      leaseViolations: evidence.summary.leaseViolations,
      clean: evidence.summary.cleanupClean,
    }),
  )
} finally {
  await rm(scratch, { force: true, recursive: true })
}
