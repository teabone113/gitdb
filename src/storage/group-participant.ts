import type { GitDbStore } from "./store.js"

/**
 * Module-internal key under which a store describes itself as a possible
 * participant of a cross-database transaction (#30). It is not exported from
 * the package entry points: a store opts in by implementing the method, and
 * only GitDB's own stores do.
 */
export const GROUP_PARTICIPANT: unique symbol = Symbol("gitdb.groupParticipant")

/**
 * What a cross-database transaction needs to know about one participant's
 * store to decide whether participants can be staged together and later
 * published by one group publication.
 */
export type GitDbGroupParticipantStore = {
  /**
   * Identity of the remote repository (provider and repository), with any
   * credentials removed. Participants must share it: no cross-repository
   * transaction exists.
   */
  readonly repository: string
  /**
   * The local object store candidates are written to (for the native Git
   * store, the resolved shared bare cache). Participants must share it, so
   * one group publication can send every candidate from one place.
   */
  readonly cache: string
  /** The full database ref, canonical (`refs/heads/main`, `refs/gitdb-data/...`). */
  readonly ref: string
  /** The database prefix inside the ref's tree. */
  readonly prefix: string
  /** The store's publication mode; only `remoteAuthoritative` can participate. */
  readonly publication: string
  /**
   * Refuses (throws) while this participant has an unresolved publication
   * attempt or unpublished local-first work on its authority. Reads durable
   * local state only; no network operation.
   */
  assertReady(): Promise<void>
}

type ParticipantCapable = GitDbStore & {
  readonly [GROUP_PARTICIPANT]?: () => GitDbGroupParticipantStore
}

/** The participant description of `store`, or `null` when the store cannot participate. */
export function groupParticipantOf(store: GitDbStore): GitDbGroupParticipantStore | null {
  const describe = (store as ParticipantCapable)[GROUP_PARTICIPANT]
  return typeof describe === "function" ? describe.call(store) : null
}
