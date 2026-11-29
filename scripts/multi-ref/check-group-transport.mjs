// Non-mutating guard check of the #31 group transport certification.
//
//   corepack pnpm build && node scripts/multi-ref/check-group-transport.mjs [--out evidence/multi-ref]
//
// Runs the admission check `transactAcross` runs before any callback
// (`NativeGitGroupPublisher.admit`) for two participant refs on:
// - the private GitHub test repository (GITDB_BASELINE_OWNER /
//   GITDB_BASELINE_REPO, default teabone113/gitdb_store) over HTTPS and SSH
//   spellings, and through a named remote;
// - a hermetic local reftable bare repository (the certified control) and a
//   hermetic local files-backend bare repository (refused control).
//
// Nothing is fetched, pushed or listed: the check is local (Git
// configuration and, for local repositories, the repository on disk). A
// logging `gitBinary` wrapper records every Git process, and the script
// fails unless no network operation and no push ran. No credential is used
// or needed; no GitHub ref, permission or setting is read or changed.
import { execFile } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const run = promisify(execFile)
const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)))
const args = process.argv.slice(2)
const option = (name, fallback) => {
  const index = args.indexOf(name)
  return index === -1 ? fallback : args[index + 1]
}
const outDir = resolve(repoRoot, option("--out", "evidence/multi-ref"))
const owner = process.env.GITDB_BASELINE_OWNER ?? "teabone113"
const repo = process.env.GITDB_BASELINE_REPO ?? "gitdb_store"

const dist = resolve(repoRoot, "dist")
const { NativeGitPlaintextStore, GitDbGroupTransportUnsupportedError } = await import(
  `${dist}/src/index.js`
)
const { NativeGitGroupPublisher } = await import(
  `${dist}/src/native-git/native-git-group-publication.js`
)

Object.assign(process.env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" })
const scratch = await mkdtemp(join(tmpdir(), "gitdb-group-transport-check-"))
const log = join(scratch, "git.log")
const wrapper = join(scratch, "git-wrapper.sh")
const realGit = (await run("sh", ["-c", "command -v git"])).stdout.trim()
await writeFile(wrapper, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${realGit}' "$@"\n`)
await chmod(wrapper, 0o755)
const git = async (gitArgs) => (await run(realGit, gitArgs)).stdout.trim()
const NETWORK = /(?:^| )(fetch|push|ls-remote|clone|upload-pack|receive-pack)(?: |$)/

const reftable = join(scratch, "reftable.git")
const files = join(scratch, "files.git")
await git(["init", "--bare", "--quiet", "--ref-format=reftable", reftable])
await git(["init", "--bare", "--quiet", "--ref-format=files", files])

const refs = ["refs/gitdb-group-guard/check/a", "refs/gitdb-group-guard/check/b"]
const targets = [
  { label: "GitHub HTTPS", remote: `https://github.com/${owner}/${repo}.git` },
  { label: "GitHub SSH (scp-like)", remote: `git@github.com:${owner}/${repo}.git` },
  { label: "GitHub SSH URL", remote: `ssh://git@github.com/${owner}/${repo}.git` },
  {
    label: "GitHub through named remote origin",
    named: `https://github.com/${owner}/${repo}.git`,
    remote: "origin",
  },
  { label: "local files backend (control)", remote: `file://${files}` },
  { label: "local reftable (certified control)", remote: `file://${reftable}` },
]

const checks = []
for (const target of targets) {
  const cacheDir = join(scratch, `cache-${checks.length}.git`)
  await git(["init", "--bare", "--quiet", cacheDir])
  if (target.named !== undefined)
    await git(["--git-dir", cacheDir, "remote", "add", "origin", target.named])
  const before = (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).length
  const stores = refs.map(
    (ref) =>
      new NativeGitPlaintextStore({
        cacheDir,
        gitBinary: wrapper,
        publication: "remoteAuthoritative",
        ref,
        remote: target.remote,
      }),
  )
  let result
  try {
    await new NativeGitGroupPublisher().admit({
      cache: cacheDir,
      participants: stores.map((store, index) => ({
        alias: `p${index}`,
        prefix: store.prefix,
        ref: store.ref,
        store,
      })),
      repository: "(not used by the admission check)",
    })
    result = { certified: true }
  } catch (error) {
    if (!(error instanceof GitDbGroupTransportUnsupportedError)) throw error
    result = { certified: false, message: error.message, requirement: error.requirement }
  }
  const lines = (await readFile(log, "utf8")).split("\n").filter(Boolean).slice(before)
  checks.push({
    ...result,
    gitProcesses: lines.map((line) => line.replace(scratch, "<scratch>")),
    label: target.label,
    networkOperations: lines.filter((line) => NETWORK.test(line)).length,
    pushes: lines.filter((line) => / push /.test(` ${line} `)).length,
    remote: target.remote.startsWith("file://") ? "file://<scratch>/..." : target.remote,
  })
}

for (const check of checks) {
  console.error(
    `${check.label}: ${check.certified ? "certified" : `refused (${check.requirement})`}; network ${check.networkOperations}, pushes ${check.pushes}`,
  )
}
const ok =
  checks.every((check) => check.networkOperations === 0 && check.pushes === 0) &&
  checks
    .filter((check) => check.label.startsWith("GitHub"))
    .every((check) => check.requirement === "provider") &&
  checks.find((check) => check.label.startsWith("local files"))?.requirement === "refStorage" &&
  checks.find((check) => check.label.startsWith("local reftable"))?.certified === true

const revision = await git(["-C", repoRoot, "rev-parse", "HEAD"])
const dirty = (await git(["-C", repoRoot, "status", "--porcelain", "--", "src"])) !== ""
const stamp = new Date()
  .toISOString()
  .replace(/[-:]/g, "")
  .replace(/\.\d+Z$/, "Z")
await mkdir(outDir, { recursive: true })
const file = join(outDir, `${stamp}-group-transport-guard.json`)
await writeFile(
  file,
  `${JSON.stringify(
    {
      checks,
      command: "node scripts/multi-ref/check-group-transport.mjs",
      git: await git(["--version"]),
      node: process.version,
      ok,
      priorLiveEvidence: [
        "evidence/full-ref/ (runs 20261129T0105Z-fullref, 20261129T0112Z-fullref, 20261129T0120Z-fullref: probe 11 partial atomic push with a hidden ref; probe 12 unreliable per-ref report)",
      ],
      revision,
      worktreeDirty: dirty,
    },
    null,
    2,
  )}\n`,
)
await rm(scratch, { force: true, recursive: true })
console.log(file)
if (!ok) process.exitCode = 1
