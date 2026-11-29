// Probabilistic stress of the same-cache boundary lock after the #13 review
// fix: the absent-ref directory race of `repro-absent-ref-lock-race.mjs`,
// driven through the production acquisition path `lockRefAt` (the function
// every sync and remote-authoritative publication calls) instead of raw Git.
//
//   corepack pnpm build && node scripts/revision-aware/stress-boundary-lock.mjs [--rounds 10] [--lockers 30] [--timeout-ms 60000]
//
// `lockers` concurrent calls per round lock the same ABSENT ref of one bare
// cache, hold the prepared lock 20 ms, and release it, as the reproducer does.
// A `gitBinary` wrapper runs the real Git and appends each lock transaction's
// stderr to a log, so the transient race messages Git still produces are
// counted next to the outcome lockRefAt returned for each call.
import { execFile } from "node:child_process"
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { performance } from "node:perf_hooks"
import { promisify } from "node:util"
import {
  ABSENT_REF_LOCK_ATTEMPTS,
  isAbsentRefDirectoryRace,
  isRefLockContention,
  lockRefAt,
} from "../../dist/src/native-git/native-git-publication.js"

const args = {}
for (let index = 2; index < process.argv.length; index += 2) {
  args[process.argv[index].replace(/^--/, "")] = process.argv[index + 1]
}
const rounds = Number(args.rounds ?? 10)
const lockers = Number(args.lockers ?? 30)
const timeoutMs = Number(args["timeout-ms"] ?? 60_000)

const run = promisify(execFile)
const root = await mkdtemp(join(tmpdir(), "gitdb-stress-lock-"))
const realGit = `${(await run("git", ["--exec-path"])).stdout.trim()}/git`
const cache = join(root, "cache.git")
await run(realGit, ["init", "--bare", "--quiet", cache])
const ref = "refs/gitdb/local/k/heads/ra/tasks/x/0"
// One file per non-empty stderr, so concurrent transactions never interleave.
const log = join(root, "stderr")
const wrapper = join(root, "git")
await mkdir(log)
await writeFile(
  wrapper,
  [
    "#!/bin/sh",
    "err=$(mktemp)",
    `'${realGit}' "$@" 2>"$err"`,
    "status=$?",
    `if [ -s "$err" ]; then cat "$err" >&2; mv "$err" "$(mktemp '${log}/e.XXXXXX')"; else rm -f "$err"; fi`,
    'exit "$status"',
    "",
  ].join("\n"),
)
await chmod(wrapper, 0o755)

const outcomes = {}
const latencies = []
const startedAt = performance.now()
try {
  for (let round = 0; round < rounds; round += 1) {
    await Promise.all(
      Array.from({ length: lockers }, async () => {
        const began = performance.now()
        let kind
        try {
          const lock = await lockRefAt(
            { args: ["--git-dir", cache], gitBinary: wrapper },
            { expected: null, ref, timeoutMs },
          )
          await new Promise((resolve) => setTimeout(resolve, 20))
          await lock.release()
          kind = "locked"
        } catch (error) {
          kind = `${error.name}: ${/persisted/.test(error.message) ? "race persisted" : error.message.slice(0, 100)}`
        }
        latencies.push(performance.now() - began)
        outcomes[kind] = (outcomes[kind] ?? 0) + 1
      }),
    )
  }
  const messages = []
  for (const name of await readdir(log)) {
    messages.push((await readFile(join(log, name), "utf8")).trim())
  }
  const stderr = {}
  for (const text of messages) {
    const kind = isAbsentRefDirectoryRace(text, ref)
      ? /No such file/.test(text)
        ? "absent-ref race: lock file ENOENT (re-acquired)"
        : "absent-ref race: unable to create directory (re-acquired)"
      : isRefLockContention(text)
        ? "File exists (timed out waiting)"
        : text.replaceAll(root, "<root>").slice(0, 400)
    stderr[kind] = (stderr[kind] ?? 0) + 1
  }
  latencies.sort((a, b) => a - b)
  const head = async (args) =>
    (await run("git", args, { cwd: new URL("../..", import.meta.url).pathname })).stdout.trim()
  const result = {
    attempts: rounds * lockers,
    command:
      `node scripts/revision-aware/stress-boundary-lock.mjs ${process.argv.slice(2).join(" ")}`.trim(),
    gitHead: await head(["rev-parse", "HEAD"]),
    productionRevision: await head(["log", "-1", "--format=%H", "--", "src"]),
    elapsedMs: Math.round(performance.now() - startedAt),
    git: (await run(realGit, ["--version"])).stdout.trim(),
    lockersPerRound: lockers,
    maxAttemptsPerLock: ABSENT_REF_LOCK_ATTEMPTS,
    outcomes,
    p95Ms: Math.round(latencies[Math.ceil(latencies.length * 0.95) - 1]),
    medianMs: Math.round(latencies[Math.floor(latencies.length / 2)]),
    rounds,
    stderrByKind: stderr,
    timeoutMs,
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  process.exitCode = outcomes.locked === rounds * lockers ? 0 : 1
} finally {
  await rm(root, { force: true, recursive: true })
}
