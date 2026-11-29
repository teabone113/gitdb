import type { GitDb } from "../../src/gitdb/database.js"
import { runGitAllowFailure } from "../../src/native-git/git-cli.js"
import type { NativeGitPlaintextStore } from "../../src/native-git/native-git-plaintext-store.js"
import type { GitDbStagedRevision } from "../../src/storage/store.js"
import { segmentId } from "../../src/types.js"

/**
 * TEST-ONLY hermetic group transport for #29. It is not the #31 publisher:
 * it has no recovery journal, no capability probe, no participant-set
 * validation and no local promotion. It exists only to produce a real,
 * controlled group refusal (or acceptance) from one `git push --atomic` with
 * an explicit `--force-with-lease` per ref against a bare remote, so the
 * conflict and refresh seams can be exercised end to end.
 */

export type TestParticipant = {
  readonly db: GitDb
  readonly store: NativeGitPlaintextStore
}

export type TestStagedParticipant = {
  readonly ref: string
  readonly prefix: string
  readonly expectedRevision: string | null
  readonly staged: GitDbStagedRevision
}

/**
 * Stages one SQL mutation on exactly the revision the handle serves, through
 * the public `pinRevision`/`stage` store contract. The store's cache must be
 * private to the claimant, so the cached pin is the handle's revision.
 */
export async function stageOnHandle(
  participant: TestParticipant,
  sql: string,
): Promise<TestStagedParticipant> {
  const { db, store } = participant
  const pinned = await store.pinRevision({ freshness: "cached" })
  try {
    const installed = db.getRevision()?.revision ?? null
    if (pinned.revision !== installed) {
      throw new Error(`cache pin ${pinned.revision} is not the handle's revision ${installed}`)
    }
    const manifest = pinned.manifest
    if (manifest === null || pinned.stage === undefined) {
      throw new Error("participant must be an initialized revision-aware database")
    }
    const sequence = manifest.sequence + 1
    const at = new Date().toISOString()
    const staged = await pinned.stage({
      manifest: {
        ...manifest,
        logSegments: [...manifest.logSegments, segmentId(sequence.toString().padStart(20, "0"))],
        sequence,
        updatedAt: at,
      },
      mutations: [{ at, sequence, sql }],
    })
    return {
      expectedRevision: pinned.revision,
      prefix: store.databaseIdentity.prefix,
      ref: store.ref,
      staged,
    }
  } finally {
    await pinned.release()
  }
}

export type TestGroupOutcome =
  | { readonly status: "accepted" }
  | { readonly status: "refused"; readonly stderr: string; readonly porcelain: string }

/** One `git push --atomic` of every staged candidate, each under its own explicit lease. */
export async function pushGroupAtomically(input: {
  readonly cacheDir: string
  readonly remote: string
  readonly gitBinary?: string
  readonly participants: readonly TestStagedParticipant[]
}): Promise<TestGroupOutcome> {
  const result = await runGitAllowFailure(
    [
      "--git-dir",
      input.cacheDir,
      "push",
      "--atomic",
      "--porcelain",
      "--no-verify",
      ...input.participants.map(
        (participant) =>
          `--force-with-lease=${participant.ref}:${participant.expectedRevision ?? ""}`,
      ),
      input.remote,
      ...input.participants.map(
        (participant) => `${participant.staged.revision}:${participant.ref}`,
      ),
    ],
    { gitBinary: input.gitBinary ?? "git" },
  )
  for (const participant of input.participants) {
    await participant.staged.discard().catch(() => undefined)
  }
  if (result.exitCode === 0) return { status: "accepted" }
  const porcelain = result.stdout.toString("utf8")
  if (!/\[rejected\]|\[remote rejected\]/.test(porcelain)) {
    throw new Error(`test transport push failed without a definite refusal: ${result.stderr}`)
  }
  return { porcelain, status: "refused", stderr: result.stderr }
}
