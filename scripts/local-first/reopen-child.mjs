// Process-restart reopen for the local-first benchmark (#20): a fresh Node
// process opens a store on an already primed cache and counts rows. Config via
// GITDB_LF_CHILD (JSON, no credentials). Every Git process is recorded with the
// code path that spawned it, so a local-first reopen can be shown to run no
// network operation. In automatic mode the child also waits for the resumed
// background publication of pending work and reports how long it took.
import { performance } from "node:perf_hooks"
import { NativeGitPlaintextStore } from "../../dist/src/native-git/native-git-plaintext-store.js"
import { errorMessage, measureOpen } from "../baseline/workloads.mjs"
import { GitSpawnRecorder } from "../compare/git-recorder.mjs"
import { captureOrigin, networkSplit } from "./lf-stats.mjs"

const config = JSON.parse(process.env.GITDB_LF_CHILD ?? "{}")
const recorder = await GitSpawnRecorder.create({ origin: captureOrigin })
recorder.install()
const cycles = []
let store
try {
  const makeStore = () => {
    store = new NativeGitPlaintextStore({
      branch: config.branch,
      cacheDir: config.cacheDir,
      ...(config.gitBinary ? { gitBinary: config.gitBinary } : {}),
      identity: config.identity,
      prefix: config.prefix,
      remote: config.remote,
      ...(config.mode === "sync"
        ? {}
        : {
            bootstrap: "remote",
            publication: "localFirst",
            synchronization:
              config.mode === "automatic"
                ? {
                    mode: "automatic",
                    onCycle: (event) =>
                      cycles.push({ at: performance.now(), status: event.publication.status }),
                  }
                : { mode: "manual" },
          }),
    })
    return store
  }
  const { sample } = await measureOpen({ expectedRows: config.expectedRows, makeStore, recorder })
  const openedAt = performance.now()
  const openNetwork = networkSplit(sample.gitCommands)
  const status = config.mode === "sync" ? null : await store.readSyncStatus()
  let resumed = null
  if (config.mode === "automatic" && status?.pending) {
    const deadline = performance.now() + (config.timeoutMs ?? 120_000)
    while (!cycles.some((cycle) => cycle.status === "confirmed")) {
      if (performance.now() > deadline) break
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    const confirmed = cycles.find((cycle) => cycle.status === "confirmed")
    resumed = {
      confirmed: confirmed !== undefined,
      cycles: cycles.map((cycle) => cycle.status),
      msAfterOpen: confirmed === undefined ? null : confirmed.at - openedAt,
    }
  }
  if (config.mode !== "sync") await store.stopSynchronization()
  sample.childUptimeMs = performance.now()
  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      sample: {
        ...sample,
        network: openNetwork,
        pendingAtOpen: status === null ? null : status.pendingCommits,
        resumed,
      },
    })}\n`,
  )
} catch (error) {
  process.stdout.write(
    `${JSON.stringify({ error: errorMessage(error), gitCommands: recorder.since(0), ok: false })}\n`,
  )
}
