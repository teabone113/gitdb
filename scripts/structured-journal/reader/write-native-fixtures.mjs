// Writes structured-journal databases with GitDB's own writer, as stored files,
// for the independent Python reader (#37) to replay. Local and synthetic only:
// temporary bare remotes over file://, no network, no credentials, no user Git
// configuration.
//
//   corepack pnpm build
//   node scripts/structured-journal/reader/write-native-fixtures.mjs workloads <out-dir>
//   node scripts/structured-journal/reader/write-native-fixtures.mjs plan <out-dir> \
//     --rows 100,10000,100000 --segments 10,100,1000 [--policies never,checkpoint,tail]
//
// `workloads`: a few workloads through the native Git store (`sync`
// publication) under several snapshot policies; each database's files are
// read back from the bare remote with Git plumbing (never through GitDB) into
// <out-dir>/<name>/ (the database prefix), with <out-dir>/<name>.expected.json
// holding the writer's sequence and logical-state digest
// (`GitDbEngine.logicalStateDigest()`).
//
// `plan`: the #3/#34 commit plan (scripts/baseline/profiles.mjs) for every
// rows x segments x policy, written exactly as run-replay.mjs writes its
// structured fixtures (GitDb in structured mode on an in-memory structured
// store, one write call per statement), into <out-dir>/plan-<policy>-<rows>-<segments>/.
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { commitPlan } from "../../baseline/profiles.mjs"
import { SNAPSHOT_POLICY } from "../fixture.mjs"

const run = promisify(execFile)
const [command, outArg, ...rest] = process.argv.slice(2)
const args = parseArgs(rest)
if ((command !== "workloads" && command !== "plan") || outArg === undefined) {
  console.error(
    "usage: write-native-fixtures.mjs workloads|plan <out-dir> [--dist dist] [plan options]",
  )
  process.exit(1)
}
const out = resolve(outArg)
const dist = resolve(args.dist ?? "dist")
const PREFIX = "gitdb/v1"
applyHermeticGitEnv()
const { GitDb } = await import(pathToFileURL(join(dist, "src", "index.js")).href)

const NEVER = SNAPSHOT_POLICY
const POLICIES = {
  checkpointEvery4: { mode: "interval", mutations: 4 },
  everyMutation: { mode: "everyMutation" },
  never: NEVER,
}

/** The #36 reopen workload (tests/structured-journal-reopen.test.ts) over the supported subset. */
const WORKLOAD = [
  "CREATE TABLE teams (id STRING PRIMARY KEY, name STRING NOT NULL, UNIQUE (name))",
  "CREATE TABLE people (org STRING, id INT, team STRING REFERENCES teams(id), score INT DEFAULT 7, PRIMARY KEY (org, id), CHECK (score >= 0))",
  "CREATE TABLE tickets (n INT IDENTITY(10,5) PRIMARY KEY, title STRING)",
  "CREATE TABLE tags (label STRING, weight INT)",
  "CREATE INDEX tags_label ON tags (label)",
  "INSERT INTO teams VALUES ('t1', 'Storage'), ('t2', 'Query')",
  "INSERT INTO people (org, id, team) VALUES ('a', 1, 't1'), ('a', 2, 't2'), ('b', 1, 't1')",
  "INSERT INTO tickets (title) VALUES ('first'), ('second')",
  "INSERT INTO tickets (n, title) VALUES (100, 'jump')",
  "INSERT INTO tags VALUES ('x', 1), ('x', 1), ('y', 2), ('x', 1)",
  [
    "UPDATE people SET score = score + 1 WHERE org = 'a'",
    "UPDATE people SET score = score * 2 WHERE org = 'a' AND id = 1",
    "DELETE FROM tags WHERE label = 'y'",
    "INSERT INTO tags VALUES ('z', 3)",
  ],
  ["ALTER TABLE tags ADD COLUMN note STRING", "UPDATE tags SET note = 'n'"],
  "UPDATE tags SET note = 'kept' WHERE label = 'z'",
  "CREATE TABLE scratch (v INT)",
  "INSERT INTO scratch VALUES (1), (2)",
  "DROP TABLE scratch",
  "CREATE TABLE scratch (k STRING PRIMARY KEY)",
  "INSERT INTO scratch VALUES ('again')",
  "UPDATE teams SET name = 'Storage engine' WHERE id = 't1'",
  "INSERT INTO tickets (title) VALUES ('after')",
  "DELETE FROM tags WHERE label = 'x' AND weight = 1",
  "UPDATE people SET org = 'c' WHERE org = 'b' AND id = 1",
]

