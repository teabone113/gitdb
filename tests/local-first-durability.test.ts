import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import {
  defineTable,
  GitDb,
  type GitDbStore,
  type NativeGitPlaintextStore,
  type NativeGitPlaintextStoreConfig,
  type NativeGitSyncCycleEvent,
} from "../src/index.js"
import { runGit } from "../src/native-git/git-cli.js"
import { type BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import {
  disconnect,
  gitControl,
  KILL_PARENT,
  supportProcess,
  waitUntil,
} from "./support/git-control.js"
import { PublicationModeLab, publishedJournal } from "./support/publication-modes.js"

/**
 * Local durability and synchronization contracts of local-first native Git
 * (#20), end to end and independent of application-level parity: offline
 * writes across real process restarts, a publication interrupted by process
 * death before or after the push reached the remote, background publication
 * after reconnecting, batching, divergence against another writer (the legacy
 * REST adapter), and interchange with the REST and browser adapters.
 *
 * "No acknowledged commit lost, no logical mutation duplicated" is checked
 * exactly: the remote ends at the local tip, the commits it gained are the
 * local commits (same IDs, same order, no merges), and its journal equals the
 * journal the writer acknowledged locally, each mutation once.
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

/** Long enough that a burst of eight local commits lands before the first cycle, even under load. */
const BURST_DELAY_MS = 10_000

const TeamTable = defineTable({
  columns: { id: "STRING", name: "STRING" },
  name: "teams",
  primaryKey: "id",
  row: z.object({ id: z.string(), name: z.string() }),
})

describe("local-first durability and synchronization end to end", { timeout: 180_000 }, () => {
  const lab = new PublicationModeLab((remote) => {
    github.remote = remote
  })
  const releases: (() => Promise<void>)[] = []
  const children: { kill(): void; exited: Promise<void> }[] = []

  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    for (const child of children.splice(0)) {
      child.kill()
      await child.exited
    }
    for (const release of releases.splice(0)) await release()
    await lab.dispose()
    github.remote = undefined
  })

  async function bareRemote(): Promise<BareGitHubRemote> {
    const remote = await lab.remote()
    await remoteGit(remote, ["config", "receive.autogc", "false"])
    return remote
  }

  function localFirst(
    remote: BareGitHubRemote,
    cacheDir: string,
    options: Partial<NativeGitPlaintextStoreConfig> = {},
  ): NativeGitPlaintextStore {
    return lab.native({
      bootstrap: "remote",
      cacheDir,
      publication: "localFirst",
      remote: remote.url,
      ...options,
    })
  }

  async function offline(remote: BareGitHubRemote): Promise<() => Promise<void>> {
    const reconnect = await disconnect(remote)
    releases.unshift(reconnect)
    return reconnect
  }

  async function teamIds(store: GitDbStore): Promise<readonly string[]> {
    const db = await GitDb.open({ store })
    return (await db.table(TeamTable).select()).map((row) => row.id).sort()
  }

  async function insert(db: GitDb, ...ids: readonly string[]): Promise<void> {
    for (const id of ids) await db.table(TeamTable).insert({ id, name: `Team ${id}` })
  }

  /** The local committed journal, read offline through the local committed ref. */
  async function localJournal(remote: BareGitHubRemote, cacheDir: string) {
    const store = localFirst(remote, cacheDir)
    return await publishedJournal(store)
  }

  /**
   * Remote ends at the local tip; the commits it gained since `base` are the
   * local commits in order (append-only, no merge); its journal is the local one.
   */
  async function expectPublishedExactly(
    remote: BareGitHubRemote,
    cacheDir: string,
    base: string,
    journal: Awaited<ReturnType<typeof localJournal>>,
  ): Promise<void> {
    const status = await localFirst(remote, cacheDir).readSyncStatus()
    expect(status).toMatchObject({ inFlight: null, lastError: null, pending: false })
    const local = status.local ?? fail()
    await expect(remote.head()).resolves.toBe(local)
    const remoteCommits = await remoteGit(remote, ["rev-list", "--reverse", `${base}..${local}`])
    const localCommits = await cacheGit(cacheDir, ["rev-list", "--reverse", `${base}..${local}`])
    expect(remoteCommits).toBe(localCommits)
    expect(await remoteGit(remote, ["rev-list", "--merges", `${base}..${local}`])).toBe("")
    const published = await publishedJournal(await lab.phase1Reader(remote))
    expect(published).toEqual(journal)
    // Every logical mutation appears exactly once, in a contiguous sequence.
    expect(new Set(published.sql).size).toBe(published.sql.length)
    expect(published.sequences).toEqual(published.sequences.map((_, index) => index + 1))
  }

  describe("offline writes, process restart and an interrupted publication", () => {
    it.each([
      { landed: false, name: "before its push reaches the remote" },
      { landed: true, name: "after its push landed, before the acknowledgement" },
    ])("loses and duplicates nothing when the publisher dies $name", async ({ landed }) => {
      // Given: a published local-first database with its schema upstream.
      const remote = await bareRemote()
      const cacheDir = await lab.cacheDir()
      const git = await gitControl(await lab.scratch("git"), {
        killPush: { after: landed, pattern: "*' push '*", script: KILL_PARENT },
      })
      const first = localFirst(remote, cacheDir, { gitBinary: git.binary })
      const db = await GitDb.open({ store: first, syncSchema: true, tables: [TeamTable] })
      await expect(first.flush()).resolves.toMatchObject({ status: "confirmed" })
      const base = await remote.head()
      const reconnect = await offline(remote)
      const networkBefore = (await git.networkCalls()).length

      // When: commits are acknowledged offline (single statements and a transaction).
      await insert(db, "t1")
      await db.transaction(async (tx) => {
        await tx.execute("INSERT INTO teams VALUES ('t2', 'Team t2')")
        await tx.execute("INSERT INTO teams VALUES ('t3', 'Team t3')")
      })
      // Then: no network operation ran on the write path.
      expect(await git.networkCalls()).toHaveLength(networkBefore)

      // When: a separate process opens offline, acknowledges a commit and is killed.
      const writer = supportProcess("local-first-writer.ts", [
        cacheDir,
        remote.url,
        git.binary,
        "t4",
        "Team t4",
      ])
      children.push({ exited: writer.exited, kill: () => writer.child.kill("SIGKILL") })
      const acknowledged = (await writer.waitFor(/^ACK ([0-9a-f]+)$/m))[1] ?? fail()
      writer.child.kill("SIGKILL")
      await writer.exited
      expect(await git.networkCalls()).toHaveLength(networkBefore)

      // Then: a restarted handle reopens every acknowledged commit offline.
      const restarted = localFirst(remote, cacheDir, { gitBinary: git.binary })
      expect(await teamIds(restarted)).toEqual(["t1", "t2", "t3", "t4"])
      expect(await restarted.readSyncStatus()).toMatchObject({
        local: acknowledged,
        pending: true,
        pendingCommits: 3,
        upstream: base,
      })
      // When: it flushes while still offline.
      const offlineFlush = await restarted.flush()
      // Then: the outcome is indeterminate and the attempt is retained, not dropped.
      expect(offlineFlush.status).toBe("indeterminate")
      const attempt = (await restarted.readSyncStatus()).inFlight ?? fail()
      expect(attempt).toMatchObject({ candidate: acknowledged, expectedUpstream: base })

      // When: the remote returns and a publisher process commits t5, flushes, and dies in its push.
      await reconnect()
      await git.arm("killPush")
      const publisher = supportProcess("local-first-publisher.ts", [
        cacheDir,
        remote.url,
        git.binary,
        "t5",
        "remote",
        "main",
      ])
      children.push({ exited: publisher.exited, kill: () => publisher.child.kill("SIGKILL") })
      await publisher.exited
      expect(publisher.child.signalCode).toBe("SIGKILL")
      expect(publisher.stdout()).not.toContain("FLUSHED")
      await git.disarm("killPush")
      // Then: the remote holds the interrupted candidate only if its push landed.
      await expect(remote.head()).resolves.toBe(landed ? acknowledged : base)
      const journal = await localJournal(remote, cacheDir)
      expect(journal.sql.filter((sql) => sql.includes("'t5'"))).toHaveLength(1)
      const pushesBefore = (await git.pushes()).length

      // When: the database restarts again and flushes.
      const recovered = localFirst(remote, cacheDir, { gitBinary: git.binary })
      expect(await teamIds(recovered)).toEqual(["t1", "t2", "t3", "t4", "t5"])
      const recoveredStatus = await recovered.readSyncStatus()
      expect(recoveredStatus.inFlight?.candidate).toBe(acknowledged)
      const flushed = await recovered.flush()

      // Then: the retained attempt is settled by identity, then t5 is pushed.
      // The landed candidate is confirmed without pushing it again.
      expect(flushed).toMatchObject({ status: "confirmed", target: recoveredStatus.local })
      expect((await git.pushes()).length - pushesBefore).toBe(landed ? 1 : 2)
      await expectPublishedExactly(remote, cacheDir, base, journal)
      // Then: the legacy REST and browser adapters read every acknowledged row.
      expect(await teamIds(lab.restStore(remote))).toEqual(["t1", "t2", "t3", "t4", "t5"])
      expect(await teamIds(lab.browserStore(remote))).toEqual(["t1", "t2", "t3", "t4", "t5"])
    })
  })

  it("publishes offline work in the background after reconnecting, without a new write", async () => {
    // Given: an automatic database with short retry bounds and its schema published.
    const remote = await bareRemote()
    const cacheDir = await lab.cacheDir()
    const events: NativeGitSyncCycleEvent[] = []
    const store = localFirst(remote, cacheDir, {
      synchronization: {
        delayMs: 0,
        mode: "automatic",
        onCycle: (event) => events.push(event),
        retry: { initialDelayMs: 40, maxDelayMs: 160 },
      },
    })
    const db = await GitDb.open({ store, syncSchema: true, tables: [TeamTable] })
    await waitUntil(async () => !(await store.readSyncStatus()).pending)
    const base = await remote.head()
    const reconnect = await offline(remote)

    // When: commits are acknowledged while every background cycle fails.
    await insert(db, "t1", "t2")
    await waitUntil(async () =>
      events.some((event) => event.publication.status === "indeterminate"),
    )
    await insert(db, "t3")
    const journal = await localJournal(remote, cacheDir)
    expect(await teamIds(localFirst(remote, cacheDir))).toEqual(["t1", "t2", "t3"])
    expect(await store.readSyncStatus()).toMatchObject({ pending: true, upstream: base })

    // When: the remote returns; nothing else is written.
    await reconnect()
    await waitUntil(async () => {
      const status = await store.readSyncStatus()
      return !status.pending && status.inFlight === null
    })

    // Then: the backoff loop confirmed everything, with no rejected or failed cycle.
    const statuses = events.map((event) => event.publication.status)
    expect(statuses).toContain("indeterminate")
    expect(statuses.at(-1)).toBe("confirmed")
    expect(statuses.filter((status) => status === "rejected" || status === "failed")).toEqual([])
    await expectPublishedExactly(remote, cacheDir, base, journal)
  })

  it("batches a burst of local commits into one append-only push that keeps every commit", async () => {
    // Given: an automatic database whose publication delay covers a burst of writes.
    const remote = await bareRemote()
    const cacheDir = await lab.cacheDir()
    const git = await gitControl(await lab.scratch("git"))
    const seed = localFirst(remote, cacheDir, { gitBinary: git.binary })
    await GitDb.open({ store: seed, syncSchema: true, tables: [TeamTable] })
    await expect(seed.flush()).resolves.toMatchObject({ status: "confirmed" })
    const base = await remote.head()
    const events: NativeGitSyncCycleEvent[] = []
    const store = localFirst(remote, cacheDir, {
      gitBinary: git.binary,
      synchronization: {
        delayMs: BURST_DELAY_MS,
        mode: "automatic",
        onCycle: (event) => events.push(event),
      },
    })
    const db = await GitDb.open({ store })
    const pushesBefore = (await git.pushes()).length

    // When: eight commits land inside the publication delay (checked, so load cannot fake a pass or fail).
    const burstStart = Date.now()
    await insert(db, "t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8")
    expect(Date.now() - burstStart).toBeLessThan(BURST_DELAY_MS)
    const journal = await localJournal(remote, cacheDir)
    await waitUntil(async () => events.some((event) => event.publication.status === "confirmed"))

    // Then: one push published all eight commits, each kept as its own commit.
    expect((await git.pushes()).length - pushesBefore).toBe(1)
    expect(events.map((event) => event.publication.status)).toEqual(["confirmed"])
    const gained = await remoteGit(remote, ["rev-list", "--count", `${base}..refs/heads/main`])
    expect(Number(gained)).toBe(8)
    await expectPublishedExactly(remote, cacheDir, base, journal)
  })

  it("keeps both histories when another writer (legacy REST) advanced the remote", async () => {
    // Given: a published local-first database with two pending local commits.
    const remote = await bareRemote()
    const cacheDir = await lab.cacheDir()
    const git = await gitControl(await lab.scratch("git"))
    const owner = localFirst(remote, cacheDir, { gitBinary: git.binary })
    const db = await GitDb.open({ store: owner, syncSchema: true, tables: [TeamTable] })
    await expect(owner.flush()).resolves.toMatchObject({ status: "confirmed" })
    await insert(db, "t1", "t2")
    const localTip = (await owner.readRevisions()).local ?? fail()

    // When: the legacy REST adapter writes to the same ref, then the owner flushes.
    await insert(await GitDb.open({ store: lab.restStore(remote) }), "t9")
    const restTip = await remote.head()
    const rejected = await owner.flush()

    // Then: nothing is overwritten; the divergence is reported with both tips.
    expect(rejected.status).toBe("rejected")
    if (rejected.status !== "rejected") fail()
    expect(rejected.publication).toMatchObject({
      divergence: { local: localTip, reason: "remoteAdvanced", remote: restTip },
      reason: "remoteMoved",
    })
    await expect(remote.head()).resolves.toBe(restTip)
    expect(await teamIds(lab.restStore(remote))).toEqual(["t9"])

    // Then: after a restart the conflict is still reported offline and nothing is pushed again.
    const reconnect = await offline(remote)
    const restarted = localFirst(remote, cacheDir, { gitBinary: git.binary })
    expect(await teamIds(restarted)).toEqual(["t1", "t2"])
    expect(await restarted.readSyncStatus()).toMatchObject({
      lastError: { conflict: { reason: "remoteAdvanced", remote: restTip } },
      local: localTip,
      pendingCommits: 2,
    })
    await reconnect()
    const pushes = (await git.pushes()).length
    await expect(restarted.flush()).resolves.toMatchObject({ status: "rejected" })
    expect(await git.pushes()).toHaveLength(pushes)
    await expect(remote.head()).resolves.toBe(restTip)

    // When: the documented manual resolution re-applies the local rows on a fresh cache.
    const resolverCache = await lab.cacheDir()
    const resolver = localFirst(remote, resolverCache)
    const resolved = await GitDb.open({ store: resolver })
    await resolved.table(TeamTable).upsertMany([
      { id: "t1", name: "Team t1" },
      { id: "t2", name: "Team t2" },
    ])
    const resolution = await localJournal(remote, resolverCache)
    await expect(resolver.flush()).resolves.toMatchObject({ status: "confirmed" })

    // Then: the REST writer's history is kept and extended append-only, each mutation once.
    expect(await teamIds(lab.restStore(remote))).toEqual(["t1", "t2", "t9"])
    await expectPublishedExactly(remote, resolverCache, restTip, resolution)
    // Then: the old cache still holds its unpublished history for inspection.
    await expect(cacheGit(cacheDir, ["rev-parse", owner.localCommittedRef])).resolves.toBe(localTip)
  })

  it("interchanges published state with the legacy REST and browser adapters on one ref", async () => {
    // Given: a local-first database published to a ref.
    const remote = await bareRemote()
    const cacheDir = await lab.cacheDir()
    const first = localFirst(remote, cacheDir)
    const db = await GitDb.open({ store: first, syncSchema: true, tables: [TeamTable] })
    await insert(db, "lf1", "lf2")
    await expect(first.flush()).resolves.toMatchObject({ status: "confirmed" })

    // When: the REST adapter and then the browser adapter reopen it and write.
    const rest = await GitDb.open({ store: lab.restStore(remote) })
    expect((await rest.table(TeamTable).select()).map((row) => row.id).sort()).toEqual([
      "lf1",
      "lf2",
    ])
    await insert(rest, "rest1")
    const browser = await GitDb.open({ store: lab.browserStore(remote) })
    expect((await browser.table(TeamTable).select()).map((row) => row.id).sort()).toEqual([
      "lf1",
      "lf2",
      "rest1",
    ])
    await insert(browser, "web1")

    // When: the local-first owner synchronizes, reopens and writes again.
    await expect(localFirst(remote, cacheDir).sync()).resolves.toMatchObject({
      status: "adopted",
      to: await remote.head(),
    })
    const reopened = localFirst(remote, cacheDir)
    const again = await GitDb.open({ store: reopened })
    expect((await again.table(TeamTable).select()).map((row) => row.id).sort()).toEqual([
      "lf1",
      "lf2",
      "rest1",
      "web1",
    ])
    await insert(again, "lf3")
    await expect(reopened.flush()).resolves.toMatchObject({ status: "confirmed" })

    // Then: every adapter reads the full history, each mutation once.
    const all = ["lf1", "lf2", "lf3", "rest1", "web1"]
    expect(await teamIds(lab.restStore(remote))).toEqual(all)
    expect(await teamIds(lab.browserStore(remote))).toEqual(all)
    expect(await teamIds(await lab.phase1Reader(remote))).toEqual(all)
    const journal = await publishedJournal(await lab.phase1Reader(remote))
    for (const id of all) {
      expect(
        journal.sql.filter((sql) => sql.includes(`'${id}'`)),
        id,
      ).toHaveLength(1)
    }
  })
})

async function remoteGit(remote: BareGitHubRemote, args: readonly string[]): Promise<string> {
  return (await runGit(["--git-dir", remote.gitDir, ...args])).stdout.toString("utf8").trim()
}

async function cacheGit(cacheDir: string, args: readonly string[]): Promise<string> {
  return (await runGit(["--git-dir", cacheDir, ...args])).stdout.toString("utf8").trim()
}

function fail(): never {
  throw new Error("expected value to be present")
}
