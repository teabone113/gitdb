// Target selection, live safety and audit plumbing shared by the Phase 4
// group publication and factory benchmarks (bench-group-publication.mjs,
// bench-factory.mjs).
//
// Targets (`--target`):
// - `local` (default): the historical hermetic run, unchanged. This module is
//   not involved beyond argument parsing.
// - `rehearsal`: the live pipeline below, end to end, against a temporary
//   local reftable bare remote (file://) that also carries a default branch
//   and unrelated refs outside the run namespace. No credential, no REST.
// - `github`: the live pipeline against the private teabone113/gitdb_store
//   only. Explicit: `--target github`, GITDB_BASELINE_OWNER=teabone113,
//   GITDB_BASELINE_REPO=gitdb_store, `--run-id <id>` and
//   `--max-live-refs <n>` are all required.
//
// Live pipeline (rehearsal and github), in this order:
// 1. Arguments: run id (one ref component), ref budget: the refs the run
//    will create must not exceed `--max-live-refs`.
// 2. Gate: the real publisher's admission check (`NativeGitGroupPublisher`,
//    `admit`), with the store/publisher options of `GITHUB_GROUP_OPT_IN`
//    below, for two participant refs of the run namespace on a scratch
//    cache. Local only (Git configuration): zero network operations, no
//    credential. A refusal stops the run here; nothing is read from or
//    written to the remote. Today GitHub is refused (`provider`), so a
//    `--target github` run records `status: "blocked"` and exits 2.
// 3. Credential (github): `GITDB_GITHUB_TOKEN` or `gh auth token`, held in
//    this process and handed to Git only through the environment-reading
//    credential helper of scripts/compare/native-env.mjs. It never enters a
//    URL, a process argument or the evidence (scanned before writing).
// 4. Preflight: REST identity exactly teabone113/gitdb_store and
//    `private: true` (github); the run namespace
//    `refs/gitdb-bench-live/<run id>/` empty through `ls-remote` (and REST
//    `matching-refs` on github); a snapshot of every remote ref outside the
//    namespace (default branch included).
// 5. The benchmark creates only refs inside the namespace, each by GitDB's
//    conditional initialization (create-only lease, `--force-with-lease=<ref>:`),
//    then advances them only by leased GitDB writes. No ref outside the
//    namespace is ever named in a push; nothing is deleted or forced.
// 6. Final checks: identity and `private` again (github), every ref outside
//    the namespace unchanged, the namespace holds exactly the planned refs,
//    `ls-remote` and REST agree (github).
//
// `--preflight-only` stops after step 4 and writes nothing to the remote.
import { execFile, spawn } from "node:child_process"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { checkRepository, validateRunId } from "../baseline/remote.mjs"
import { resolveGitHubToken } from "../baseline/targets.mjs"
import { applyNativeGitEnv, httpsRemote } from "../compare/native-env.mjs"

const run = promisify(execFile)

export const LIVE_OWNER = "teabone113"
export const LIVE_REPO = "gitdb_store"
export const LIVE_NAMESPACE_ROOT = "refs/gitdb-bench-live/"
export const TARGETS = ["local", "rehearsal", "github"]

/**
 * Wiring point for the production GitHub group-publication opt-in, which is
 * being specified in another lane. Fill in whichever slots the final API
 * uses once it is known; until then every slot is `null` and the real
 * admission check refuses GitHub (`provider`), so no live group is sent.
 *
 * - `storeOptions`: merged into every `NativeGitPlaintextStore` the live
 *   benchmarks construct (participants, controls, audit opens).
 * - `publisherOptions`: passed to `new NativeGitGroupPublisher(...)` in the
 *   publication benchmark and the gate.
 * - `transactAcrossOptions`: passed as the third argument of
 *   `transactAcross` in the factory benchmark.
 *
 * Applied only for `--target github`; `local` and `rehearsal` never use it.
 * The harness must not weaken or bypass the publisher's checks: the gate
 * above is the publisher's own admission.
 */
export const GITHUB_GROUP_OPT_IN = Object.freeze({
  publisherOptions: null,
  storeOptions: null,
  transactAcrossOptions: null,
})

