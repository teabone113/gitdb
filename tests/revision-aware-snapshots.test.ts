import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { GitDbStorageError } from "../src/errors.js"
import {
  GitDb,
  GitDbDatabaseLayoutError,
  type GitDbPinnedRevision,
  GitDbPublicationRejectedError,
  GitDbRevisionConflictError,
  type GitDbStagedRevision,
  type GitDbStore,
  type NativeGitPlaintextStore,
  type SnapshotPolicy,
} from "../src/index.js"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"
import { type BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { DATABASE_REFS } from "./support/database-refs.js"
import { gitControl } from "./support/git-control.js"
import { PublicationModeLab, UNRELATED_FILES } from "./support/publication-modes.js"

/**
 * Atomic visible snapshots for exact-base publication (#11, parent #2): a
 * snapshot the policy makes due is generated from the staged state and
 * published with the manifest and journal in one candidate and one leased
 * ref update; nothing becomes visible until the remote acknowledged it. A
 * reopen uses a snapshot at the manifest sequence, and otherwise replays the
 * whole journal, verifying an older checkpoint on the way but never replaying
 * journal SQL on its schema-lossy rows. Every scenario runs through the
 * public API on real temporary bare remotes.
 */

const github = vi.hoisted(() => ({ remote: undefined as { octokit(): unknown } | undefined }))

vi.mock("@octokit/rest", () => ({
  Octokit: vi.fn(function MockOctokit() {
    if (github.remote === undefined) {
      throw new Error("no bare GitHub remote configured for this test")
    }
    return github.remote.octokit()
  }),
}))

/** Fails the generation of the next snapshot of the staged state at this sequence. */
const faults = vi.hoisted(() => ({ snapshotAt: null as number | null }))

vi.mock("../src/sql/database.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/sql/database.js")>()
  return {
    ...actual,
    snapshotFromDatabase: (...args: Parameters<typeof actual.snapshotFromDatabase>) => {
      if (faults.snapshotAt !== null && args[1] === faults.snapshotAt) {
        faults.snapshotAt = null
        throw new Error("injected visible snapshot generation failure")
      }
      return actual.snapshotFromDatabase(...args)
    },
  }
})

const PREFIX = "gitdb/v1"
const MANIFEST = `${PREFIX}/manifest.json`
const CHECKPOINT = `${PREFIX}/snapshot.json`
const EVERY_THIRD: SnapshotPolicy = { mode: "interval", mutations: 3 }
const RARELY: SnapshotPolicy = { mode: "interval", mutations: 1_000 }

/** A schema whose defaults and keys a visible snapshot does not keep. */
const SCHEMA = [
  "CREATE TABLE members (email STRING PRIMARY KEY, role STRING DEFAULT 'member')",
  "CREATE TABLE tickets (id INT IDENTITY(1,1), title STRING)",
]
const MEMBERS = "SELECT * FROM members ORDER BY email"
const TICKETS = "SELECT * FROM tickets ORDER BY id"
const segment = (sequence: number) => `${PREFIX}/log/${String(sequence).padStart(20, "0")}.json`

const ORDERED: Readonly<Record<string, string>> = {
  members: MEMBERS,
  notes: "SELECT * FROM notes ORDER BY id",
  tickets: TICKETS,
}

/** Every table's rows, or `(absent)` for a table the state does not hold. */
async function rows(db: GitDb) {
  const tables: Record<string, unknown> = {}
  for (const [table, sql] of Object.entries(ORDERED)) {
    tables[table] = await db.query(sql).catch(() => "(absent)")
  }
  return tables
}

type Deferred = { readonly promise: Promise<void>; resolve(): void }

