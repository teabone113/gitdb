import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { z } from "zod"
import { GitDbStorageError } from "../src/errors.js"
import {
  defineTable,
  GitDb,
  GitDbRevisionConflictError,
  NativeGitModeConflictError,
  type NativeGitPlaintextStore,
} from "../src/index.js"
import { runGit } from "../src/native-git/git-cli.js"
import { type BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { type GitControl, gitControl } from "./support/git-control.js"
import { PublicationModeLab } from "./support/publication-modes.js"

/**
 * The same-cache mode boundary lock (#13 review). A remote-authoritative or
 * synchronous publication locks the cache's local-first ref with a prepared
 * `git update-ref --stdin` transaction before it pushes. That ref is normally
 * absent, and when several writers sharing the cache lock it at once, one
 * aborting locker can remove the empty parent directories while another
 * creates its lock file. Git then fails the prepare with "Unable to create
 * '<ref>.lock': No such file or directory" or "unable to create directory for
 * <ref>". The publication re-acquires the lock for that recognized transient
 * race only, within the same single bounded wait, and otherwise fails closed.
 *
 * The race is injected deterministically: a `gitBinary` wrapper answers the
 * first N lock transactions with Git's exact message for the locked ref and
 * exits as Git does, without running Git; later transactions run real Git.
 */

const Task = defineTable({
  columns: { claimed_by: "STRING", id: "STRING", status: "STRING" },
  name: "tasks",
  primaryKey: "id",
  row: z.object({ claimed_by: z.string(), id: z.string(), status: z.string() }),
})

/** Matches only the boundary lock transaction (a non-zero ref lock timeout). */
const LOCK_PATTERN = '*" -c core.filesRefLockTimeout="[1-9]*" --git-dir "*" update-ref --stdin "*'

type Race = "lockFile" | "directory" | "generic"

describe("same-cache boundary lock: transient absent-ref race", { timeout: 300_000 }, () => {
  const lab = new PublicationModeLab(() => undefined)

  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    await lab.dispose()
  })

  async function realGit(): Promise<string> {
    return `${(await runGit(["--exec-path"])).stdout.toString("utf8").trim()}/git`
  }

  /**
   * A wrapper whose next `count` lock transactions fail like `race`; when
   * `createRef` is set, the first injection also creates the locked ref at
   * that commit (another writer on the cache committing in between).
   */
  async function raced(cache: string) {
    const root = await lab.scratch("lock-race")
    const counter = join(root, "remaining")
    await writeFile(counter, "0\n")
    const git = await realGit()
    const message = (race: Race) =>
      race === "lockFile"
        ? `fatal: prepare: cannot lock ref '%s': Unable to create '${cache}/%s.lock': No such file or directory\\n`
        : race === "directory"
          ? `fatal: prepare: cannot lock ref '%s': unable to create directory for ${cache}/%s\\n`
          : "fatal: prepare: cannot lock ref '%s': injected unrelated failure %s\\n"
    const inject = (race: Race) =>
      [
        `n=$(cat '${counter}')`,
        'if [ "$n" -gt 0 ]; then',
        `echo $((n - 1)) > '${counter}'`,
        // The transaction's second line is `verify <ref>`: read the locked ref.
        "read -r _start; read -r _verb ref _rest",
        `if [ -e '${join(root, "createRef")}' ]; then '${git}' --git-dir '${cache}' update-ref "$ref" "$(cat '${join(root, "createRef")}')"; rm -f '${join(root, "createRef")}'; fi`,
        `printf "${message(race)}" "$ref" "$ref" >&2`,
        "exit 128",
        "fi",
      ].join("\n")
    const control = await gitControl(root, {
      directory: { pattern: LOCK_PATTERN, script: inject("directory") },
      generic: { pattern: LOCK_PATTERN, script: inject("generic") },
      lockFile: { pattern: LOCK_PATTERN, script: inject("lockFile") },
    })
    return {
      control,
      /** Arms `race` for the next `count` lock transactions. */
      async arm(race: Race, count: number, createRef?: string): Promise<void> {
        await control.disarm("lockFile")
        await control.disarm("directory")
        await control.disarm("generic")
        if (createRef !== undefined) await writeFile(join(root, "createRef"), createRef)
        await writeFile(counter, `${count}\n`)
        await control.arm(race)
      },
      remaining: async () => Number((await readFile(counter, "utf8")).trim()),
    }
  }

  const lockAttempts = async (control: GitControl) =>
    (await control.calls()).filter(
      (line) =>
        /core\.filesRefLockTimeout=[1-9]/.test(line) &&
        / update-ref --stdin$/.test(line) &&
        // The ref's group publication fence (#32) is a separate lock, taken
        // once after the boundary lock; only the boundary lock is raced here.
        !line.includes("gitdb.lock=fence"),
    ).length

  function store(
    remote: BareGitHubRemote,
    cacheDir: string,
    publication: "remoteAuthoritative" | "sync",
    gitBinary?: string,
  ): NativeGitPlaintextStore {
    return lab.native({
      cacheDir,
      publication,
      remote: remote.url,
      ...(gitBinary === undefined ? {} : { gitBinary }),
    })
  }

  async function seeded(publication: "remoteAuthoritative" | "sync" = "remoteAuthoritative") {
    const remote = await lab.remote()
    const seed = await GitDb.open({
      store: store(remote, await lab.cacheDir(), "sync"),
      syncSchema: true,
      tables: [Task],
    })
    await seed.table(Task).insertMany([
      { claimed_by: "", id: "task-1", status: "pending" },
      { claimed_by: "", id: "task-2", status: "pending" },
    ])
    const cache = await lab.cacheDir()
    const race = await raced(cache)
    const winner = await GitDb.open({ store: store(remote, cache, publication) })
    const loser = await GitDb.open({
      store: store(remote, cache, publication, race.control.binary),
    })
    return { cache, loser, race, remote, winner }
  }

  const claim = async (db: GitDb, worker: string, id = "task-1") =>
    await db.transaction(async (tx) => {
      const [row] = (await tx.execute(`SELECT * FROM tasks WHERE id = '${id}'`)).rows
      if (row?.["status"] !== "pending") return false
      await tx.execute(
        `UPDATE tasks SET status = 'claimed', claimed_by = '${worker}' WHERE id = '${id}'`,
      )
      return true
    })

  const committed = async (remote: BareGitHubRemote) => {
    const db = await GitDb.open({ store: store(remote, await lab.cacheDir(), "sync") })
    return await db.query("SELECT * FROM tasks ORDER BY id")
  }

  it.each([
    "lockFile",
    "directory",
  ] as const)("re-acquires the lock after a transient %s race and publishes once (remoteAuthoritative)", async (kind) => {
    const { loser, race, remote } = await seeded()
    await race.arm(kind, 1)
    const started = Date.now()
    await expect(claim(loser, "w-loser")).resolves.toBe(true)
    expect(Date.now() - started).toBeLessThan(30_000)
    expect(await race.remaining()).toBe(0)
    // One injected failure, then one real prepared lock; one push.
    expect(await lockAttempts(race.control)).toBe(2)
    expect(await race.control.pushes()).toHaveLength(1)
    expect(await committed(remote)).toEqual([
      { claimed_by: "w-loser", id: "task-1", status: "claimed" },
      { claimed_by: "", id: "task-2", status: "pending" },
    ])
  })

  it("re-acquires after a transient race and then reports the remote's typed conflict", async () => {
    const { loser, race, remote, winner } = await seeded()
    await expect(claim(winner, "w-winner")).resolves.toBe(true)
    const head = await remote.head()
    const before = loser.getRevision()
    await race.arm("lockFile", 2)
    const refused = await claim(loser, "w-loser").catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(GitDbRevisionConflictError)
    expect(await lockAttempts(race.control)).toBe(3)
    // The conditional push ran exactly once and was rejected; nothing retried it.
    expect(await race.control.pushes()).toHaveLength(1)
    expect(await remote.head()).toBe(head)
    expect(loser.getRevision()).toEqual(before)
    // The loser refreshes its handle, observes the winner and decides again.
    await loser.refresh()
    await expect(claim(loser, "w-loser")).resolves.toBe(false)
    await expect(claim(loser, "w-loser", "task-2")).resolves.toBe(true)
    expect(await committed(remote)).toEqual([
      { claimed_by: "w-winner", id: "task-1", status: "claimed" },
      { claimed_by: "w-loser", id: "task-2", status: "claimed" },
    ])
  })

  it("fails closed after a bounded number of repeated transient races", async () => {
    const { loser, race, remote } = await seeded()
    const head = await remote.head()
    const before = loser.getRevision()
    await race.arm("directory", 1_000)
    const started = Date.now()
    const refused = await claim(loser, "w-loser").catch((error: unknown) => error)
    const elapsed = Date.now() - started
    expect(refused).toBeInstanceOf(GitDbStorageError)
    expect(refused).not.toBeInstanceOf(NativeGitModeConflictError)
    expect((refused as Error).message).toMatch(/could not be locked.*nothing was published/s)
    const attempts = await lockAttempts(race.control)
    expect(attempts).toBeGreaterThan(1)
    expect(attempts).toBeLessThanOrEqual(8)
    expect(elapsed).toBeLessThan(30_000)
    expect(await race.control.pushes()).toEqual([])
    expect(await remote.head()).toBe(head)
    expect(loser.getRevision()).toEqual(before)
    // The handle stays usable: once the race clears, the same write publishes.
    await race.arm("directory", 0)
    await expect(claim(loser, "w-loser")).resolves.toBe(true)
  })

  it("never re-acquires after an unrecognized Git failure", async () => {
    const { loser, race, remote } = await seeded()
    const head = await remote.head()
    await race.arm("generic", 1)
    const refused = await claim(loser, "w-loser").catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(GitDbStorageError)
    expect(refused).not.toBeInstanceOf(NativeGitModeConflictError)
    expect((refused as Error).message).toMatch(/injected unrelated failure/)
    expect(await lockAttempts(race.control)).toBe(1)
    expect(await race.control.pushes()).toEqual([])
    expect(await remote.head()).toBe(head)
  })

  it("rejects with the mode conflict when the local-first ref appears during the race", async () => {
    const { loser, race, remote } = await seeded()
    const head = await remote.head()
    // The racing writer was a local-first commit: the ref now exists.
    await race.arm("lockFile", 1, head)
    const refused = await claim(loser, "w-loser").catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(NativeGitModeConflictError)
    expect((refused as Error).message).toMatch(/changed or stayed locked/)
    expect(await lockAttempts(race.control)).toBe(2)
    expect(await race.control.pushes()).toEqual([])
    expect(await remote.head()).toBe(head)
  })

  it("re-acquires within the synchronous publication's own lock wait (sync)", async () => {
    const { loser, race, remote } = await seeded("sync")
    await race.arm("lockFile", 1)
    await expect(claim(loser, "w-loser")).resolves.toBe(true)
    // Every push ran under a real prepared lock; only the injected one failed.
    // (A synchronous write may publish more than one commit, as Phase 1 does.)
    const pushes = (await race.control.pushes()).length
    expect(pushes).toBeGreaterThanOrEqual(1)
    expect(await lockAttempts(race.control)).toBe(pushes + 1)
    expect((await committed(remote))[0]).toEqual({
      claimed_by: "w-loser",
      id: "task-1",
      status: "claimed",
    })
  })
})