export function parseTargetArgs(option, flag) {
  const target = option("--target", "local")
  if (!TARGETS.includes(target)) {
    throw new Error(`--target must be one of ${TARGETS.join(", ")}`)
  }
  const live = target !== "local"
  const rawId = option("--run-id", null)
  if (target === "github" && rawId === null) throw new Error("--target github requires --run-id")
  const runId = live
    ? validateRunId(rawId ?? `rehearsal-${Date.now().toString(36)}`)
    : rawId === null
      ? null
      : validateRunId(rawId)
  const rawMax = option("--max-live-refs", null)
  if (target === "github" && rawMax === null) {
    throw new Error("--target github requires an explicit --max-live-refs budget")
  }
  const maxLiveRefs = rawMax === null ? Number.POSITIVE_INFINITY : Number(rawMax)
  if (rawMax !== null && (!/^[1-9][0-9]*$/.test(rawMax) || !Number.isSafeInteger(maxLiveRefs))) {
    throw new Error("--max-live-refs must be a positive integer")
  }
  const preflightOnly = flag("--preflight-only")
  if (preflightOnly && !live) throw new Error("--preflight-only needs --target rehearsal|github")
  return { live, maxLiveRefs, preflightOnly, runId, target }
}

/** The run's namespace and the bench's sub-namespace inside it. */
export function liveNamespace(runId, bench) {
  validateRunId(runId)
  if (!/^[a-z][a-z0-9-]*$/.test(bench)) throw new Error(`invalid bench name ${bench}`)
  const run = `${LIVE_NAMESPACE_ROOT}${runId}/`
  return { bench: `${run}${bench}/`, run }
}

export function assertInNamespace(ref, namespace) {
  if (typeof ref !== "string" || !ref.startsWith(namespace) || ref.includes("..")) {
    throw new Error(`refusing to name ${ref} outside the run namespace ${namespace}`)
  }
  return ref
}

export function assertRefBudget(planned, maxLiveRefs) {
  if (planned > maxLiveRefs) {
    throw new Error(
      `the run would create ${planned} refs, above --max-live-refs ${maxLiveRefs}; nothing was written`,
    )
  }
}

export function liveOptIn(target) {
  const slot = (value) => (target === "github" && value !== null ? value : undefined)
  return {
    publisherOptions: slot(GITHUB_GROUP_OPT_IN.publisherOptions),
    storeOptions: slot(GITHUB_GROUP_OPT_IN.storeOptions) ?? {},
    transactAcrossOptions: slot(GITHUB_GROUP_OPT_IN.transactAcrossOptions),
    wired: Object.fromEntries(
      Object.entries(GITHUB_GROUP_OPT_IN).map(([key, value]) => [key, value !== null]),
    ),
  }
}

export class LiveGateRefused extends Error {
  constructor(gate) {
    super(`live gate refused the group transport (${gate.requirement}): ${gate.message}`)
    this.gate = gate
  }
}

const NETWORK = /(?:^| )(fetch|push|ls-remote|clone|upload-pack|receive-pack)(?: |$)/

/**
 * Prepares a live (or rehearsal) target through step 4 above. Returns the
 * remote, the store options and a context with `finalCheck`, `remoteRefs`
 * and `auditMirror`. Throws `LiveGateRefused` when the gate refuses.
 */