function deferred(): Deferred {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe.each(DATABASE_REFS)("atomic visible snapshots for exact-base writes (#11) ($name)", {
  timeout: 300_000,
}, ({ ref }) => {
  const lab = new PublicationModeLab(
    (remote) => {
      github.remote = remote
    },
    { ref },
  )

  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    faults.snapshotAt = null
    await lab.dispose()
    github.remote = undefined
  })

  async function remoteGit(remote: BareGitHubRemote, args: readonly string[]): Promise<string> {
    return (await runGit(["--git-dir", remote.gitDir, ...args])).stdout.toString("utf8").trim()
  }

  async function changedPaths(remote: BareGitHubRemote, commit: string) {
    const listed = await remoteGit(remote, [
      "diff-tree",
      "--root",
      "--no-commit-id",
      "--name-only",
      "-r",
      commit,
    ])
    return listed === "" ? [] : listed.split("\n")
  }

  async function parents(remote: BareGitHubRemote, commit: string) {
    return (await remoteGit(remote, ["rev-list", "--parents", "-n", "1", commit]))
      .split(" ")
      .slice(1)
  }

  async function onRemote(remote: BareGitHubRemote, commit: string): Promise<boolean> {
    const result = await runGitAllowFailure([
      "--git-dir",
      remote.gitDir,
      "cat-file",
      "-e",
      `${commit}^{commit}`,
    ])
    return result.exitCode === 0
  }

  async function checkpointAt(remote: BareGitHubRemote): Promise<number | null> {
    const payload = await remote.fileAt(CHECKPOINT)
    return payload === null ? null : (JSON.parse(payload) as { sequence: number }).sequence
  }

  /** Commits the head tree without `paths`, as another tool sharing the ref could. */
  async function removeFiles(remote: BareGitHubRemote, paths: readonly string[]) {
    const scratch = await mkdtemp(join(tmpdir(), "gitdb-snapshot-index-"))
    try {
      const env = { ...process.env, GIT_INDEX_FILE: join(scratch, "index") }
      const git = async (args: readonly string[], input?: string) =>
        (
          await runGit(["--git-dir", remote.gitDir, ...args], {
            env,
            ...(input === undefined ? {} : { input }),
          })
        ).stdout
          .toString("utf8")
          .trim()
      const head = await remote.head()
      await git(["read-tree", head])
      const none = "0".repeat(head.length)
      await git(
        ["update-index", "-z", "--index-info"],
        paths.map((path) => `0 ${none}\t${path}\0`).join(""),
      )
      const tree = await git(["write-tree"])
      const commit = await git(["commit-tree", tree, "-p", head, "-m", "remove files"])
      await git(["update-ref", remote.ref, commit, head])
      return commit
    } finally {
      await rm(scratch, { force: true, recursive: true })
    }
  }

  /** An authoritative store on its own cache whose Git invocations are logged. */
  async function controlled(remote: BareGitHubRemote, cacheDir?: string) {
    const control = await gitControl(await lab.scratch("git"))
    const cache = cacheDir ?? (await lab.cacheDir())
    return {
      control,
      store: () =>
        lab.native({
          cacheDir: cache,
          gitBinary: control.binary,
          publication: "remoteAuthoritative",
          remote: remote.url,
        }),
    }
  }

  async function coldOpen(remote: BareGitHubRemote, snapshotPolicy?: SnapshotPolicy) {
    return await GitDb.open({
      ...(snapshotPolicy === undefined ? {} : { snapshotPolicy }),
      store: lab.native({
        cacheDir: await lab.cacheDir(),
        publication: "remoteAuthoritative",
        remote: remote.url,
      }),
    })
  }

  /** Every reader of the remote: a cold authoritative open, Phase 1 native sync and legacy REST. */
  async function expectEveryReaderSees(remote: BareGitHubRemote, expected: unknown) {
    expect(await rows(await coldOpen(remote)), "cold authoritative open").toEqual(expected)
    expect(
      await rows(await GitDb.open({ store: await lab.phase1Reader(remote) })),
      "Phase 1 reader",
    ).toEqual(expected)
    expect(await rows(await GitDb.open({ store: lab.restStore(remote) })), "REST").toEqual(expected)
  }

  /**
   * Delegates to `store`. `hold.arm()` holds the next publication after its
   * candidate was staged and checked; `tamper` rewrites what a staged
   * candidate claims to hold or how it is staged.
   */
  function wrapped(store: NativeGitPlaintextStore) {
    const candidates: GitDbStagedRevision[] = []
    let next: { readonly reached: Deferred; readonly released: Deferred } | null = null
    type Stage = NonNullable<GitDbPinnedRevision["stage"]>
    const tamper: {
      candidate?: (staged: GitDbStagedRevision) => GitDbStagedRevision
      stage?: (stage: Stage, candidate: Parameters<Stage>[0]) => ReturnType<Stage>
    } = {}
    const wrap = (pinned: GitDbPinnedRevision): GitDbPinnedRevision => {
      const stage = pinned.stage
      if (stage === undefined) return pinned
      return {
        ...pinned,
        stage: async (candidate) => {
          const staged = await (tamper.stage?.(stage, candidate) ?? stage(candidate))
          candidates.push(staged)
          const offered: GitDbStagedRevision = {
            ...staged,
            publish: async () => {
              const held = next
              next = null
              if (held !== null) {
                held.reached.resolve()
                await held.released.promise
              }
              return wrap(await staged.publish())
            },
          }
          return tamper.candidate?.(offered) ?? offered
        },
      }
    }
    const gitDbStore: GitDbStore = {
      appendMutation: async (mutation) => await store.appendMutation(mutation),
      capabilities: store.capabilities,
      pinRevision: async (input) => wrap(await store.pinRevision(input)),
      readManifest: async () => await store.readManifest(),
      readMutations: async (segments) => await store.readMutations(segments),
      writeManifest: async (manifest) => await store.writeManifest(manifest),
    }
    return {
      candidates,
      hold: () => {
        const reached = deferred()
        const released = deferred()
        next = { reached, released }
        return { open: released.resolve, reached: reached.promise }
      },
      store: gitDbStore,
      tamper,
    }
  }

  /** A seeded remote and an authoritative handle on it with the given policy. */
  async function seeded(snapshotPolicy?: SnapshotPolicy) {
    const remote = await lab.remote()
    const harness = await controlled(remote)
    const gate = wrapped(harness.store())
    const db = await GitDb.open({
      ...(snapshotPolicy === undefined ? {} : { snapshotPolicy }),
      initialize: "ifMissing",
      store: gate.store,
    })
    await db.transaction(async (tx) => {
      for (const statement of SCHEMA) await tx.execute(statement)
    })
    await db.execute("INSERT INTO members (email) VALUES ('a@x')")
    return { ...harness, db, gate, remote }
  }

  describe("publication of a due snapshot", () => {
    it("publishes manifest, journal and snapshot together in one push under the default policy", async () => {
      const { control, db, remote } = await seeded()
      expect(db.getRevision()).toMatchObject({ sequence: 3 })
      expect(await checkpointAt(remote)).toBe(3)

      const writes: readonly (readonly [string, () => Promise<unknown>, number])[] = [
        [
          "standalone INSERT",
          async () => await db.execute("INSERT INTO members (email) VALUES ('b@x')"),
          1,
        ],
        [
          "explicit transaction",
          async () =>
            await db.transaction(async (tx) => {
              await tx.execute("INSERT INTO tickets (title) VALUES ('one')")
              await tx.execute("UPDATE members SET role = 'owner' WHERE email = 'a@x'")
            }),
          2,
        ],
      ]
      for (const [name, write, added] of writes) {
        const before = db.getRevision()
        const base = before?.revision as string
        const pushes = (await control.pushes()).length
        const network = (await control.networkCalls()).length
        await write()
        const head = await remote.head()
        const sequence = (before?.sequence ?? 0) + added
        // One real update: exactly one new commit, built on the installed revision,
        // through one leased push and no other network operation.
        expect(await parents(remote, head), name).toEqual([base])
        expect(await remoteGit(remote, ["rev-list", "--count", `${base}..${head}`]), name).toBe("1")
        expect((await control.pushes()).length - pushes, name).toBe(1)
        const calls = (await control.networkCalls()).slice(network)
        expect(calls, name).toHaveLength(1)
        expect(calls[0], name).toContain(`--force-with-lease=${remote.ref}:${base}`)
        // That commit holds the manifest, the new journal segments and the snapshot at its sequence.
        const paths = await changedPaths(remote, head)
        expect(paths, name).toEqual(
          expect.arrayContaining([
            MANIFEST,
            CHECKPOINT,
            ...Array.from({ length: added }, (_, i) => segment(sequence - added + i + 1)),
          ]),
        )
        expect(
          paths.every((path) =>
            /^gitdb\/v1\/(manifest\.json|snapshot\.json|log\/.+|members\/.+|tickets\/.+)$/.test(
              path,
            ),
          ),
          name,
        ).toBe(true)
        expect(await checkpointAt(remote), name).toBe(sequence)
        expect(JSON.parse((await remote.fileAt(MANIFEST)) as string).sequence, name).toBe(sequence)
        expect(db.getRevision(), name).toEqual({
          materialization: {
            checkpoint: { sequence, trust: "published" },
            kind: "published",
            replayedMutations: 0,
          },
          revision: head,
          sequence,
        })
      }
      for (const [path, content] of Object.entries(UNRELATED_FILES)) {
        await expect(remote.fileAt(path), path).resolves.toBe(content)
      }

      // A cold open restores that snapshot, and it serves exactly the rows the
      // writer installed and a journal replay rebuilds (cold parity).
      const expected = await rows(db)
      expect(expected["members"]).toEqual([
        { email: "a@x", role: "owner" },
        { email: "b@x", role: "member" },
      ])
      const cold = await coldOpen(remote)
      expect(cold.getRevision()?.materialization).toEqual({
        checkpoint: { sequence: 6, trust: "restored" },
        kind: "full",
        replayedMutations: 0,
        source: "visibleSnapshot",
      })
      await expectEveryReaderSees(remote, expected)
      await removeFiles(remote, [CHECKPOINT])
      const replayed = await coldOpen(remote)
      expect(replayed.getRevision()?.materialization).toMatchObject({
        checkpoint: { sequence: null, trust: "ignored" },
        source: "journal",
      })
      expect(await rows(replayed)).toEqual(expected)
    })

    it("keeps the interval cadence: due only when a batch ends on a multiple", async () => {
      const { control, db, remote } = await seeded(EVERY_THIRD)
      // The schema and first insert end on sequence 3: due.
      expect(await checkpointAt(remote)).toBe(3)
      const cases: readonly (readonly [string, readonly string[], number | "unchanged"])[] = [
        ["sequence 4: not due", ["INSERT INTO members (email) VALUES ('b@x')"], "unchanged"],
        [
          "a transaction crossing 6 to end on 7: not due",
          [
            "INSERT INTO tickets (title) VALUES ('one')",
            "INSERT INTO tickets (title) VALUES ('two')",
            "INSERT INTO tickets (title) VALUES ('three')",
          ],
          "unchanged",
        ],
        [
          "a transaction ending on 9: due",
          [
            "INSERT INTO members (email) VALUES ('c@x')",
            "UPDATE members SET role = 'owner' WHERE email = 'c@x'",
          ],
          9,
        ],
      ]
      for (const [name, statements, checkpoint] of cases) {
        const before = await checkpointAt(remote)
        const base = await remote.head()
        const pushes = (await control.pushes()).length
        await db.transaction(async (tx) => {
          for (const statement of statements) await tx.execute(statement)
        })
        const head = await remote.head()
        expect((await control.pushes()).length - pushes, name).toBe(1)
        expect(await parents(remote, head), name).toEqual([base])
        const paths = await changedPaths(remote, head)
        if (checkpoint === "unchanged") {
          expect(await checkpointAt(remote), name).toBe(before)
          expect(
            paths.every((path) => path === MANIFEST || path.startsWith(`${PREFIX}/log/`)),
            name,
          ).toBe(true)
          expect(db.getRevision()?.materialization, name).toEqual({
            kind: "published",
            replayedMutations: 0,
          })
        } else {
          expect(await checkpointAt(remote), name).toBe(checkpoint)
          expect(paths, name).toContain(CHECKPOINT)
        }
      }
      await expectEveryReaderSees(remote, await rows(db))
    })

    it("publishes no snapshot when the policy is infrequent, and reopens by replay", async () => {
      const { db, remote } = await seeded(RARELY)
      await db.execute("INSERT INTO members (email) VALUES ('b@x')")
      expect(await checkpointAt(remote)).toBeNull()
      expect(
        (await remote.paths()).filter((path) => path.startsWith(`${PREFIX}/members/`)),
      ).toEqual([])
      const cold = await coldOpen(remote)
      expect(cold.getRevision()?.materialization).toEqual({
        kind: "full",
        replayed: { from: 1, through: 4 },
        replayedMutations: 4,
        source: "journal",
      })
      await expectEveryReaderSees(remote, await rows(db))
    })

    it("removes a dropped table from the published snapshot", async () => {
      const { db, remote } = await seeded()
      await db.execute("CREATE TABLE notes (id INT, body STRING)")
      await db.execute("INSERT INTO notes VALUES (1, 'kept until dropped')")
      expect(await remote.fileAt(`${PREFIX}/notes/schema.json`)).not.toBeNull()
      await db.execute("DROP TABLE notes")
      const paths = await remote.paths()
      expect(paths.filter((path) => path.startsWith(`${PREFIX}/notes/`))).toEqual([])
      expect(await checkpointAt(remote)).toBe(6)
      const expected = await rows(db)
      expect(expected["notes"]).toBe("(absent)")
      await expectEveryReaderSees(remote, expected)
    })
  })

  describe("the snapshot area a due snapshot replaces", () => {
    it("retires only prior snapshot artifacts and keeps unrelated content under the prefix byte-identical", async () => {
      const { control, db, remote } = await seeded()
      await db.execute("CREATE TABLE notes (id INT, body STRING)")
      await db.execute("INSERT INTO notes VALUES (1, 'dropped below')")
      expect(await checkpointAt(remote)).toBe(5)
      const unrelated: Readonly<Record<string, string>> = {
        // Beside live snapshot tables, with names the snapshot layout never writes.
        [`${PREFIX}/members/notes.md`]: "# Members notes\n",
        [`${PREFIX}/members/pages/catalog.txt`]: "catalog\n",
        // Inside a table directory the next write drops.
        [`${PREFIX}/notes/README.md`]: "kept after the drop\n",
        [`${PREFIX}/notes/pages/keep.txt`]: "kept\n",
        // Directories that are not snapshot tables, one with reserved-shaped names.
        [`${PREFIX}/unmanaged/readme.md`]: "not a table\n",
        [`${PREFIX}/reserved/schema.json`]: '{"columns":["x"],"name":"reserved"}',
        [`${PREFIX}/reserved/indexes.json`]: "{}\n",
        [`${PREFIX}/reserved/pages/000000.json`]: '[{"x":1}]',
        [`${PREFIX}/assets/schema.json`]: "not json\n",
        [`${PREFIX}/assets/pages/000001.json`]: "binary-ish\n",
      }
      // Remains of an older snapshot of a live table: legacy rows and a surplus page.
      const remains = [`${PREFIX}/members/data.json`, `${PREFIX}/members/pages/000009.json`]
      await remote.commitFiles(
        {
          ...unrelated,
          [remains[0] as string]: JSON.stringify([{ email: "stale@x", role: "member" }]),
          [remains[1] as string]: JSON.stringify([{ email: "stale@x", role: "member" }]),
        },
        "unrelated content and older snapshot remains",
      )
      await db.refresh()
      const base = await remote.head()
      const pushes = (await control.pushes()).length
      await db.transaction(async (tx) => {
        await tx.execute("DROP TABLE notes")
        await tx.execute("INSERT INTO members (email) VALUES ('b@x')")
      })
      expect((await control.pushes()).length - pushes).toBe(1)
      expect(await parents(remote, await remote.head())).toEqual([base])
      expect(await checkpointAt(remote)).toBe(7)
      for (const [path, content] of Object.entries({ ...unrelated, ...UNRELATED_FILES })) {
        await expect(remote.fileAt(path), path).resolves.toBe(content)
      }
      for (const path of [
        ...remains,
        `${PREFIX}/notes/schema.json`,
        `${PREFIX}/notes/pages.json`,
        `${PREFIX}/notes/indexes.json`,
        `${PREFIX}/notes/pages/000000.json`,
      ]) {
        await expect(remote.fileAt(path), path).resolves.toBeNull()
      }
      expect(await remote.fileAt(`${PREFIX}/members/pages/000000.json`)).not.toBeNull()
      const expected = await rows(db)
      expect(expected["notes"]).toBe("(absent)")
      expect(expected["members"]).toEqual([
        { email: "a@x", role: "member" },
        { email: "b@x", role: "member" },
      ])
      await expectEveryReaderSees(remote, expected)
    })
  })

  describe("a due snapshot of a state without tables", () => {
    /** A remote without any checkpoint and a handle with the default policy on it. */
    async function withoutCheckpoint() {
      const run = await seeded(RARELY)
      expect(await checkpointAt(run.remote)).toBeNull()
      const db = await GitDb.open({ store: run.gate.store })
      return { ...run, db }
    }

    const dropAll = async (db: GitDb) =>
      await db.transaction(async (tx) => {
        await tx.execute("DROP TABLE members")
        await tx.execute("DROP TABLE tickets")
      })

    it("publishes the empty checkpoint at its sequence in the same single push", async () => {
      const { control, db, remote } = await withoutCheckpoint()
      const base = await remote.head()
      const pushes = (await control.pushes()).length
      await dropAll(db)
      const head = await remote.head()
      expect((await control.pushes()).length - pushes).toBe(1)
      expect(await parents(remote, head)).toEqual([base])
      expect(await changedPaths(remote, head)).toEqual(
        expect.arrayContaining([MANIFEST, CHECKPOINT, segment(4), segment(5)]),
      )
      expect(await checkpointAt(remote)).toBe(5)
      expect(db.getRevision()).toEqual({
        materialization: {
          checkpoint: { sequence: 5, trust: "published" },
          kind: "published",
          replayedMutations: 0,
        },
        revision: head,
        sequence: 5,
      })
      const expected = await rows(db)
      expect(expected).toEqual({ members: "(absent)", notes: "(absent)", tickets: "(absent)" })
      await expectEveryReaderSees(remote, expected)
      // The handle keeps writing on it.
      await db.execute("CREATE TABLE notes (id INT, body STRING)")
      expect(await checkpointAt(remote)).toBe(6)
      await expectEveryReaderSees(remote, await rows(db))
    })

    it("refuses a candidate that omits the due empty checkpoint, before the push", async () => {
      const { control, db, gate, remote } = await withoutCheckpoint()
      const before = { head: await remote.head(), revision: db.getRevision(), rows: await rows(db) }
      const pushes = (await control.pushes()).length
      gate.tamper.stage = async (stage, candidate) =>
        await stage({ manifest: candidate.manifest, mutations: candidate.mutations })
      const error = await dropAll(db).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(GitDbStorageError)
      expect((error as Error).message).toMatch(
        /holds no readable visible snapshot or checkpoint.*snapshot generated at sequence 5; nothing was published/,
      )
      expect((await control.pushes()).length).toBe(pushes)
      expect(await remote.head()).toBe(before.head)
      expect(await checkpointAt(remote)).toBeNull()
      expect(db.getRevision()).toEqual(before.revision)
      expect(await rows(db)).toEqual(before.rows)
    })

    it("refuses a candidate whose empty checkpoint is at another sequence, before the push", async () => {
      const { control, db, gate, remote } = await seeded()
      await dropAll(db)
      expect(await checkpointAt(remote)).toBe(5)
      const before = { head: await remote.head(), revision: db.getRevision() }
      const pushes = (await control.pushes()).length
      // The candidate keeps the base's empty checkpoint at 5 instead of writing one at 7.
      gate.tamper.stage = async (stage, candidate) =>
        await stage({ manifest: candidate.manifest, mutations: candidate.mutations })
      const error = await db
        .transaction(async (tx) => {
          await tx.execute("CREATE TABLE scratch (id INT)")
          await tx.execute("DROP TABLE scratch")
        })
        .catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(GitDbStorageError)
      expect((error as Error).message).toMatch(
        /its checkpoint is at sequence 5.*snapshot generated at sequence 7; nothing was published/,
      )
      expect((await control.pushes()).length).toBe(pushes)
      expect(await remote.head()).toBe(before.head)
      expect(await checkpointAt(remote)).toBe(5)
      expect(db.getRevision()).toEqual(before.revision)
    })
  })

  describe("a write that is not acknowledged leaves no snapshot and no state behind", () => {
    async function opened() {
      const run = await seeded()
      const before = {
        checkpoint: await checkpointAt(run.remote),
        head: await run.remote.head(),
        indexed: await run.db.query("SELECT * FROM members WHERE email = 'a@x'"),
        revision: run.db.getRevision(),
        rows: await rows(run.db),
      }
      const pushes = (await run.control.pushes()).length
      // Candidates staged by the write under test, not by the seeding writes.
      const seeding = run.gate.candidates.length
      const staged = () => run.gate.candidates.slice(seeding)
      return { ...run, before, pushes, staged }
    }

    async function expectUnchanged(
      run: Awaited<ReturnType<typeof opened>>,
      head = run.before.head,
    ) {
      expect(run.db.getRevision()).toEqual(run.before.revision)
      expect(await rows(run.db)).toEqual(run.before.rows)
      expect(await run.db.query("SELECT * FROM members WHERE email = 'a@x'")).toEqual(
        run.before.indexed,
      )
      expect(await run.remote.head()).toBe(head)
      for (const candidate of run.staged()) {
        expect(await onRemote(run.remote, candidate.revision)).toBe(false)
      }
    }

    function write(db: GitDb, counter: { calls: number }) {
      return db
        .transaction(async (tx) => {
          counter.calls += 1
          await tx.execute("INSERT INTO members (email) VALUES ('b@x')")
          await tx.execute("INSERT INTO tickets (title) VALUES ('one')")
        })
        .catch((error: unknown) => error)
    }

    it("a snapshot generation failure: nothing staged or pushed", async () => {
      const run = await opened()
      const counter = { calls: 0 }
      faults.snapshotAt = 5
      const error = await write(run.db, counter)
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toMatch(/injected visible snapshot generation failure/)
      expect(counter.calls).toBe(1)
      expect(run.staged()).toEqual([])
      expect((await run.control.pushes()).length).toBe(run.pushes)
      await expectUnchanged(run)
      // The handle is still usable: the same logical write, explicitly retried, publishes.
      await write(run.db, counter)
      expect(counter.calls).toBe(2)
      expect(await checkpointAt(run.remote)).toBe(5)
      await expectEveryReaderSees(run.remote, await rows(run.db))
    })

    it("a snapshot encoding failure in the store: nothing pushed", async () => {
      const run = await opened()
      const counter = { calls: 0 }
      run.gate.tamper.stage = async (stage, candidate) => {
        const snapshot = candidate.visibleSnapshot
        if (snapshot === undefined) throw new Error("expected a due visible snapshot")
        // A value the plaintext codec cannot encode, handed to the real store.
        return await stage({
          ...candidate,
          visibleSnapshot: {
            ...snapshot,
            tables: snapshot.tables.map((table) => ({
              ...table,
              rows: [{ email: 1n as unknown as string }],
            })),
          },
        })
      }
      const error = await write(run.db, counter)
      expect(error).toBeInstanceOf(TypeError)
      expect(String(error)).toMatch(/BigInt/)
      expect(counter.calls).toBe(1)
      expect((await run.control.pushes()).length).toBe(run.pushes)
      await expectUnchanged(run)
    })

    it("a candidate whose snapshot does not read back as generated: refused before the push", async () => {
      const run = await opened()
      run.gate.tamper.candidate = (staged) => ({
        ...staged,
        readVisibleSnapshot: async () => {
          const snapshot = await staged.readVisibleSnapshot()
          if (snapshot === null) return null
          return {
            ...snapshot,
            tables: snapshot.tables.map((table) => ({ ...table, rows: table.rows.slice(1) })),
          }
        },
      })
      const error = await write(run.db, { calls: 0 })
      expect(error).toBeInstanceOf(GitDbStorageError)
      expect((error as Error).message).toMatch(
        /visible snapshot does not read back as the snapshot generated at sequence 5; nothing was published/,
      )
      expect(run.staged()).toHaveLength(1)
      expect((await run.control.pushes()).length).toBe(run.pushes)
      await expectUnchanged(run)
    })

    it("a held publication: readers keep the previous revision and snapshot until it is acknowledged", async () => {
      const run = await opened()
      const hold = run.gate.hold()
      let inside: unknown
      const writing = run.db.transaction(async (tx) => {
        await tx.execute("INSERT INTO members (email) VALUES ('b@x')")
        inside = (await tx.execute(MEMBERS)).rows
      })
      await hold.reached
      expect(inside).toEqual([
        { email: "a@x", role: "member" },
        { email: "b@x", role: "member" },
      ])
      // Staged, checked and not yet offered: nothing is visible locally or remotely.
      expect(run.staged()).toHaveLength(1)
      expect(await run.remote.head()).toBe(run.before.head)
      expect(await checkpointAt(run.remote)).toBe(run.before.checkpoint)
      expect(await rows(await coldOpen(run.remote))).toEqual(run.before.rows)
      expect(run.db.getRevision()).toEqual(run.before.revision)
      expect(await rows(run.db)).toEqual(run.before.rows)
      hold.open()
      await writing
      const head = await run.remote.head()
      expect(head).toBe(run.staged()[0]?.revision)
      expect(await parents(run.remote, head)).toEqual([run.before.head])
      expect(await checkpointAt(run.remote)).toBe(4)
      expect((await run.control.pushes()).length).toBe(run.pushes + 1)
      await expectEveryReaderSees(run.remote, await rows(run.db))
    })

    it("a stale base: a typed conflict, the competitor's snapshot stays, no retry", async () => {
      const run = await opened()
      const competitor = await coldOpen(run.remote)
      const counter = { calls: 0 }
      const hold = run.gate.hold()
      const losing = write(run.db, counter)
      await hold.reached
      await competitor.execute("INSERT INTO members (email) VALUES ('z@x')")
      const competing = await run.remote.head()
      hold.open()

      const conflict = await losing
      expect(conflict).toBeInstanceOf(GitDbRevisionConflictError)
      expect(conflict).toMatchObject({
        expectedRevision: run.before.head,
        observed: { revision: competing, status: "observed" },
      })
      expect(counter.calls).toBe(1)
      expect((await run.control.pushes()).length).toBe(run.pushes + 1)
      // The remote holds the competitor's revision and snapshot, not ours.
      expect(await checkpointAt(run.remote)).toBe(4)
      expect(await rows(await coldOpen(run.remote))).toEqual(await rows(competitor))
      await expectUnchanged(run, competing)

      // The caller decides: refresh, re-read, and write again explicitly.
      const refreshed = await run.db.refresh({ target: competing })
      expect(refreshed.revision).toBe(competing)
      await write(run.db, counter)
      expect(counter.calls).toBe(2)
      expect(await checkpointAt(run.remote)).toBe(6)
      await expectEveryReaderSees(run.remote, await rows(run.db))
    })

    it("a definite rejection by the remote", async () => {
      const run = await opened()
      const hook = join(run.remote.gitDir, "hooks", "pre-receive")
      await writeFile(hook, "#!/bin/sh\necho 'refused by policy' >&2\nexit 1\n", { mode: 0o755 })
      const rejected = await write(run.db, { calls: 0 })
      expect(rejected).toBeInstanceOf(GitDbPublicationRejectedError)
      expect(rejected).not.toBeInstanceOf(GitDbRevisionConflictError)
      expect((await run.control.pushes()).length).toBe(run.pushes + 1)
      expect(await checkpointAt(run.remote)).toBe(run.before.checkpoint)
      await expectUnchanged(run)
    })
  })

  describe("reopening an older checkpoint and its journal tail", () => {
    /**
     * A legacy writer with an interval policy: its last snapshot (written at
     * sequence 3) is older than its manifest (sequence 5). The tail relies on
     * a default and an identity the snapshot does not keep.
     */
    async function legacyFixture(open: (remote: BareGitHubRemote) => Promise<GitDb>) {
      const remote = await lab.remote()
      const legacy = await open(remote)
      for (const statement of SCHEMA) await legacy.execute(statement)
      await legacy.execute("INSERT INTO members (email) VALUES ('a@x')")
      await legacy.execute("INSERT INTO members (email) VALUES ('b@x')")
      await legacy.execute("INSERT INTO tickets (title) VALUES ('one')")
      return { legacy, remote }
    }

    const rest = async (remote: BareGitHubRemote) =>
      await GitDb.open({ snapshotPolicy: EVERY_THIRD, store: lab.restStore(remote) })
    const phase1 = async (remote: BareGitHubRemote) =>
      await GitDb.open({
        snapshotPolicy: EVERY_THIRD,
        store: lab.native({ cacheDir: await lab.cacheDir(), remote: remote.url }),
      })
    const writers = [
      { name: "legacy REST (GitHubPlaintextStore)", open: rest },
      { name: "native Git sync (Phase 1)", open: phase1 },
    ]

    it.each(writers)("verifies the $name checkpoint and replays the tail faithfully", async ({
      open,
    }) => {
      const { legacy, remote } = await legacyFixture(open)
      expect(await checkpointAt(remote)).toBe(3)
      expect(JSON.parse((await remote.fileAt(MANIFEST)) as string).sequence).toBe(5)

      // The equivalent policy on the authoritative handle (the Phase 1 comparison setting).
      const db = await coldOpen(remote, EVERY_THIRD)
      expect(db.getRevision()?.materialization).toEqual({
        checkpoint: { sequence: 3, trust: "verified" },
        kind: "full",
        replayed: { from: 1, through: 5 },
        replayedMutations: 5,
        source: "journal",
      })
      const expected = await rows(legacy)
      expect(expected["members"]).toEqual([
        { email: "a@x", role: "member" },
        { email: "b@x", role: "member" },
      ])
      expect(await rows(db)).toEqual(expected)
      expect(await rows(await GitDb.open({ store: lab.restStore(remote) }))).toEqual(expected)

      // The opened state is journal-built and faithful: keys, defaults and identities hold.
      await expect(db.execute("INSERT INTO members (email) VALUES ('a@x')")).rejects.toThrow()
      await db.execute("INSERT INTO members (email) VALUES ('c@x')")
      expect(await checkpointAt(remote)).toBe(6)
      await db.execute("INSERT INTO tickets (title) VALUES ('two')")
      expect(await checkpointAt(remote)).toBe(6)
      const after = await rows(db)
      expect(after["members"]).toContainEqual({ email: "c@x", role: "member" })
      expect(after["tickets"]).toEqual([
        { id: 1, title: "one" },
        { id: 2, title: "two" },
      ])
      await expectEveryReaderSees(remote, after)
      const reopened = await coldOpen(remote)
      expect(reopened.getRevision()?.materialization).toMatchObject({
        checkpoint: { sequence: 6, trust: "verified" },
        replayed: { from: 1, through: 7 },
      })
      // The legacy writer continues the same history, and the handle refreshes onto it.
      const continued = await open(remote)
      await continued.execute("INSERT INTO members (email) VALUES ('d@x')")
      const refreshed = await db.refresh()
      expect(refreshed.materialization).toEqual({
        kind: "incremental",
        replayed: { from: 8, through: 8 },
        replayedMutations: 1,
      })
      expect(await rows(db)).toEqual(await rows(await coldOpen(remote)))
      expect(await rows(db)).toEqual(await rows(continued))
    })

    it("ignores a checkpoint whose rows the journal does not rebuild", async () => {
      const { legacy, remote } = await legacyFixture(rest)
      await remote.commitFiles(
        {
          [`${PREFIX}/members/pages/000000.json`]: JSON.stringify([
            { email: "a@x", role: "tampered" },
          ]),
        },
        "tamper checkpoint",
      )
      const db = await coldOpen(remote)
      expect(db.getRevision()?.materialization).toMatchObject({
        checkpoint: { sequence: 3, trust: "mismatch" },
        kind: "full",
        replayedMutations: 5,
        source: "journal",
      })
      expect(db.getRevision()?.materialization.checkpoint?.reason).toMatch(
        /through sequence 3 rebuilds different rows/,
      )
      expect(await rows(db)).toEqual(await rows(legacy))
    })

    it("refuses a compacted journal prefix rather than replaying its tail on a checkpoint", async () => {
      const { remote } = await legacyFixture(phase1)
      const db = await coldOpen(remote)
      const before = { revision: db.getRevision(), rows: await rows(db) }
      // A compaction-style manifest: segments 1 to 3 folded into the checkpoint at 3.
      const manifest = JSON.parse((await remote.fileAt(MANIFEST)) as string)
      await remote.commitFiles(
        {
          [MANIFEST]: JSON.stringify({ ...manifest, logSegments: manifest.logSegments.slice(3) }),
        },
        "compact",
      )
      const refused = await coldOpen(remote).catch((error: unknown) => error)
      expect(refused).toBeInstanceOf(GitDbDatabaseLayoutError)
      expect(refused).toMatchObject({ problem: "journalCompacted" })
      expect((refused as Error).message).toMatch(
        /compacted through sequence 3\b.*visible snapshot is at sequence 3\b.*nothing was installed/,
      )
      // A refresh onto it fails the same way and keeps the installed state.
      await expect(db.refresh()).rejects.toBeInstanceOf(GitDbDatabaseLayoutError)
      expect(db.getRevision()).toEqual(before.revision)
      expect(await rows(db)).toEqual(before.rows)
    })
  })
})
