import { GitPlumbingWorker } from "../../src/native-git/git-plumbing-worker.js"

const [gitDir, oid] = process.argv.slice(2)
if (gitDir === undefined || oid === undefined) {
  throw new Error("usage: plumbing-idle-exit-worker <gitDir> <oid>")
}

const worker = new GitPlumbingWorker({ gitDir, idleMs: 30_000 })
const obj = await worker.readObject(oid)
if (obj === null) {
  throw new Error(`missing object ${oid}`)
}
process.stdout.write(obj.content.toString("utf8"))
// Intentionally do NOT call worker.close(): idle stdio pipes and child must be
// unref()'d so Node exits immediately rather than waiting 30s.
