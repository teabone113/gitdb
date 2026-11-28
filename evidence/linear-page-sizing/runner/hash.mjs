// Hashes every snapshot entry (path + content) from one build's unmodified encoder.
import { createHash } from "node:crypto"
const [checkout, ...dirs] = process.argv.slice(2)
const { githubVisibleSnapshotEntries } = await import(`${checkout}/dist/src/github/github-visible-snapshot.js`)
const { LocalPlaintextStore } = await import(`${checkout}/dist/src/storage/local-plaintext-store.js`)
const { DEFAULT_VISIBLE_SNAPSHOT_PAGE_SIZE_BYTES } = await import(`${checkout}/dist/src/storage/visible-pages.js`)
for (const root of dirs) {
  const snapshot = await new LocalPlaintextStore({ root }).readVisibleSnapshot()
  for (const budget of [DEFAULT_VISIBLE_SNAPSHOT_PAGE_SIZE_BYTES, 65_536]) {
    const entries = githubVisibleSnapshotEntries("gitdb/v1", snapshot, budget)
    const hash = createHash("sha256")
    for (const entry of entries) hash.update(`${entry.path}\0${entry.content}\0`)
    console.log(JSON.stringify({ budget, digest: hash.digest("hex"), fixture: root.split("/").pop(), files: entries.length }))
  }
}
