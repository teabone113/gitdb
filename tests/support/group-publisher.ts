import type { GitDbGroupPublication, GitDbGroupPublisher } from "../../src/gitdb/cross-database.js"
import { runGitAllowFailure } from "../../src/native-git/git-cli.js"
import type { GitDbPinnedRevision } from "../../src/storage/store.js"

/**
 * A hermetic stand-in for the #31 group publication, for tests and
 * benchmarks of the #30 staging seam only. It is never shipped.
 *
 * `publish` sends every candidate in ONE `git push --atomic` from the
 * participants' shared cache, with an explicit expected-old lease per ref
 * (create-only for an absent base), so the bare remote applies all updates
 * or none. The acknowledgement is then obtained per participant by a
 * validating `pinRevision({ installed: base })` of its own store: a verified
 * pin of what the remote now holds, which the staging seam checks is
 * exactly the candidate before promoting anything.
 *
 * `hold()` pauses the next publication before its push; `tamper` rewrites
 * the acknowledgement (to exercise group invalidation).
 */
export class HermeticGroupPublisher implements GitDbGroupPublisher {
  readonly publications: GitDbGroupPublication[] = []
  /** `git push` invocations this publisher ran. */
  pushes = 0
  tamper:
    | ((
        published: readonly GitDbPinnedRevision[],
        group: GitDbGroupPublication,
      ) => Promise<readonly GitDbPinnedRevision[]>)
    | undefined
  /** Runs at the start of `publish`, before the push (e.g. to count preparation's Git calls). */
  onPublish: ((group: GitDbGroupPublication) => Promise<void>) | undefined
  #held: { reached: () => void; released: Promise<void> } | null = null

  constructor(readonly remoteUrl: string) {}

  hold(): { readonly reached: Promise<void>; open(): void } {
    let reached: () => void = () => undefined
    let open: () => void = () => undefined
    const reachedPromise = new Promise<void>((resolve) => {
      reached = resolve
    })
    const released = new Promise<void>((resolve) => {
      open = resolve
    })
    this.#held = { reached, released }
    return { open, reached: reachedPromise }
  }

  async publish(group: GitDbGroupPublication): Promise<readonly GitDbPinnedRevision[]> {
    this.publications.push(group)
    await this.onPublish?.(group)
    const held = this.#held
    this.#held = null
    if (held !== null) {
      held.reached()
      await held.released
    }
    const args = ["--git-dir", group.cache, "push", "--atomic", "--porcelain", this.remoteUrl]
    for (const candidate of group.candidates) {
      args.push(`--force-with-lease=${candidate.ref}:${candidate.base ?? ""}`)
    }
    for (const candidate of group.candidates) {
      args.push(`${candidate.candidate}:${candidate.ref}`)
    }
    this.pushes += 1
    const pushed = await runGitAllowFailure(args)
    if (pushed.exitCode !== 0) {
      throw new HermeticGroupRejectedError(
        `hermetic atomic group push of ${group.transactionId} was refused: ${pushed.stderr.trim()} ${pushed.stdout.toString("utf8").trim()}`,
      )
    }
    const published = await Promise.all(
      group.candidates.map(async (candidate) => {
        const pin = candidate.store.pinRevision
        if (pin === undefined) throw new Error("participant store cannot pin revisions")
        return await pin.call(candidate.store, { freshness: "validate", installed: candidate.base })
      }),
    )
    return this.tamper === undefined ? published : await this.tamper(published, group)
  }
}

export class HermeticGroupRejectedError extends Error {
  readonly name = "HermeticGroupRejectedError"
}