/**
 * Exact binary64 values, Unicode strings and keyless identity: -0, infinities,
 * NaN (a positional NULL into a numeric column, CAPTURE.md), the shortest
 * spellings of awkward doubles (AlaSQL parses an exponent only after a
 * decimal point, so 1e21 is written 1.0e21), literals past 2^53 (rounded at parse), keys
 * with backticks (AlaSQL's index separator),
 * NFC versus NFD, astral characters, controls, and identical keyless rows.
 */
const VALUES = [
  "CREATE TABLE v (id INT PRIMARY KEY, x FLOAT, s STRING, b BOOL)",
  "INSERT INTO v (id, x, s, b) VALUES (1, -0, '\u00e9', TRUE)",
  "INSERT INTO v (id, x, s) VALUES (2, 1/0, 'e\u0301')",
  "INSERT INTO v (id, x) VALUES (3, -1/0)",
  "INSERT INTO v VALUES (4, NULL, NULL, NULL)",
  "INSERT INTO v (id, s) VALUES (5, '')",
  "INSERT INTO v (id, x, s) VALUES (6, 0.1, '\u{1F600} astral')",
  "INSERT INTO v (id, x, s) VALUES (7, 0.00001, 'tab\there')",
  "INSERT INTO v (id, x, s) VALUES (8, 1.0e21, 'line\u2028sep')",
  "INSERT INTO v (id, x, s) VALUES (9, 4.9406564584124654e-324, 'nul\u0001ctl')",
  "INSERT INTO v (id, x, s) VALUES (10, 9007199254740993, 'quote\"back\\\\slash')",
  "INSERT INTO v (id, x, s) VALUES (11, 1.7976931348623157e308, '\ue000\ufffd private')",
  "INSERT INTO v (id, x, s) VALUES (12, 1.5e-7, 'x')",
  "INSERT INTO v (id, x, s) VALUES (13, 123456789012345680000, 'big')",
  "UPDATE v SET s = NULL WHERE id = 1",
  "UPDATE v SET x = -0 WHERE id = 6",
  "CREATE TABLE pair (a STRING, b STRING, n INT, PRIMARY KEY (a, b))",
  "INSERT INTO pair VALUES ('x`', 'y', 1)",
  // ('x', '`y') would collide with ('x`', 'y') in AlaSQL's string-joined key
  // index (SPEC.md PG-9), so the writer refuses it; the Python tests cover it.
  "INSERT INTO pair VALUES ('x', 'y`', 2)",
  "INSERT INTO pair VALUES ('\u00e9', 'k', 3)",
  "INSERT INTO pair VALUES ('e\u0301', 'k', 4)",
  "UPDATE pair SET a = 'moved' WHERE a = 'x`'",
  "CREATE TABLE bag (word STRING, n INT)",
  "INSERT INTO bag VALUES ('same', 1), ('same', 1), ('same', 1), ('other', 2)",
  "DELETE FROM bag WHERE word = 'other'",
  "INSERT INTO bag VALUES ('same', 1)",
  "UPDATE bag SET n = 2 WHERE word = 'same'",
  "DROP TABLE bag",
  "CREATE TABLE bag (word STRING)",
  "INSERT INTO bag VALUES ('fresh'), ('fresh')",
]

