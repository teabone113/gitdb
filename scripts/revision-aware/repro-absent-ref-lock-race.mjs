// Minimal reproducer (#13 finding): a remote-authoritative publication locks
// the cache's local-first ref `refs/gitdb/local/<remote key>/heads/<branch>`
// (absent unless local-first work exists) with a prepared `git update-ref`
// transaction. When several processes sharing one cache lock that ABSENT
// loose ref at once, an aborting locker removes the empty parent directories
// while another creates its lock file, and Git fails with
// "Unable to create '...lock': No such file or directory" or
// "unable to create directory for ...". `isRefLockContention` only recognizes
// "File exists", so `lockRefAt` throws an untyped GitDbStorageError and the
// write fails closed ("nothing was published") instead of waiting on the
// same-cache lock and reaching the typed conflict. Safe, but untyped.
//
//   corepack pnpm build && node scripts/revision-aware/repro-absent-ref-lock-race.mjs
import { execFile, spawn } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { isRefLockContention } from "../../dist/src/native-git/native-git-publication.js"

const run = promisify(execFile)
const root = await mkdtemp(join(tmpdir(), "gitdb-repro-lock-"))
const gitBinary = `${(await run("git", ["--exec-path"])).stdout.trim()}/git`
const cache = join(root, "cache.git")
await run(gitBinary, ["init", "--bare", "--quiet", cache])
const ref = "refs/gitdb/local/k/heads/ra/tasks/x/0"

// The same transaction lockRefAt holds: verify absent, prepare, then abort.
const lockOnce = () =>
  new Promise((resolve) => {
    const child = spawn(
      gitBinary,
      ["--git-dir", cache, "-c", "core.filesRefLockTimeout=60000", "update-ref", "--stdin"],
      { stdio: ["pipe", "pipe", "pipe"] },
    )
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => {
      stdout += chunk
      if (/^prepare: ok$/m.test(stdout)) setTimeout(() => child.stdin.end(), 20)
    })
    child.stderr.on("data", (chunk) => {
      stderr += chunk
    })
    child.on("close", () => resolve(stderr.trim()))
    child.stdin.write(`start\nverify ${ref}\nprepare\n`)
  })

const failures = {}
try {
  for (let round = 0; round < 10; round += 1) {
    const results = await Promise.all(Array.from({ length: 30 }, lockOnce))
    for (const stderr of results.filter((text) => text !== "")) {
      const kind = /No such file or directory/.test(stderr)
        ? "lock file: No such file or directory"
        : /unable to create directory/.test(stderr)
          ? "unable to create directory"
          : /File exists/.test(stderr)
            ? "File exists"
            : stderr.slice(0, 80)
      const key = `${kind} (classified as contention: ${isRefLockContention(stderr)})`
      failures[key] = (failures[key] ?? 0) + 1
    }
  }
  process.stdout.write(`${JSON.stringify({ attempts: 300, failures }, null, 2)}\n`)
  process.exitCode = Object.keys(failures).some((key) => key.endsWith("false)")) ? 0 : 1
} finally {
  await rm(root, { force: true, recursive: true })
}
