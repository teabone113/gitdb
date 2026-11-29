import { existsSync } from "node:fs"
import { realpath, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import {
  GitDb,
  GitDbGroupPublicationPendingError,
  GitDbGroupPublicationUncertainError,
  type GitDbParticipantTransaction,
  NativeGitPlaintextStore,
  type NativeGitPublicationMode,
  openNativeGitDatabases,
  resolveGroupPublication,
  transactAcross,
} from "../src/index.js"
import { runGit, runGitAllowFailure } from "../src/native-git/git-cli.js"
import { BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { gitControl, waitUntil } from "./support/git-control.js"
import {
  cleanup,
  type Fleet,
  fleet,
  Item,
  participants,
  refAt,
  remoteGit,
  remoteRefs,
  scratch,
} from "./support/group-fleet.js"

/**
 * #32 review regressions, through the public path against real temporary
 * reftable bare repositories over the local transport:
 *
 * 1. a cold remote-authoritative open of ANOTHER repository sharing the
 *    cache, ref name and prefix never serves the unresolved group's base
 *    (another repository's rows);
 * 2. a writer that passed its group-block check through another remote
 *    spelling of the same cache cannot push while an overlapping group
 *    records and arms (the spelling-independent publication fence);
 * 3. group recovery never attributes an observation (or a retry) to the
 *    recorded repository when a symlink or URL rewrite is re-pointed to
 *    another repository between certification and fetch, and never accepts
 *    replaced (grafted) ancestry as evidence.
 */

const FAULTS = {
  noPush: { pattern: '*" push --atomic "*', script: "exit 128" },
} as const

async function certified(n: number): Promise<Fleet> {
  return await fleet(n, { faults: FAULTS, refFormat: "reftable" })
}

async function insertEach(tx: Readonly<Record<string, GitDbParticipantTransaction>>, id: string) {
  for (const [index, alias] of Object.keys(tx).entries()) {
    await tx[alias]?.table(Item).insert({ id: `${id}-${index}`, owner: "group", qty: index })
  }
}

/** A group whose outcome is unknown: `fault` armed around one `transactAcross`. */
async function unknownGroup(
  f: Fleet,
  fault: "lostAck" | "noPush",
  tag: string,
  dbs: readonly GitDb[] = f.dbs,
): Promise<GitDbGroupPublicationUncertainError> {
  await f.control.arm(fault)
  const error = await transactAcross(participants(dbs), async (tx) => await insertEach(tx, tag))
    .catch((caught: unknown) => caught)
    .finally(async () => await f.control.disarm(fault))
  expect(error).toBeInstanceOf(GitDbGroupPublicationUncertainError)
  return error as GitDbGroupPublicationUncertainError
}

async function blocks(cacheDir: string): Promise<readonly string[]> {
  return (
    await runGit([
      "--git-dir",
      cacheDir,
      "for-each-ref",
      "--format=%(refname)",
      "refs/gitdb/groups/blocks/",
    ])
  ).stdout
    .toString("utf8")
    .split("\n")
    .filter(Boolean)
}

const NETWORK = /(?:^| )(fetch|push|ls-remote|clone)(?: |$)/

async function networkSince(control: Fleet["control"], start: number) {
  return (await control.calls()).slice(start).filter((line) => NETWORK.test(line))
}

async function realGit(): Promise<string> {
  return `${(await runGit(["--exec-path"])).stdout.toString("utf8").trim()}/git`
}

/**
 * Another reftable repository holding the same database ref names as `f`,
 * each with a GitDB database with distinct rows (`b-<i>`).
 */
async function otherRepository(f: Fleet): Promise<BareGitHubRemote> {
  const other = await BareGitHubRemote.create("main", { refFormat: "reftable" })
  cleanup.push(() => other.dispose())
  const head = await other.head()
  const cacheDir = join(await scratch("other-cache"), "cache.git")
  for (const [index, ref] of f.refs.entries()) {
    await remoteGit(other, ["update-ref", ref, head])
    const db = await GitDb.open({
      initialize: "ifMissing",
      store: new NativeGitPlaintextStore({
        cacheDir,
        publication: "remoteAuthoritative",
        ref,
        remote: other.url,
      }),
      syncSchema: true,
      tables: [Item],
    })
    await db.table(Item).insert({ id: `b-${index}`, owner: "other", qty: 7 })
  }
  return other
}

describe("#32 review: no cross-repository view, fence, recovery attribution", {
  timeout: 600_000,
}, () => {
  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    for (const dispose of cleanup.splice(0).reverse()) await dispose()
  })

  it("never serves an unresolved group's base to another repository's cold authority on the cache", async () => {
    const f = await fleet(2, {
      configure: (remote) => [["remote", "add", "origin", remote.url]],
      faults: FAULTS,
      refFormat: "reftable",
      remoteSpelling: () => "origin",
    })
    const unknown = await unknownGroup(f, "lostAck", "secret")
    const other = await otherRepository(f)
    const [r0, r1] = f.refs as [string, string]
    const storeB = (ref: string) =>
      new NativeGitPlaintextStore({
        cacheDir: f.cacheDir,
        gitBinary: f.control.binary,
        publication: "remoteAuthoritative",
        ref,
        remote: other.url,
      })
    const start = (await f.control.calls()).length
    // Validating and cached cold opens of B's r0 on A's cache: B has no
    // confirmed revision there; the group's base is A's verified state.
    for (const freshness of ["validate", "cached"] as const) {
      const opened = await GitDb.open({ freshness, store: storeB(r0) }).catch(
        (caught: unknown) => caught,
      )
      if (opened instanceof GitDb) {
        // Never A's rows (the defect): fail with what was disclosed.
        expect(await opened.query("SELECT id FROM items ORDER BY id")).toEqual([])
      }
      expect(opened).toBeInstanceOf(GitDbGroupPublicationPendingError)
      expect((opened as GitDbGroupPublicationPendingError).transactionId).toBe(
        unknown.transactionId,
      )
    }
    // Batched opens (validate and cached): refused per ref, nothing served.
    for (const freshness of ["validate", "cached"] as const) {
      const batch = await openNativeGitDatabases({
        cacheDir: f.cacheDir,
        freshness,
        gitBinary: f.control.binary,
        refs: [r0, r1],
        remote: other.url,
      })
      for (const entry of batch.entries) {
        if (entry.status === "opened") {
          expect(await entry.db.query("SELECT id FROM items ORDER BY id")).toEqual([])
        }
        expect(entry).toMatchObject({ status: "failed" })
        expect((entry as { error: Error }).error).toBeInstanceOf(GitDbGroupPublicationPendingError)
      }
      expect(batch.remoteOperations).toEqual([])
    }
    // Zero network operations for every refusal above.
    expect(await networkSince(f.control, start)).toEqual([])
    // The publishing authority itself keeps its pending view: its confirmed
    // revision, or (none confirmed on the cache) its own verified base.
    const own = f.store(r0)
    await runGit(["--git-dir", f.cacheDir, "update-ref", "-d", own.confirmedRevisionRef])
    const pendingOwn = await GitDb.open({ store: own })
    expect(pendingOwn.getRevision()?.revision).toBe(unknown.participants[0]?.expectedRevision)
    expect(
      (await pendingOwn.query("SELECT id FROM items ORDER BY id")).map((row) => row["id"]),
    ).toEqual(["seed-0"])
    // A remote spelling is a cache key rather than evidence of where it
    // currently points. Reusing it for B must not serve A's recorded base.
    await runGit(["--git-dir", f.cacheDir, "remote", "set-url", "origin", other.url])
    for (const freshness of ["validate", "cached"] as const) {
      await expect(GitDb.open({ freshness, store: f.store(r0) })).rejects.toBeInstanceOf(
        GitDbGroupPublicationPendingError,
      )
    }
    await runGit(["--git-dir", f.cacheDir, "remote", "set-url", "origin", f.remote.url])
    // Another spelling of the recorded repository itself (a symlink, its own
    // bookkeeping key, nothing confirmed): the same physical repository,
    // proven locally, so it gets the same pending view.
    const link = join(await scratch("same"), "repo.git")
    await symlink(f.remote.gitDir, link)
    const alias = await GitDb.open({
      store: new NativeGitPlaintextStore({
        cacheDir: f.cacheDir,
        gitBinary: f.control.binary,
        publication: "remoteAuthoritative",
        ref: r1,
        remote: link,
      }),
    })
    expect(alias.getRevision()?.revision).toBe(unknown.participants[1]?.expectedRevision)
    expect((await alias.query("SELECT id FROM items ORDER BY id")).map((row) => row["id"])).toEqual(
      ["seed-1"],
    )
    expect(await networkSince(f.control, start)).toEqual([])
    // Once the group is resolved, B's authority opens B's own rows.
    expect(
      await resolveGroupPublication({
        cacheDir: f.cacheDir,
        gitBinary: f.control.binary,
        remote: f.remote.url,
        transactionId: unknown.transactionId,
      }),
    ).toMatchObject({ status: "committed" })
    const fresh = await GitDb.open({ store: storeB(r0) })
    expect((await fresh.query("SELECT id FROM items ORDER BY id")).map((row) => row["id"])).toEqual(
      ["b-0"],
    )
  })

  describe.each<{
    readonly mode: NativeGitPublicationMode
    readonly spelling: "path" | "symlink"
  }>([
    { mode: "sync", spelling: "path" },
    { mode: "localFirst", spelling: "symlink" },
    { mode: "remoteAuthoritative", spelling: "symlink" },
  ])("$mode writer through another spelling ($spelling)", ({ mode, spelling }) => {
    it("cannot push between its block check and the push while an overlapping group arms", async () => {
      const f = await certified(3)
      const [r0, , r2] = f.refs as [string, string, string]
      const remote =
        spelling === "path"
          ? f.remote.gitDir
          : await (async () => {
              const link = join(await scratch("alias"), "repo.git")
              await symlink(f.remote.gitDir, link)
              return link
            })()
      // The writer's own Git wrapper holds its push, after its block check,
      // until the test releases it.
      const root = await scratch("gate")
      const reached = join(root, "reached")
      const release = join(root, "release")
      // Never leave a held writer behind, even when an assertion fails.
      cleanup.push(async () => await writeFile(release, "").catch(() => undefined))
      const gate = await gitControl(root, {
        gate: {
          pattern: '*" push "*',
          script: `: > '${reached}'; while [ ! -e '${release}' ]; do sleep 0.02; done`,
        },
      })
      const store = new NativeGitPlaintextStore({
        cacheDir: f.cacheDir,
        gitBinary: gate.binary,
        publication: mode,
        ref: r0,
        remote,
        ...(mode === "localFirst" ? { bootstrap: "remote" as const } : {}),
      })
      const db = await GitDb.open({ store })
      if (mode === "localFirst") {
        // A local commit stays local and allowed (no network).
        await db.execute("INSERT INTO items (id, owner, qty) VALUES ('raced', 'w', 1)")
      }
      await gate.arm("gate")
      const write =
        mode === "localFirst"
          ? store.flush()
          : db.execute("INSERT INTO items (id, owner, qty) VALUES ('raced', 'w', 1)")
      void write.catch(() => undefined)
      await waitUntil(async () => existsSync(reached))
      // The group overlapping r0 (with a lost report, so it would stay
      // unresolved and armed) starts while the writer is between its check
      // and its push.
      await f.control.arm("noPush")
      const group = transactAcross(
        participants(f.dbs.slice(0, 2)),
        async (tx) => await insertEach(tx, "group"),
      ).catch((caught: unknown) => caught)
      const first = await Promise.race([
        group.then(() => "group finished" as const),
        waitUntil(async () => (await blocks(f.cacheDir)).length > 0, 4_000).then(
          () => "group armed" as const,
          () => "group waiting" as const,
        ),
      ])
      // The group must neither arm nor finish while the writer may still push.
      expect(first).toBe("group waiting")
      expect(await blocks(f.cacheDir)).toEqual([])
      // An unrelated ref publishes meanwhile.
      const before = await refAt(f.remote, r2)
      await (f.dbs[2] as GitDb).execute(
        "INSERT INTO items (id, owner, qty) VALUES ('free', 'f', 1)",
      )
      expect(await refAt(f.remote, r2)).not.toBe(before)
      await writeFile(release, "")
      const written = await write
      if (mode === "localFirst") {
        expect((written as { status: string }).status).toBe("confirmed")
      }
      const pushedTip = await refAt(f.remote, r0)
      // Only now does the group record and arm; its lease on r0 is stale.
      const outcome = await group
      await f.control.disarm("noPush")
      expect(outcome).toBeInstanceOf(GitDbGroupPublicationUncertainError)
      const id = (outcome as GitDbGroupPublicationUncertainError).transactionId
      expect((await blocks(f.cacheDir)).length).toBe(2)
      // Armed, the group refuses the same writer through its spelling.
      const again =
        mode === "localFirst"
          ? await (async () => {
              await db.execute("INSERT INTO items (id, owner, qty) VALUES ('later', 'w', 1)")
              return await store.flush()
            })()
          : await db
              .execute("INSERT INTO items (id, owner, qty) VALUES ('later', 'w', 1)")
              .catch((caught: unknown) => caught)
      if (mode === "localFirst") {
        expect((again as { status: string }).status).not.toBe("confirmed")
      } else {
        expect(again).toBeInstanceOf(GitDbGroupPublicationPendingError)
      }
      expect(await refAt(f.remote, r0)).toBe(pushedTip)
      // The writer's push landed before the group existed: the group
      // resolves as excluded (no candidate, r0 advanced past its lease).
      expect(
        await resolveGroupPublication({
          cacheDir: f.cacheDir,
          gitBinary: f.control.binary,
          remote: f.remote.url,
          transactionId: id,
        }),
      ).toMatchObject({ evidence: "excluded", status: "notCommitted" })
    })
  })

  describe("recovery attribution", () => {
    /**
     * An unresolved group on A (nothing pushed: every ref at its lease) and
     * a mirror B of A that holds every staged candidate at its ref.
     */
    async function unresolvedWithMirror(f: Fleet) {
      const unknown = await unknownGroup(f, "noPush", "attr")
      const bases = await remoteRefs(f)
      const mirror = join(await scratch("mirror"), "mirror.git")
      await runGit(["clone", "--quiet", "--mirror", "--ref-format=reftable", f.remote.url, mirror])
      await runGit([
        "--git-dir",
        f.cacheDir,
        "push",
        "--quiet",
        mirror,
        ...unknown.participants.map((entry) => `${entry.candidateRevision}:${entry.ref}`),
      ])
      return { bases, mirror, unknown }
    }

    async function expectStillUnresolved(
      f: Fleet,
      unknown: GitDbGroupPublicationUncertainError,
      bases: readonly (string | null)[],
    ) {
      expect(await remoteRefs(f)).toEqual(bases)
      expect((await blocks(f.cacheDir)).length).toBe(f.refs.length)
      for (const [index, ref] of f.refs.entries()) {
        const confirmed = await runGitAllowFailure([
          "--git-dir",
          f.cacheDir,
          "rev-parse",
          "--verify",
          "--quiet",
          f.store(ref).confirmedRevisionRef,
        ])
        expect(confirmed.stdout.toString("utf8").trim()).toBe(bases[index])
      }
      // Restored, the recorded repository shows every ref at its lease.
      expect(
        await resolveGroupPublication({
          cacheDir: f.cacheDir,
          gitBinary: f.control.binary,
          remote: f.remote.url,
          transactionId: unknown.transactionId,
        }),
      ).toMatchObject({ reason: "remoteAtExpected", status: "unknown" })
    }

    it("a symlink re-pointed to a mirror between certification and fetch settles nothing", async () => {
      const f = await certified(2)
      const { bases, mirror, unknown } = await unresolvedWithMirror(f)
      const link = join(await scratch("link"), "repo.git")
      await symlink(f.remote.gitDir, link)
      const root = await scratch("retarget")
      const resolver = await gitControl(root, {
        retarget: { pattern: '*" fetch "*', script: `ln -sfn '${mirror}' '${link}'` },
      })
      await resolver.arm("retarget")
      const resolved = await resolveGroupPublication({
        cacheDir: f.cacheDir,
        gitBinary: resolver.binary,
        remote: link,
        transactionId: unknown.transactionId,
      })
      expect(resolved).toMatchObject({ reason: "repositoryChanged", status: "unknown" })
      // An explicit retry through the re-pointed alias: refused before any
      // network operation, nothing pushed anywhere.
      const start = (await resolver.calls()).length
      expect(
        await resolveGroupPublication({
          cacheDir: f.cacheDir,
          gitBinary: resolver.binary,
          remote: link,
          retry: true,
          transactionId: unknown.transactionId,
        }),
      ).toMatchObject({ reason: "repositoryChanged", status: "unknown" })
      expect(await networkSince(resolver, start)).toEqual([])
      await rm(link)
      await expectStillUnresolved(f, unknown, bases)
    })

    it("a URL rewrite to a mirror added between certification and fetch settles nothing", async () => {
      const f = await certified(2)
      const { bases, mirror, unknown } = await unresolvedWithMirror(f)
      const physical = pathToFileURL(await realpath(f.remote.gitDir)).href
      const git = await realGit()
      const rules = [f.remote.url, physical]
        .map(
          (from) =>
            `'${git}' --git-dir '${f.cacheDir}' config --add 'url.${pathToFileURL(mirror).href}.insteadOf' '${from}'`,
        )
        .join("; ")
      const resolver = await gitControl(await scratch("rewrite"), {
        rewrite: { pattern: '*" fetch "*', script: rules },
      })
      await resolver.arm("rewrite")
      for (const retry of [false, true]) {
        expect(
          await resolveGroupPublication({
            cacheDir: f.cacheDir,
            gitBinary: resolver.binary,
            remote: f.remote.url,
            retry,
            transactionId: unknown.transactionId,
          }),
        ).toMatchObject({ reason: "repositoryChanged", status: "unknown" })
        await resolver.disarm("rewrite")
      }
      // Nothing was ever pushed by the resolutions.
      expect((await resolver.pushes()).length).toBe(0)
      await runGit([
        "--git-dir",
        f.cacheDir,
        "config",
        "--unset-all",
        `url.${pathToFileURL(mirror).href}.insteadOf`,
      ])
      await expectStillUnresolved(f, unknown, bases)
    })

    it("replaced (grafted) history in the cache never makes a candidate look landed", async () => {
      const f = await certified(2)
      const unknown = await unknownGroup(f, "noPush", "graft")
      // A peer advances every ref append-only without the candidates.
      const peer = await f.peer()
      for (const peerDb of peer.dbs) {
        await peerDb.execute("INSERT INTO items (id, owner, qty) VALUES ('peer', 'p', 1)")
      }
      const tips = (await remoteRefs(f)) as string[]
      await runGit(["--git-dir", f.cacheDir, "fetch", "--quiet", f.remote.url, ...tips])
      // Replace refs in the cache claim each tip descends from its candidate.
      for (const [index, entry] of unknown.participants.entries()) {
        await runGit([
          "--git-dir",
          f.cacheDir,
          "replace",
          "--graft",
          tips[index] as string,
          entry.candidateRevision as string,
        ])
      }
      expect(
        await resolveGroupPublication({
          cacheDir: f.cacheDir,
          gitBinary: f.control.binary,
          remote: f.remote.url,
          transactionId: unknown.transactionId,
        }),
      ).toMatchObject({ evidence: "excluded", status: "notCommitted" })
    })
  })
})