async function workloads() {
  const { NativeGitPlaintextStore } = await import(
    pathToFileURL(join(dist, "src", "native-git", "native-git-plaintext-store.js")).href
  )
  const written = []
  for (const [workloadName, steps] of [
    ["workload", WORKLOAD],
    ["values", VALUES],
  ]) {
    for (const [policyName, policy] of Object.entries(POLICIES)) {
      const name = `native-${workloadName}-${policyName}`
      const remote = await bareRemote(name)
      const store = new NativeGitPlaintextStore({
        cacheDir: join(workRoot, `${name}-cache.git`),
        journal: "structured",
        publication: "sync",
        remote: pathToFileURL(remote).href,
      })
      const db = await GitDb.open({ snapshotPolicy: policy, store })
      for (const step of steps) {
        if (typeof step === "string") await db.execute(step)
        else
          await db.transaction(async (transaction) => {
            for (const sql of step) await transaction.execute(sql)
          })
      }
      const engine = db.getEngine()
      const expected = {
        policy,
        sequence: engine.getSequence?.() ?? null,
        stateDigest: await engine.logicalStateDigest(),
        writer: "GitDb native Git store, sync publication, journal structured",
      }
      await db.close?.()
      const files = await filesAt(remote)
      const manifest = JSON.parse(files.get("manifest.json"))
      expected.sequence = manifest.sequence
      await writeFiles(join(out, name), files)
      await writeFile(join(out, `${name}.expected.json`), `${JSON.stringify(expected, null, 2)}\n`)
      written.push({ files: files.size, name, sequence: manifest.sequence })
    }
  }
  console.log(JSON.stringify({ ok: true, written }))
}

async function plans() {
  const rows = (args.rows ?? "100").split(",").map(Number)
  const segments = (args.segments ?? "10").split(",").map(Number)
  const policies = (args.policies ?? "never,checkpoint,tail").split(",")
  const written = []
  for (const rowCount of rows) {
    for (const segmentCount of segments) {
      for (const policy of policies) {
        const store = new MemoryStructuredStore()
        const db = await GitDb.open({ snapshotPolicy: planPolicy(policy, segmentCount), store })
        const startedAt = performance.now()
        for (const sql of commitPlan({ commits: segmentCount, rows: rowCount }))
          await db.execute(sql)
        const seedMs = performance.now() - startedAt
        const name = `plan-${policy}-${rowCount}-${segmentCount}`
        await writeFiles(join(out, name), store.files)
        const manifest = JSON.parse(store.files.get("manifest.json"))
        const expected = {
          policy,
          rows: rowCount,
          segments: segmentCount,
          seedMs,
          sequence: manifest.sequence,
          stateDigest: await db.getEngine().logicalStateDigest(),
          writer: "GitDb structured mode on the run-replay.mjs in-memory structured store",
        }
        await writeFile(
          join(out, `${name}.expected.json`),
          `${JSON.stringify(expected, null, 2)}\n`,
        )
        written.push({ files: store.files.size, name, sequence: manifest.sequence })
      }
    }
  }
  console.log(JSON.stringify({ ok: true, written }))
}

/** Snapshot policies of run-replay.mjs. */
function planPolicy(policy, segments) {
  switch (policy) {
    case "never":
      return NEVER
    case "checkpoint":
      return { mode: "interval", mutations: segments }
    case "tail":
      return { mode: "interval", mutations: Math.floor(segments * 0.9) }
    default:
      throw new Error(`unknown policy ${policy}`)
  }
}

/** The #35 structured store seam in memory, as run-replay.mjs defines it. */
class MemoryStructuredStore {
  capabilities = {
    atomicLocal: true,
    atomicVisibleSnapshots: true,
    compaction: false,
    encrypted: false,
    locks: false,
    remote: false,
    structuredJournal: true,
    treeCommits: false,
    visibleSnapshots: false,
  }
  files = new Map()

  async readStructuredLayout() {
    const files = new Map(this.files)
    return {
      manifest: files.get("manifest.json") ?? null,
      readFiles: async (paths) => paths.map((path) => files.get(path) ?? null),
    }
  }