export async function prepareLiveTarget(input) {
  const { target, runId, bench, plannedRefs, maxLiveRefs, scratch, realGit, wrapper, lib } = input
  const ns = liveNamespace(runId, bench)
  for (const ref of plannedRefs) assertInNamespace(ref, ns.bench)
  assertRefBudget(plannedRefs.length, maxLiveRefs)
  const optIn = liveOptIn(target)
  const git = async (argv, options = {}) =>
    (await run(realGit, argv, { cwd: scratch, maxBuffer: 64 * 1024 * 1024, ...options })).stdout

  let remote
  let owner = null
  let repo = null
  if (target === "github") {
    owner = process.env.GITDB_BASELINE_OWNER?.trim() ?? ""
    repo = process.env.GITDB_BASELINE_REPO?.trim() ?? ""
    if (owner !== LIVE_OWNER || repo !== LIVE_REPO) {
      throw new Error(`the live target is only the private ${LIVE_OWNER}/${LIVE_REPO}`)
    }
    remote = httpsRemote({ owner, repo })
  } else {
    // `rehearsalRemoteDir` (tests only) reuses an existing local bare remote.
    remote = `file://${input.rehearsalRemoteDir ?? (await rehearsalRemote({ git, scratch }))}`
  }

  // 2. Gate: the publisher's own admission, local only.
  const gateCache = join(scratch, "gate-cache.git")
  await git(["init", "--bare", "--quiet", gateCache])
  const logFile = input.logFile
  const linesOf = async () => {
    try {
      return (await readFile(logFile, "utf8")).split("\n").filter(Boolean)
    } catch {
      return []
    }
  }
  const before = (await linesOf()).length
  const gateStores = plannedRefs.slice(0, 2).map(
    (ref) =>
      new lib.NativeGitPlaintextStore({
        cacheDir: gateCache,
        gitBinary: wrapper,
        publication: "remoteAuthoritative",
        ref,
        remote,
        ...optIn.storeOptions,
      }),
  )
  let gate
  try {
    await new lib.NativeGitGroupPublisher(optIn.publisherOptions).admit({
      cache: gateCache,
      participants: gateStores.map((store, index) => ({
        alias: `p${index}`,
        prefix: store.prefix,
        ref: store.ref,
        store,
      })),
      repository: "(not used by the admission check)",
    })
    gate = { certified: true }
  } catch (error) {
    if (!(error instanceof lib.GitDbGroupTransportUnsupportedError)) throw error
    gate = { certified: false, message: error.message, requirement: error.requirement }
  }
  const gateLines = (await linesOf()).slice(before)
  gate.networkOperations = gateLines.filter((line) => NETWORK.test(line)).length
  gate.pushes = gateLines.filter((line) => / push /.test(` ${line} `)).length
  gate.optInWired = optIn.wired
  const context = {
    gate,
    namespace: ns,
    optIn,
    plannedRefs: [...plannedRefs],
    remote,
    remoteLabel: target === "github" ? remote : "file://<scratch>/rehearsal-remote.git",
    target,
  }
  if (!gate.certified) throw new LiveGateRefused(gate)

  // 3. Credential.
  let credential = null
  if (target === "github") {
    context.gitEnvKeys = applyNativeGitEnv()
    credential = resolveGitHubToken()
    process.env.GITDB_GITHUB_TOKEN = credential.token
    context.credentialSource = credential.source
  }
  context.secrets = credential === null ? [] : [credential.token]

  const lsRemote = async (patterns) =>
    (await git(["ls-remote", "--refs", "--", remote, ...patterns]))
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("\t"))
      .map(([sha, ref]) => [ref, sha])
  const rest = async (path) => {
    const response = await fetch(`https://api.github.com/repos/${owner}/${repo}${path}`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${credential.token}`,
        "x-github-api-version": "2022-11-28",
      },
    })
    return { body: await response.json().catch(() => null), status: response.status }
  }
  const namespaceState = async () => {
    const transport = Object.fromEntries(
      (await lsRemote([`${ns.run}*`])).filter(([ref]) => ref.startsWith(ns.run)),
    )
    if (target !== "github") return { lsRemote: transport }
    const matching = await rest(`/git/matching-refs/${ns.run.slice("refs/".length)}`)
    return {
      lsRemote: transport,
      rest: Array.isArray(matching.body)
        ? Object.fromEntries(matching.body.map((entry) => [entry.ref, entry.object?.sha]))
        : { status: matching.status },
    }
  }
  const outside = async () =>
    Object.fromEntries((await lsRemote([])).filter(([ref]) => !ref.startsWith(ns.run)))

  // 4. Preflight.
  const repository = {}
  if (target === "github") {
    repository.before = await checkRepository({ owner, repo, token: credential.token })
  }
  const preflight = await namespaceState()
  if (
    Object.keys(preflight.lsRemote).length > 0 ||
    (preflight.rest !== undefined &&
      ("status" in preflight.rest || Object.keys(preflight.rest).length > 0))
  ) {
    throw new Error(`refusing to use populated or unreadable namespace ${ns.run}`)
  }
  const outsideBefore = await outside()
  context.preflight = {
    namespaceEmpty: true,
    outsideRefs: Object.keys(outsideBefore).length,
    repository: repository.before ?? null,
  }

  context.remoteRefs = async (prefix) =>
    Object.fromEntries(
      (await lsRemote([`${assertInNamespace(prefix, ns.run)}*`])).filter(([ref]) =>
        ref.startsWith(prefix),
      ),
    )

  /** A read-only bare mirror of the run namespace, for cold `git log` audits. */
  context.auditMirror = async () => {
    const dir = await mkdtemp(join(scratch, "audit-mirror-"))
    await git(["init", "--bare", "--quiet", dir])
    await git([
      "--git-dir",
      dir,
      "fetch",
      "--quiet",
      "--no-tags",
      "--",
      remote,
      `+${ns.run}*:${ns.run}*`,
    ])
    return dir
  }

  // 6. Final checks.
  context.finalCheck = async () => {
    const problems = []
    if (target === "github") {
      repository.after = await checkRepository({ owner, repo, token: credential.token })
    }
    const outsideAfter = await outside()
    const changedOutside = [
      ...new Set([...Object.keys(outsideBefore), ...Object.keys(outsideAfter)]),
    ].filter((ref) => outsideBefore[ref] !== outsideAfter[ref])
    if (changedOutside.length > 0) {
      problems.push(`${changedOutside.length} refs outside the namespace changed`)
    }
    const final = await namespaceState()
    const created = Object.keys(final.lsRemote).sort()
    const unexpected = created.filter((ref) => !plannedRefs.includes(ref))
    const missing = plannedRefs.filter((ref) => !Object.hasOwn(final.lsRemote, ref))
    if (unexpected.length > 0) problems.push(`unexpected refs in the namespace: ${unexpected}`)
    if (missing.length > 0) problems.push(`missing planned refs in the namespace: ${missing}`)
    if (final.rest !== undefined) {
      if (
        "status" in final.rest ||
        JSON.stringify(Object.keys(final.rest).sort()) !== JSON.stringify(created) ||
        created.some((ref) => final.rest[ref] !== final.lsRemote[ref])
      ) {
        problems.push("ls-remote and REST disagree on the namespace")
      }
    }
    return {
      changedOutside: changedOutside.length,
      createdRefs: created.length,
      healthy: problems.length === 0,
      missingRefs: missing.length,
      problems,
      repository: repository.after ?? null,
      unexpectedRefs: unexpected.length,
    }
  }
  return context
}

/** A local reftable bare remote shaped like the live repository: a default branch and unrelated refs. */
async function rehearsalRemote({ git, scratch }) {
  const dir = join(scratch, "rehearsal-remote.git")
  await git(["init", "--bare", "--quiet", "--initial-branch=main", "--ref-format=reftable", dir])
  const work = join(scratch, "rehearsal-seed")
  await git(["init", "--quiet", "--initial-branch=main", work])
  await writeFile(join(work, "README.md"), "# rehearsal fixture\n")
  await git(["-C", work, "add", "."])
  await git(["-C", work, "commit", "--quiet", "-m", "initial"])
  await git(["-C", work, "push", "--quiet", dir, "main"])
  const head = (await git(["--git-dir", dir, "rev-parse", "refs/heads/main"])).trim()
  for (let i = 0; i < 20; i += 1) {
    await git(["--git-dir", dir, "update-ref", `refs/gitdb-bench/other/o${i}`, head])
  }
  return dir
}

/** Evidence file name for a run. */
export function evidenceName({ target, runId, stamp, suffix }) {
  return target === "local" ? `${stamp}-local-${suffix}.json` : `${runId}-${target}-${suffix}.json`
}

/**
 * Bytes of the thin pack a push of `pairs` ([before, after] revisions) would
 * send from `cacheDir` to a remote that holds every `before` (the pack
 * `git push` builds), reconstructed locally after the fact. Not wire bytes:
 * protocol framing, ref negotiation and HTTP overhead are excluded.
 */
export async function reconstructedPackBytes(realGit, cacheDir, pairs) {
  const input = pairs
    .flatMap(([before, after]) => [after, ...(before ? [`^${before}`] : [])])
    .join("\n")
  return await new Promise((resolvePromise, reject) => {
    const child = spawn(
      realGit,
      ["--git-dir", cacheDir, "pack-objects", "--revs", "--thin", "--stdout", "-q"],
      { stdio: ["pipe", "pipe", "ignore"] },
    )
    let bytes = 0
    child.stdout.on("data", (chunk) => {
      bytes += chunk.length
    })
    child.on("error", reject)
    child.on("close", (code) =>
      code === 0 ? resolvePromise(bytes) : reject(new Error(`pack-objects exited ${code}`)),
    )
    child.stdin.end(`${input}\n`)
  })
}
