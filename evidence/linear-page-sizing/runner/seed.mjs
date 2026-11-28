// Seeds baseline profiles with the unmodified fixtures.mjs from the given checkout.
const [checkout, outDir, ...ids] = process.argv.slice(2)
const { seedFixture } = await import(`${checkout}/scripts/baseline/fixtures.mjs`)
const { profileById } = await import(`${checkout}/scripts/baseline/profiles.mjs`)
for (const id of ids) {
  const profile = profileById(id)
  const result = await seedFixture({ directory: `${outDir}/${id}`, profile })
  console.log(JSON.stringify({ id, ...result }))
}