  async commitStructured(publication) {
    const current = this.files.get("manifest.json")
    const sequence = current === undefined ? null : JSON.parse(current).sequence
    if (sequence !== publication.expectedSequence) throw new Error("compare-and-swap failed")
    for (const file of publication.files) this.files.set(file.path, file.content)
    for (const path of publication.removals ?? []) this.files.delete(path)
    this.files.set("manifest.json", publication.manifest)
  }

  async readManifest() {
    throw new Error("structured store")
  }
  async readMutations() {
    throw new Error("structured store")
  }
  async appendMutation() {
    throw new Error("structured store")
  }
  async writeManifest() {
    throw new Error("structured store")
  }
}

async function writeFiles(directory, files) {
  await rm(directory, { force: true, recursive: true })
  for (const [path, content] of files) {
    const target = join(directory, path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content)
  }
}

async function bareRemote(name) {
  const gitDir = join(workRoot, `${name}.git`)
  await git(["init", "--bare", "--quiet", "--initial-branch=main", gitDir])
  const readme = (
    await git(["--git-dir", gitDir, "hash-object", "-w", "--stdin"], "# fixture\n")
  ).trim()
  const tree = (
    await git(["--git-dir", gitDir, "mktree"], `100644 blob ${readme}\tREADME.md\n`)
  ).trim()
  const commit = (
    await git(["--git-dir", gitDir, "commit-tree", tree, "-m", "Initial commit"])
  ).trim()
  await git(["--git-dir", gitDir, "update-ref", "refs/heads/main", commit])
  return gitDir
}

/** Every file under the prefix at the remote's main, exact bytes, read with Git plumbing. */
async function filesAt(gitDir) {
  const listed = (
    await git(["--git-dir", gitDir, "ls-tree", "-r", "--name-only", "main", "--", `${PREFIX}/`])
  )
    .split("\n")
    .filter((line) => line !== "")
  const files = new Map()
  for (const path of listed) {
    const { stdout } = await run("git", ["--git-dir", gitDir, "cat-file", "blob", `main:${path}`], {
      encoding: "buffer",
      maxBuffer: 1024 * 1024 * 1024,
    })
    files.set(path.slice(PREFIX.length + 1), stdout)
  }
  return files
}

function git(argv, input) {
  return new Promise((resolvePromise, reject) => {
    const child = execFile("git", argv, { maxBuffer: 256 * 1024 * 1024 }, (error, stdout) =>
      error ? reject(error) : resolvePromise(stdout),
    )
    if (input !== undefined) child.stdin.end(input)
  })
}

function applyHermeticGitEnv() {
  const config = [
    ["gc.auto", "0"],
    ["maintenance.auto", "false"],
    ["commit.gpgsign", "false"],
  ]
  Object.assign(process.env, {
    GIT_AUTHOR_EMAIL: "gitdb-reader@example.invalid",
    GIT_AUTHOR_NAME: "gitdb-reader",
    GIT_COMMITTER_EMAIL: "gitdb-reader@example.invalid",
    GIT_COMMITTER_NAME: "gitdb-reader",
    GIT_CONFIG_COUNT: String(config.length),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  })
  for (const [index, [key, value]] of config.entries()) {
    process.env[`GIT_CONFIG_KEY_${index}`] = key
    process.env[`GIT_CONFIG_VALUE_${index}`] = value
  }
}

function parseArgs(argv) {
  const parsed = {}
  for (let index = 0; index < argv.length; index += 2) {
    if (!argv[index].startsWith("--")) throw new Error(`unexpected argument ${argv[index]}`)
    parsed[argv[index].slice(2)] = argv[index + 1]
  }
  return parsed
}

const workRoot = await mkdtemp(join(tmpdir(), "gitdb-reader-fixtures-"))
try {
  await mkdir(out, { recursive: true })
  if (command === "workloads") await workloads()
  else await plans()
} finally {
  await rm(workRoot, { force: true, recursive: true })
}
