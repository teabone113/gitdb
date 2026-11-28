// Cold open: a fresh Node process with no module cache, no TLS connection pool and
// a new store instance. Configuration arrives via GITDB_BASELINE_CHILD (JSON,
// without credentials); the token, when needed, via GITDB_GITHUB_TOKEN. For the
// native target (#7) the parent passes a fresh, empty `cacheDir`, and Git
// processes are recorded by the spawn recorder.
import { performance } from "node:perf_hooks"
import { GitSpawnRecorder } from "../compare/git-recorder.mjs"
import { HttpRecorder } from "./instrumentation.mjs"
import { makeStoreFactory } from "./targets.mjs"
import { errorMessage, measureOpen } from "./workloads.mjs"

const config = JSON.parse(process.env.GITDB_BASELINE_CHILD ?? "{}")
const token = process.env.GITDB_GITHUB_TOKEN
const recorder =
  config.target === "github"
    ? new HttpRecorder({ prefix: config.prefix })
    : config.target === "native"
      ? await GitSpawnRecorder.create()
      : undefined
recorder?.install()

try {
  const { sample } = await measureOpen({
    expectedRows: config.expectedRows,
    makeStore: makeStoreFactory({ ...config, token }),
    recorder,
  })
  // Time since this process started, including Node startup and module loading.
  sample.childUptimeMs = performance.now()
  process.stdout.write(`${JSON.stringify({ ok: true, sample })}\n`)
} catch (error) {
  const events = recorder?.since(0) ?? []
  const key = recorder?.kind === "git" ? "gitCommands" : "requests"
  process.stdout.write(
    `${JSON.stringify({ error: errorMessage(error), ok: false, [key]: events })}\n`,
  )
}
