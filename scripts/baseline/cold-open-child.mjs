// Cold open: a fresh Node process with no module cache, no TLS connection pool and
// a new store instance. Configuration arrives via GITDB_BASELINE_CHILD (JSON,
// without credentials); the token, when needed, via GITDB_GITHUB_TOKEN.
import { performance } from "node:perf_hooks"
import { HttpRecorder } from "./instrumentation.mjs"
import { makeStoreFactory } from "./targets.mjs"
import { errorMessage, measureOpen } from "./workloads.mjs"

const config = JSON.parse(process.env.GITDB_BASELINE_CHILD ?? "{}")
const token = process.env.GITDB_GITHUB_TOKEN
const recorder =
  config.target === "github" ? new HttpRecorder({ prefix: config.prefix }) : undefined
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
  const requests = recorder?.since(0) ?? []
  process.stdout.write(`${JSON.stringify({ error: errorMessage(error), ok: false, requests })}\n`)
}
