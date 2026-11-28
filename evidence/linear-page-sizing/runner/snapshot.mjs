// Writes the visible snapshot the baseline write workload produces: one everyMutation UPDATE.
const [checkout, ...dirs] = process.argv.slice(2)
const { GitDb } = await import(`${checkout}/dist/src/index.js`)
const { LocalPlaintextStore } = await import(`${checkout}/dist/src/storage/local-plaintext-store.js`)
for (const root of dirs) {
  const db = await GitDb.open({ snapshotPolicy: { mode: "everyMutation" }, store: new LocalPlaintextStore({ root }) })
  await db.execute("UPDATE items SET revision = 1 WHERE id = 'p0'")
  const snapshot = await new LocalPlaintextStore({ root }).readVisibleSnapshot()
  console.log(root.split("/").pop(), snapshot.sequence, snapshot.tables.map((t) => `${t.name}:${t.rows.length}`).join(","))
}
