import { chmod, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { z } from "zod"
import {
  defineTable,
  GitDb,
  GitDbPublicationRejectedError,
  GitDbPublicationUncertainError,
  GitDbRevisionConflictError,
  type NativeGitPendingPublication,
  NativeGitPublicationRejectedError,
  NativeGitPublicationUncertainError,
  NativeGitRefConflictError,
} from "../src/index.js"
import { runGit } from "../src/native-git/git-cli.js"
import {
  NativeGitProviderRefusedError,
  type NativeGitRunner,
  pushWithLease,
} from "../src/native-git/native-git-publication.js"
import { type BareGitHubRemote, hermeticGitEnvironment } from "./native-git-fixtures.js"
import { PublicationModeLab } from "./support/publication-modes.js"

/**
 * How a conditional push's outcome is classified from Git's own push status
 * (#13 review). `git push --porcelain` prints one line per ref; flag `!`
 * covers both an explicit refusal and a missing report:
 *
 * - `[remote rejected] (<reason>)`: the remote's report-status said
 *   `ng <ref> <reason>` for this ref, an explicit per-ref refusal. GitHub's
 *   `(failed)` is one such reason. Definite: nothing was published.
 * - `[remote failure] (remote failed to report status)`: the remote accepted
 *   the commands and the pack (`unpack ok`) but no per-ref status arrived.
 *   The remote may have applied the update: the outcome is unknown.
 *
 * A fake `receive-pack` (`support/report-status-proxy.mjs`) runs the real one
 * against a real bare remote and rewrites only the per-ref report lines.
 */

const Task = defineTable({
  columns: { claimed_by: "STRING", id: "STRING", status: "STRING" },
  name: "tasks",
  primaryKey: "id",
  row: z.object({ claimed_by: z.string(), id: z.string(), status: z.string() }),
})

const PROXY = fileURLToPath(new URL("./support/report-status-proxy.mjs", import.meta.url))

describe("push report-status classification", { timeout: 300_000 }, () => {
  const lab = new PublicationModeLab(() => undefined)

  beforeAll(() => {
    hermeticGitEnvironment()
  })

  afterEach(async () => {
    await lab.dispose()
  })

  /**
   * A `gitBinary` that, while `mode` holds a value, runs every push through
   * the report-status proxy in that mode (`drop` or `ngfailed`).
   */
  async function proxied(maskPushExitCode: boolean) {
    const root = await lab.scratch("report-status")
    const realGit = `${(await runGit(["--exec-path"])).stdout.toString("utf8").trim()}/git`
    const modeFile = join(root, "mode")
    const receivePack = join(root, "receive-pack")
    await writeFile(
      receivePack,
      `#!/bin/sh\nREAL_GIT='${realGit}' RP_MODE="$(cat '${modeFile}' 2>/dev/null)" exec '${process.execPath}' '${PROXY}' "$@"\n`,
    )
    await chmod(receivePack, 0o755)
    const binary = join(root, "git")
    await writeFile(
      binary,
      [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> '${join(root, "calls.log")}'`,
        `if [ -s '${modeFile}' ]; then`,
        // Rebuild the arguments with --receive-pack right after `push`.
        '  first=1; for a in "$@"; do',
        '    if [ "$first" = 1 ]; then set --; first=0; fi',
        '    set -- "$@" "$a"',
        `    if [ "$a" = push ]; then is_push=1; set -- "$@" '--receive-pack=${receivePack}'; fi`,
        "  done",
        ...(maskPushExitCode
          ? [`  if [ "$is_push" = 1 ]; then '${realGit}' "$@"; exit 0; fi`]
          : []),
        "fi",
        `exec '${realGit}' "$@"`,
        "",
      ].join("\n"),
    )
    await chmod(binary, 0o755)
    return {
      binary,
      arm: async (mode: "drop" | "ngfailed") => await writeFile(modeFile, mode),
      disarm: async () => await rm(modeFile, { force: true }),
    }
  }

  /** The remote's update hook declines every update while armed. */
  async function declining(remote: BareGitHubRemote) {
    const hook = join(remote.gitDir, "hooks", "update")
    return {
      arm: async () => {
        await writeFile(hook, "#!/bin/sh\necho 'declined by test' >&2\nexit 1\n")
        await chmod(hook, 0o755)
      },
      disarm: async () => await rm(hook, { force: true }),
    }
  }

  async function seeded(publication: "remoteAuthoritative" | "sync", maskPushExitCode = false) {
    const remote = await lab.remote()
    const seed = await GitDb.open({
      store: lab.native({ cacheDir: await lab.cacheDir(), remote: remote.url }),
      syncSchema: true,
      tables: [Task],
    })
    await seed.table(Task).insert({ claimed_by: "", id: "task-1", status: "pending" })
    const proxy = await proxied(maskPushExitCode)
    const cacheDir = await lab.cacheDir()
    const store = () =>
      lab.native({ cacheDir, gitBinary: proxy.binary, publication, remote: remote.url })
    return { db: await GitDb.open({ store: store() }), proxy, remote, store }
  }

  const claim = "UPDATE tasks SET status = 'claimed', claimed_by = 'w1' WHERE id = 'task-1'"
  const committed = async (remote: BareGitHubRemote) =>
    await (
      await GitDb.open({
        store: lab.native({ cacheDir: await lab.cacheDir(), remote: remote.url }),
      })
    ).query("SELECT * FROM tasks ORDER BY id")

  it.each([
    false,
    true,
  ])("reports an accepted update whose per-ref status was lost as uncertain (masked exit: %s)", async (maskPushExitCode) => {
    const { db, proxy, remote, store } = await seeded("remoteAuthoritative", maskPushExitCode)
    const base = await remote.head()
    await proxy.arm("drop")
    const error = await db.execute(claim).catch((caught: unknown) => caught)
    await proxy.disarm()
    // The remote applied the update; only the report was lost.
    const tip = await remote.head()
    expect(tip).not.toBe(base)
    expect(error).toBeInstanceOf(GitDbPublicationUncertainError)
    expect(error).not.toBeInstanceOf(GitDbPublicationRejectedError)
    expect((error as Error).message).toMatch(/remote failed to report status/)
    expect((error as GitDbPublicationUncertainError).candidateRevision).toBe(tip)
    // Nothing was promoted; the attempt stays pending until resolved.
    expect(db.getRevision()?.revision).toBe(base)
    const pending = (await store().readPendingPublication()) as NativeGitPendingPublication
    expect(pending).toMatchObject({ candidateRevision: tip, expectedRevision: base })
    await expect(
      store().resolvePendingPublication({ attemptId: pending.attemptId }),
    ).resolves.toMatchObject({
      attemptId: pending.attemptId,
      candidateRevision: tip,
      status: "committed",
    })
    await db.refresh()
    expect(await db.query("SELECT status FROM tasks")).toEqual([{ status: "claimed" }])
    expect(await committed(remote)).toEqual([{ claimed_by: "w1", id: "task-1", status: "claimed" }])
  })

  it("keeps an explicit per-ref refusal, including GitHub's '(failed)', definite", async () => {
    const { db, proxy, remote, store } = await seeded("remoteAuthoritative")
    const base = await remote.head()
    const hook = await declining(remote)
    await hook.arm()
    await proxy.arm("ngfailed")
    const error = await db.execute(claim).catch((caught: unknown) => caught)
    await proxy.disarm()
    await hook.disarm()
    expect(error).toBeInstanceOf(GitDbPublicationRejectedError)
    expect(error).not.toBeInstanceOf(GitDbRevisionConflictError)
    expect(error).not.toBeInstanceOf(GitDbPublicationUncertainError)
    expect((error as Error).message).toMatch(/\[remote rejected\] \(failed\)/)
    expect(await remote.head()).toBe(base)
    expect(await store().readPendingPublication()).toBeNull()
    // Settled as not committed; the application may write again explicitly.
    await db.execute(claim)
    expect(await committed(remote)).toEqual([{ claimed_by: "w1", id: "task-1", status: "claimed" }])
  })

  it("classifies the same statuses identically for a synchronous (Phase 1) push", async () => {
    const { db, proxy, remote } = await seeded("sync")
    const hook = await declining(remote)
    await hook.arm()
    await proxy.arm("ngfailed")
    const refused = await db.execute(claim).catch((caught: unknown) => caught)
    await hook.disarm()
    expect(refused).toBeInstanceOf(NativeGitPublicationRejectedError)
    expect((refused as Error).message).toMatch(/\[remote rejected\] \(failed\)/)

    const base = await remote.head()
    await proxy.arm("drop")
    const lost = await db.execute(claim).catch((caught: unknown) => caught)
    await proxy.disarm()
    expect(await remote.head()).not.toBe(base)
    expect(lost).toBeInstanceOf(NativeGitPublicationUncertainError)
    expect(lost).not.toBeInstanceOf(NativeGitPublicationRejectedError)
  })
})

describe("pushWithLease receive-pack lease race classification", () => {
  const CANDIDATE = "a".repeat(40)
  const EXPECTED = "b".repeat(40)
  const CURRENT = "c".repeat(40)
  const OTHER = "d".repeat(40)

  function fakeGit(output: {
    readonly exitCode?: number
    readonly stderr: string
    readonly stdout: string
  }): NativeGitRunner {
    return async () => ({
      exitCode: output.exitCode ?? 1,
      stderr: output.stderr,
      stdout: Buffer.from(output.stdout, "utf8"),
    })
  }

  function porcelain(ref: string, summary: string, flag = "!"): string {
    return `To /tmp/bare.git\n${flag}\t${CANDIDATE}:${ref}\t${summary}\nDone\n`
  }

  it("classifies Git 2.47 generic ref-update rejection with matching update lease diagnostic as a conflict without leaking raw stderr", async () => {
    const ref = "refs/heads/exists"
    const stderr = [
      `remote: error: cannot lock ref '${ref}': is at ${CURRENT} but expected ${EXPECTED}        `,
      "To /tmp/bare.git",
      ` ! [remote rejected] ${CANDIDATE} -> exists (failed to update ref)`,
      "error: failed to push some refs to '/tmp/bare.git'",
      "",
    ].join("\n")
    const error = await pushWithLease(
      fakeGit({ stderr, stdout: porcelain(ref, "[remote rejected] (failed to update ref)") }),
      { commit: CANDIDATE, expected: EXPECTED, label: "exists", ref, remote: "/tmp/bare.git" },
    ).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(NativeGitRefConflictError)
    expect((error as Error).message).toContain("[remote rejected] (failed to update ref)")
    expect((error as Error).message).not.toContain("cannot lock ref")
    expect((error as Error).message).not.toContain(CURRENT)
    expect((error as Error).message).not.toContain(EXPECTED)
    expect((error as Error).message).not.toContain("/tmp/bare.git")
  })

  it("classifies Git 2.47 generic ref-update rejection with matching create lease diagnostic as a conflict without leaking raw stderr", async () => {
    const ref = "refs/heads/fresh"
    const stderr = [
      `remote: error: cannot lock ref '${ref}': reference already exists        `,
      "To /tmp/bare.git",
      ` ! [remote rejected] ${CANDIDATE} -> fresh (failed to update ref)`,
      "error: failed to push some refs to '/tmp/bare.git'",
      "",
    ].join("\n")
    const error = await pushWithLease(
      fakeGit({ stderr, stdout: porcelain(ref, "[remote rejected] (failed to update ref)") }),
      { commit: CANDIDATE, expected: null, label: "fresh", ref, remote: "/tmp/bare.git" },
    ).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(NativeGitRefConflictError)
    expect((error as Error).message).toContain("[remote rejected] (failed to update ref)")
    expect((error as Error).message).not.toContain("cannot lock ref")
    expect((error as Error).message).not.toContain("reference already exists")
    expect((error as Error).message).not.toContain("/tmp/bare.git")
  })

  it("keeps missing porcelain status uncertain even when stderr has a matching lease diagnostic", async () => {
    const ref = "refs/heads/exists"
    const stderr = `remote: error: cannot lock ref '${ref}': is at ${CURRENT} but expected ${EXPECTED}        \n`
    const error = await pushWithLease(fakeGit({ stderr, stdout: "" }), {
      commit: CANDIDATE,
      expected: EXPECTED,
      label: "exists",
      ref,
      remote: "/tmp/bare.git",
    }).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(NativeGitPublicationUncertainError)
    expect(error).not.toBeInstanceOf(NativeGitRefConflictError)
    expect(error).not.toBeInstanceOf(NativeGitPublicationRejectedError)
  })

  it("keeps [remote failure] uncertain even when stderr has a matching lease diagnostic", async () => {
    const ref = "refs/heads/exists"
    const stderr = `remote: error: cannot lock ref '${ref}': is at ${CURRENT} but expected ${EXPECTED}        \n`
    const error = await pushWithLease(
      fakeGit({
        stderr,
        stdout: porcelain(ref, "[remote failure] (remote failed to report status)"),
      }),
      { commit: CANDIDATE, expected: EXPECTED, label: "exists", ref, remote: "/tmp/bare.git" },
    ).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(NativeGitPublicationUncertainError)
    expect(error).not.toBeInstanceOf(NativeGitRefConflictError)
  })

  it.each([
    {
      expected: EXPECTED,
      name: "no matching diagnostic in stderr",
      ref: "refs/heads/exists",
      stderr: "remote: error: failed to update reference on server\n",
      summary: "[remote rejected] (failed to update ref)",
    },
    {
      expected: EXPECTED,
      name: "diagnostic for a different ref",
      ref: "refs/heads/exists",
      stderr: `remote: error: cannot lock ref 'refs/heads/other': is at ${CURRENT} but expected ${EXPECTED}        \n`,
      summary: "[remote rejected] (failed to update ref)",
    },
    {
      expected: EXPECTED,
      name: "diagnostic with wrong expected OID",
      ref: "refs/heads/exists",
      stderr: `remote: error: cannot lock ref 'refs/heads/exists': is at ${CURRENT} but expected ${OTHER}        \n`,
      summary: "[remote rejected] (failed to update ref)",
    },
    {
      expected: null,
      name: "create lease with update diagnostic",
      ref: "refs/heads/fresh",
      stderr: `remote: error: cannot lock ref 'refs/heads/fresh': is at ${CURRENT} but expected ${EXPECTED}        \n`,
      summary: "[remote rejected] (failed to update ref)",
    },
    {
      expected: EXPECTED,
      name: "update lease with create diagnostic",
      ref: "refs/heads/exists",
      stderr:
        "remote: error: cannot lock ref 'refs/heads/exists': reference already exists        \n",
      summary: "[remote rejected] (failed to update ref)",
    },
    {
      expected: null,
      name: "unrelated hook prefix before diagnostic",
      ref: "refs/heads/fresh",
      stderr:
        "remote: hook: remote: error: cannot lock ref 'refs/heads/fresh': reference already exists        \n",
      summary: "[remote rejected] (failed to update ref)",
    },
    {
      expected: null,
      name: "trailing hook text after diagnostic",
      ref: "refs/heads/fresh",
      stderr:
        "remote: error: cannot lock ref 'refs/heads/fresh': reference already exists (from hook)\n",
      summary: "[remote rejected] (failed to update ref)",
    },
    {
      expected: EXPECTED,
      name: "ambiguous generic '(failed)' rejection",
      ref: "refs/heads/exists",
      stderr: `remote: error: cannot lock ref 'refs/heads/exists': is at ${CURRENT} but expected ${EXPECTED}        \n`,
      summary: "[remote rejected] (failed)",
    },
  ])("retains NativeGitPublicationRejectedError for $name", async (scenario) => {
    const error = await pushWithLease(
      fakeGit({
        stderr: scenario.stderr,
        stdout: porcelain(scenario.ref, scenario.summary),
      }),
      {
        commit: CANDIDATE,
        expected: scenario.expected,
        label: scenario.ref,
        ref: scenario.ref,
        remote: "/tmp/bare.git",
      },
    ).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(NativeGitPublicationRejectedError)
    expect(error).not.toBeInstanceOf(NativeGitRefConflictError)
    expect(error).not.toBeInstanceOf(NativeGitProviderRefusedError)
    expect((error as Error).message).not.toContain("cannot lock ref")
  })

  it("retains NativeGitProviderRefusedError for ordinary policy/hook rejection even if stderr mimics a lease diagnostic", async () => {
    const ref = "refs/heads/exists"
    const stderr = `remote: error: cannot lock ref '${ref}': is at ${CURRENT} but expected ${EXPECTED}        \n`
    const error = await pushWithLease(
      fakeGit({
        stderr,
        stdout: porcelain(ref, "[remote rejected] (pre-receive hook declined)"),
      }),
      { commit: CANDIDATE, expected: EXPECTED, label: "exists", ref, remote: "/tmp/bare.git" },
    ).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(NativeGitProviderRefusedError)
    expect(error).not.toBeInstanceOf(NativeGitRefConflictError)
    expect((error as NativeGitProviderRefusedError).reason).toBe("hook")
    expect((error as Error).message).not.toContain("cannot lock ref")
  })
})
