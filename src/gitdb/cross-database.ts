import {
  ConfigError,
  GitDbDatabaseNotFoundError,
  GitDbGroupPromotionError,
  GitDbHandleInvalidatedError,
  GitDbParticipantSetError,
  type GitDbParticipantSetProblem,
  GitDbReadDependencyUnsupportedError,
  GitDbRevisionWriteUnavailableError,
  GitDbStorageError,
} from "../errors.js"
import {
  engineGroupAccess,
  type GitDbEngine,
  type GitDbEngineGroupClaim,
  type GitDbPreparedParticipant,
} from "../sql/engine.js"
import type { GitDbTransaction } from "../sql/transaction.js"
import {
  type GitDbGroupParticipantStore,
  type GitDbLifecycleStage,
  groupParticipantOf,
} from "../storage/group-participant.js"
import type { GitDbPinnedRevision, GitDbStagedRevision, GitDbStore } from "../storage/store.js"
import type { SqlResult, SqlRow } from "../types.js"
import { GitDb } from "./database.js"
import type { GitDbTableDefinition } from "./schema.js"
import { GitDbTable } from "./table.js"

/** Most participants one cross-database transaction declares. */
export const MAX_TRANSACTION_PARTICIPANTS = 100

const ALIAS = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/

/**
 * The databases of one cross-database transaction (#30), declared up front
 * by alias. Every handle must be a remote-authoritative database of the same
 * remote repository on the same local cache, each on its own database ref.
 */
export type GitDbParticipants = Readonly<Record<string, GitDb>>

/**
 * One participant inside a cross-database transaction's callback. Its reads
 * see its own staged writes on top of exactly `base`; its writes are staged
 * as its part of the group candidate. Ordinary queries on the participant's
 * handle keep its installed state throughout.
 */
export interface GitDbParticipantTransaction extends GitDbTransaction {
  readonly alias: string
  /** The participant's database ref. */
  readonly ref: string
  /** The revision its staged state builds on: its handle's installed revision at the claim. */
  readonly base: string | null
  execute(sql: string): Promise<SqlResult>
  query(sql: string): Promise<readonly SqlRow[]>
  /** A typed table handle whose reads and writes run in this participant's transaction. */
  table<Row extends object>(definition: GitDbTableDefinition<Row>): GitDbTable<Row>
  /**
   * Lifecycle (#39): deletes this participant's database ref as part of the
   * group, under an exact expected-old lease on `base` (and `expectedRevision`
   * must equal it when given). The participant must not also be written. On
   * acknowledgement its handle is retired. Throws
   * `GitDbDatabaseNotFoundError` at once when `base` holds no database.
   */
  delete(options?: GitDbLifecycleOptions): void
  /**
   * Lifecycle (#39): moves this participant's database to `ref` (for
   * example from an active to an archive ref) as part of the group: in the
   * group's one atomic push the source ref is deleted under its exact lease
   * on `base` and `ref` is created under a create-only lease, at `base`
   * itself (identical commit and history) or, when this participant was also
   * written in the transaction, at its staged candidate whose only parent is
   * `base`. The database keeps its prefix. On acknowledgement the handle is
   * retired; open the destination explicitly.
   */
  moveTo(ref: string, options?: GitDbLifecycleOptions): void
}

/** Options of a lifecycle operation (#39). */
export type GitDbLifecycleOptions = {
  /**
   * The exact full revision the caller expects the source ref to hold; it
   * must be the handle's installed revision (refresh the handle first
   * otherwise). The lease is always that exact revision.
   */
  readonly expectedRevision?: string
}

/** What a lifecycle participant did once its group was acknowledged (#39). */
export type GitDbParticipantLifecycle =
  | { readonly operation: "delete" }
  | {
      readonly operation: "move"
      /** The destination ref. */
      readonly ref: string
      /** The revision the destination ref was created at. */
      readonly revision: string
    }

export type GitDbParticipantTransactions<P extends GitDbParticipants> = {
  readonly [Alias in keyof P]: GitDbParticipantTransaction
}

/** What one participant's handle installed when the transaction finished. */
export type GitDbParticipantOutcome = {
  readonly alias: string
  readonly ref: string
  /** The exact revision the participant was staged on. */
  readonly base: string | null
  /**
   * The revision its handle now serves (the published candidate, or `base`
   * without a publication); `null` for a lifecycle participant, whose handle
   * is retired.
   */
  readonly revision: string | null
  readonly sequence: number
  readonly writes: number
  /** Set only for a lifecycle participant (#39). */
  readonly lifecycle?: GitDbParticipantLifecycle
}

export type GitDbCrossDatabaseResult<T> = {
  readonly value: T
  /** The group's transaction identity; `null` when nothing was written (nothing published). */
  readonly transactionId: string | null
  /** Every participant, in group order (by ref). */
  readonly participants: readonly GitDbParticipantOutcome[]
}

/** One participant's candidate offered to a group publication. */
export type GitDbGroupCandidate = {
  readonly alias: string
  readonly ref: string
  readonly prefix: string
  /** The exact expected revision of the ref (`null`: the ref must be absent). */
  readonly base: string | null
  /**
   * The candidate revision, a direct child of `base` (a root commit for an
   * absent ref); `null` for a lifecycle participant without writes.
   */
  readonly candidate: string | null
  /** The staged candidate; its own `publish()` is refused by the store. `null` without writes. */
  readonly staged: GitDbStagedRevision | null
  /**
   * A lifecycle participant (#39): the deletion or move its store staged.
   * Its source ref is deleted and, for a move, the destination created; the
   * publisher acknowledges it with `null` (nothing is installed).
   */
  readonly lifecycle: GitDbLifecycleStage | null
  readonly store: GitDbStore
}

/** Everything one group publication must publish together. */
export type GitDbGroupPublication = {
  readonly transactionId: string
  readonly repository: string
  readonly cache: string
  /** Every participant, in group order (by ref). */
  readonly candidates: readonly GitDbGroupCandidate[]
}

/**
 * Publishes a whole group of candidates together, or none of them: one
 * atomic, leased update of every participant ref (#31), never one ref after
 * another. Resolves only once the remote acknowledged every update, with
 * each participant's published revision in `candidates` order (to
 * `confirm()` or `release()`); throws on a conflict, rejection or unknown
 * outcome, having promoted nothing.
 */
export interface GitDbGroupPublisher {
  /**
   * Optional admission check, run once the participant set is validated and
   * before anything is claimed, executed or staged: throws when this group
   * cannot be published atomically (for example an uncertified transport),
   * so the transaction fails closed before its callback runs. `publish`
   * must check again; admission is not a reservation.
   */
  admit?(group: GitDbGroupAdmission): Promise<void>
  /** Each participant's published pin; `null` for a lifecycle participant (#39). */
  publish(group: GitDbGroupPublication): Promise<readonly (GitDbPinnedRevision | null)[]>
}

/** What a group publisher's admission check sees: the declared participants, in group order. */
export type GitDbGroupAdmission = {
  readonly repository: string
  readonly cache: string
  readonly participants: readonly {
    readonly alias: string
    readonly ref: string
    readonly prefix: string
    readonly store: GitDbStore
  }[]
}

type GroupPublisherResolver = (
  participants: readonly GitDbGroupParticipantStore[],
  stores: readonly GitDbStore[],
) => GitDbGroupPublisher | null

const resolvers: GroupPublisherResolver[] = []

/**
 * @internal Registers how a store family publishes groups (#31 wiring point).
 * The Node entry point registers the native Git atomic publisher
 * (the Node-only native Git group publication module); without a registered publisher for
 * the participants' stores, `transactAcross` fails closed.
 */
export function registerGroupPublisher(resolver: GroupPublisherResolver): void {
  resolvers.push(resolver)
}

function resolveGroupPublisher(
  participants: readonly GitDbGroupParticipantStore[],
  stores: readonly GitDbStore[],
): GitDbGroupPublisher | null {
  for (const resolve of resolvers) {
    const publisher = resolve(participants, stores)
    if (publisher !== null) return publisher
  }
  return null
}

/**
 * Cross-database transaction over an explicit participant set (#30, #31).
 *
 * Validates the participant set, then requires a group publisher for it: a
 * publication that updates every participant ref in one atomic, leased
 * push. Without one, or when the publisher's admission refuses the group
 * (for the native Git store: any transport other than a certified local
 * stock receive-pack, see docs/multi-ref/PUBLICATION.md), this fails closed
 * with `GitDbRevisionWriteUnavailableError` (or its subclass
 * `GitDbGroupTransportUnsupportedError`) before anything is claimed,
 * executed, staged or published; it never falls back to publishing
 * participants one after another.
 */
export async function transactAcross<P extends GitDbParticipants, T>(
  participants: P,
  work: (transactions: GitDbParticipantTransactions<P>) => Promise<T>,
): Promise<GitDbCrossDatabaseResult<T>> {
  const declared = declareParticipants(participants)
  const publisher = resolveGroupPublisher(
    declared.map((entry) => entry.identity),
    declared.map((entry) => entry.store),
  )
  if (publisher === null) {
    throw new GitDbRevisionWriteUnavailableError(
      `cross-database transactions over ${declared.map((entry) => entry.identity.ref).join(", ")} are not available: no atomic group publication is available for these stores, and participants are never published one after another; nothing was executed, staged or published`,
    )
  }
  return await runDeclared(declared, work, publisher)
}

/**
 * @internal The staging seam of cross-database transactions (#30), with the
 * group publication injected. `transactAcross` resolves the publisher; tests
 * inject a hermetic one.
 *
 * Semantics (see docs/multi-ref/STAGING.md):
 * 1. The participant set is validated before anything else (same remote
 *    repository and local cache, one remote-authoritative handle per
 *    distinct ref, no ambiguous ref names).
 * 2. Every handle is claimed at once; work queued before the claim finishes
 *    first, and from then on writes, transactions and refreshes on those
 *    handles are refused with `GitDbParticipantBusyError` (never queued, so
 *    a callback cannot wait for itself and overlapping groups never
 *    deadlock). Each participant is then checked for unresolved publication
 *    attempts and unpublished local-first work.
 * 3. The callback runs once, never retried. Each participant's reads see
 *    its own staged writes on exactly its handle's installed revision; refs
 *    are independent observations, not one consistent snapshot.
 * 4. A transaction with writes must write every declared participant: a
 *    read-only participant is refused (`GitDbReadDependencyUnsupportedError`),
 *    since exact-base leases guard only refs that are updated.
 * 5. Every candidate (journal, manifest, due visible snapshot) is staged on
 *    its exact base, read back and checked, as single-ref writes are. Its
 *    store refuses to publish it alone.
 * 6. The publisher publishes the whole group or nothing. Only once it
 *    acknowledged every candidate are all handles promoted, in one
 *    synchronous step; if that cannot be done safely every handle is
 *    invalidated as a group (`GitDbGroupPromotionError`).
 * 7. Whatever happens, every candidate and staged state that was not
 *    installed is discarded and the claim is released.
 */
export async function stageCrossDatabaseTransaction<P extends GitDbParticipants, T>(
  participants: P,
  work: (transactions: GitDbParticipantTransactions<P>) => Promise<T>,
  options: { readonly publisher: GitDbGroupPublisher },
): Promise<GitDbCrossDatabaseResult<T>> {
  const declared = declareParticipants(participants)
  return await runDeclared(declared, work, options.publisher)
}

type Declared = {
  readonly alias: string
  readonly db: GitDb
  readonly engine: GitDbEngine
  readonly identity: GitDbGroupParticipantStore
  readonly store: GitDbStore
}

/** A lifecycle operation a participant asked for in its callback (#39). */
type LifecycleIntent =
  | { readonly operation: "delete" }
  | { readonly operation: "move"; readonly to: string }

function refuse(
  problem: GitDbParticipantSetProblem,
  aliases: readonly string[],
  reason: string,
): GitDbParticipantSetError {
  return new GitDbParticipantSetError(
    `cross-database transaction participants refused: ${reason}; nothing was claimed, executed, staged or published`,
    problem,
    aliases,
  )
}

/** Validates the declared set and returns it in group order (by ref). */
function declareParticipants(participants: GitDbParticipants): readonly Declared[] {
  if (typeof participants !== "object" || participants === null || Array.isArray(participants)) {
    throw refuse("size", [], "participants must be an object of aliases to GitDb handles")
  }
  if (Object.getOwnPropertySymbols(participants).length > 0) {
    throw refuse("alias", [], "participant aliases must be strings")
  }
  const aliases = Object.keys(participants)
  if (aliases.length === 0 || aliases.length > MAX_TRANSACTION_PARTICIPANTS) {
    throw refuse(
      "size",
      aliases,
      `a transaction declares 1 to ${MAX_TRANSACTION_PARTICIPANTS} participants, not ${aliases.length}`,
    )
  }
  const access = engineGroupAccess()
  const seen = new Map<GitDb, string>()
  const declared: Declared[] = []
  for (const alias of aliases) {
    if (!ALIAS.test(alias)) {
      throw refuse("alias", [alias], `alias ${JSON.stringify(alias)} is not a valid name`)
    }
    const db = participants[alias]
    if (!(db instanceof GitDb)) {
      throw refuse("handle", [alias], `participant ${alias} is not a GitDb handle`)
    }
    const earlier = seen.get(db)
    if (earlier !== undefined) {
      throw refuse(
        "duplicateHandle",
        [earlier, alias],
        `${earlier} and ${alias} are the same handle`,
      )
    }
    seen.set(db, alias)
    const engine = db.getEngine()
    const store = access.store(engine)
    const identity = groupParticipantOf(store)
    if (
      identity === null ||
      identity.publication !== "remoteAuthoritative" ||
      engine.getRevision() === undefined ||
      !engine.publishesExactBase
    ) {
      throw refuse(
        "unsupported",
        [alias],
        `participant ${alias} is not a remote-authoritative database with exact-base publication on a store that supports cross-database staging${identity === null ? "" : ` (its publication is ${identity.publication})`}`,
      )
    }
    declared.push({ alias, db, engine, identity, store })
  }
  const first = declared[0] as Declared
  for (const entry of declared) {
    if (entry.identity.repository !== first.identity.repository) {
      throw refuse(
        "mixedRepository",
        [first.alias, entry.alias],
        `${first.alias} and ${entry.alias} are in different remote repositories; cross-repository transactions are not supported`,
      )
    }
    if (entry.identity.cache !== first.identity.cache) {
      throw refuse(
        "mixedCache",
        [first.alias, entry.alias],
        `${first.alias} and ${entry.alias} use different local caches; participants must share one cache`,
      )
    }
  }
  for (let i = 0; i < declared.length; i += 1) {
    for (let j = i + 1; j < declared.length; j += 1) {
      const a = declared[i] as Declared
      const b = declared[j] as Declared
      const problem = refConflict(a.identity.ref, b.identity.ref)
      if (problem !== null) {
        throw refuse(
          problem,
          [a.alias, b.alias],
          problem === "duplicateRef"
            ? `${a.alias} and ${b.alias} both address ${a.identity.ref}${a.identity.prefix === b.identity.prefix ? "" : ` (prefixes ${a.identity.prefix} and ${b.identity.prefix})`}`
            : `${a.alias} (${a.identity.ref}) and ${b.alias} (${b.identity.ref}) cannot be told apart or updated together (they differ only in case, or one is nested below the other)`,
        )
      }
    }
  }
  return declared.sort((a, b) =>
    a.identity.ref < b.identity.ref ? -1 : a.identity.ref > b.identity.ref ? 1 : 0,
  )
}

function refConflict(a: string, b: string): "duplicateRef" | "ambiguousRef" | null {
  if (a === b) return "duplicateRef"
  const x = a.toLowerCase()
  const y = b.toLowerCase()
  if (x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)) return "ambiguousRef"
  return null
}

function newTransactionId(): string {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
}

async function runDeclared<P extends GitDbParticipants, T>(
  declared: readonly Declared[],
  work: (transactions: GitDbParticipantTransactions<P>) => Promise<T>,
  publisher: GitDbGroupPublisher,
): Promise<GitDbCrossDatabaseResult<T>> {
  if (typeof publisher?.publish !== "function") {
    throw new GitDbRevisionWriteUnavailableError(
      "a cross-database transaction requires a group publisher; nothing was executed, staged or published",
    )
  }
  await publisher.admit?.({
    cache: (declared[0] as Declared).identity.cache,
    participants: declared.map((entry) => ({
      alias: entry.alias,
      prefix: entry.identity.prefix,
      ref: entry.identity.ref,
      store: entry.store,
    })),
    repository: (declared[0] as Declared).identity.repository,
  })
  const claim = await engineGroupAccess().claim(declared.map((entry) => entry.engine))
  try {
    await Promise.all(declared.map(async (entry) => await entry.identity.assertReady()))
    const intents: (LifecycleIntent | null)[] = declared.map(() => null)
    let open = true
    const transactions = Object.fromEntries(
      declared.map((entry, index) => [
        entry.alias,
        participantTransaction(
          entry,
          claim.participants[index] as GitDbEngineGroupClaim["participants"][number],
          (intent) => {
            if (!open) {
              throw new ConfigError(
                `participant ${entry.alias}: a lifecycle operation can only be requested while the transaction callback runs`,
              )
            }
            if (intents[index] !== null) {
              throw new ConfigError(
                `participant ${entry.alias} already has a lifecycle operation (${(intents[index] as LifecycleIntent).operation}) in this transaction`,
              )
            }
            intents[index] = intent
          },
        ),
      ]),
    ) as unknown as GitDbParticipantTransactions<P>
    let value: T
    try {
      value = await work(transactions)
    } finally {
      open = false
    }
    const writes = claim.participants.map((participant) => participant.finish())
    const outcome = (revisions: readonly (string | null)[], sequences: readonly number[]) =>
      declared.map(
        (entry, index): GitDbParticipantOutcome => ({
          alias: entry.alias,
          base: (claim.participants[index] as { base: string | null }).base,
          ref: entry.identity.ref,
          revision: revisions[index] ?? null,
          sequence: sequences[index] as number,
          writes: writes[index] as number,
        }),
      )
    const lifecycles = intents.filter((intent) => intent !== null).length
    if (writes.every((count) => count === 0) && lifecycles === 0) {
      return {
        participants: outcome(
          claim.participants.map((participant) => participant.base),
          declared.map((entry) => entry.engine.getRevision()?.sequence ?? 0),
        ),
        transactionId: null,
        value,
      }
    }
    const readOnly = declared.filter((_, index) => writes[index] === 0 && intents[index] === null)
    if (readOnly.length > 0) {
      throw new GitDbReadDependencyUnsupportedError(
        `cross-database transaction read ${readOnly.map((entry) => `${entry.alias} (${entry.identity.ref})`).join(", ")} without writing it; a read-only participant is not guarded by the group publication, so the transaction is refused; nothing was published`,
        readOnly.map((entry) => entry.alias),
        readOnly.map((entry) => entry.identity.ref),
      )
    }
    declared.forEach((entry, index) => {
      const intent = intents[index]
      if (intent?.operation === "delete" && (writes[index] as number) > 0) {
        throw new ConfigError(
          `participant ${entry.alias} (${entry.identity.ref}) is deleted by this transaction and cannot also be written; nothing was published`,
        )
      }
      if (intent !== null && intent !== undefined && entry.identity.stageLifecycle === undefined) {
        throw refuse(
          "unsupported",
          [entry.alias],
          `participant ${entry.alias}'s store does not support lifecycle operations`,
        )
      }
    })
    const transactionId = newTransactionId()
    const settled = await Promise.allSettled(
      claim.participants.map(async (participant, index) =>
        (writes[index] as number) > 0 ? await participant.prepare(transactionId) : null,
      ),
    )
    const failed = settled.find((result) => result.status === "rejected")
    if (failed !== undefined) {
      throw (failed as PromiseRejectedResult).reason
    }
    const prepared = settled.map(
      (result) => (result as PromiseFulfilledResult<GitDbPreparedParticipant | null>).value,
    )
    // Lifecycle participants are staged by their stores (#39): the exact
    // source lease and, for a move, the validated destination and the
    // revision it is created at (the source tip or the staged candidate).
    const stages: (GitDbLifecycleStage | null)[] = []
    for (const [index, entry] of declared.entries()) {
      const intent = intents[index] ?? null
      if (intent === null) {
        stages.push(null)
        continue
      }
      const base = (claim.participants[index] as { base: string | null }).base as string
      const part = prepared[index] ?? null
      stages.push(
        await (
          entry.identity.stageLifecycle as NonNullable<GitDbGroupParticipantStore["stageLifecycle"]>
        )(
          intent.operation === "delete"
            ? { base, operation: "delete", transactionId }
            : {
                base,
                destination: intent.to,
                operation: "move",
                staged: part?.candidate ?? null,
                transactionId,
              },
        ),
      )
    }
    assertDistinctRefs(declared, stages)
    const candidates = declared.map((entry, index): GitDbGroupCandidate => {
      const part = prepared[index] ?? null
      const stage = stages[index] ?? null
      if (part === null && stage === null) {
        throw new GitDbStorageError(`participant ${entry.alias} has writes but no candidate`)
      }
      return {
        alias: entry.alias,
        base: (claim.participants[index] as { base: string | null }).base,
        candidate: part?.candidate.revision ?? null,
        lifecycle: stage,
        prefix: entry.identity.prefix,
        ref: entry.identity.ref,
        staged: part?.candidate ?? null,
        store: entry.store,
      }
    })
    const published = await publisher.publish({
      cache: (declared[0] as Declared).identity.cache,
      candidates,
      repository: (declared[0] as Declared).identity.repository,
      transactionId,
    })
    const retirements = declared.map((entry, index) => {
      const stage = stages[index] ?? null
      if (stage === null) return null
      return new GitDbDatabaseNotFoundError(
        stage.operation === "delete"
          ? `database ${entry.identity.ref} was deleted by cross-database transaction ${transactionId}; this handle is retired and serves, writes and synchronizes nothing more`
          : `database ${entry.identity.ref} was moved to ${stage.destination} by cross-database transaction ${transactionId}; this handle is retired and serves, writes and synchronizes nothing more (open ${stage.destination} explicitly)`,
        entry.identity.ref,
        "retired",
        stage.destination,
      )
    })
    try {
      await claim.promote(published, retirements)
    } catch (error: unknown) {
      const refs = declared.map((entry) => entry.identity.ref)
      const message = `cross-database transaction ${transactionId} was acknowledged by its group publication, but its participants could not all be installed (${error instanceof Error ? error.message : String(error)}); none was installed and every participant handle (${refs.join(", ")}) was invalidated: refresh() each before using it`
      claim.invalidate(new GitDbHandleInvalidatedError(message, { cause: error }))
      await Promise.all(
        (Array.isArray(published) ? published : []).map(
          async (revision: GitDbPinnedRevision | null) =>
            await revision?.release?.().catch(() => undefined),
        ),
      )
      throw new GitDbGroupPromotionError(message, transactionId, refs, { cause: error })
    }
    const finished = outcome(
      candidates.map((candidate) => (candidate.lifecycle === null ? candidate.candidate : null)),
      prepared.map(
        (part, index) =>
          part?.sequence ?? (declared[index] as Declared).engine.getRevision()?.sequence ?? 0,
      ),
    ).map((entry, index): GitDbParticipantOutcome => {
      const stage = stages[index] ?? null
      if (stage === null) return entry
      return {
        ...entry,
        lifecycle:
          stage.operation === "delete"
            ? { operation: "delete" }
            : {
                operation: "move",
                ref: stage.destination as string,
                revision: stage.destinationRevision as string,
              },
      }
    })
    return { participants: finished, transactionId, value }
  } finally {
    await claim.release()
  }
}

/**
 * Every ref the group publication changes (participant refs and move
 * destinations) must be distinct and unambiguous, as participant refs are
 * (see `refConflict`): nothing was published otherwise.
 */
function assertDistinctRefs(
  declared: readonly Declared[],
  stages: readonly (GitDbLifecycleStage | null)[],
): void {
  const refs = declared.map((entry) => ({ alias: entry.alias, ref: entry.identity.ref }))
  stages.forEach((stage, index) => {
    if (stage?.destination !== null && stage?.destination !== undefined) {
      refs.push({ alias: (declared[index] as Declared).alias, ref: stage.destination })
    }
  })
  for (let i = 0; i < refs.length; i += 1) {
    for (let j = i + 1; j < refs.length; j += 1) {
      const a = refs[i] as { alias: string; ref: string }
      const b = refs[j] as { alias: string; ref: string }
      const problem = refConflict(a.ref, b.ref)
      if (problem !== null) {
        throw refuse(
          problem,
          a.alias === b.alias ? [a.alias] : [a.alias, b.alias],
          `${a.ref} and ${b.ref} (a move destination of ${b.alias}) cannot be changed together in one transaction (the same ref, equal except for case, or nested)`,
        )
      }
    }
  }
}

function participantTransaction(
  entry: Declared,
  participant: GitDbEngineGroupClaim["participants"][number],
  request: (intent: LifecycleIntent) => void,
): GitDbParticipantTransaction {
  const transaction = participant.transaction
  const executor = {
    execute: async (sql: string) => await transaction.execute(sql),
    transaction: async <R>(inner: (tx: GitDbTransaction) => Promise<R>) => await inner(tx),
  }
  const lifecycle = (intent: LifecycleIntent, options: GitDbLifecycleOptions | undefined) => {
    const ref = entry.identity.ref
    if (participant.base === null || !participant.manifestPresent) {
      throw new GitDbDatabaseNotFoundError(
        participant.base === null
          ? `participant ${entry.alias}: database ${ref} does not exist (its handle serves the absent ref), so it cannot be ${intent.operation === "delete" ? "deleted" : "moved"}; nothing was published`
          : `participant ${entry.alias}: ${ref} holds no database at ${participant.base}, so it cannot be ${intent.operation === "delete" ? "deleted" : "moved"}; nothing was published`,
        ref,
        participant.base === null ? "absent" : "uninitialized",
      )
    }
    const expected = options?.expectedRevision
    if (expected !== undefined) {
      if (typeof expected !== "string" || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(expected)) {
        throw new ConfigError(
          `participant ${entry.alias}: expectedRevision must be a full lowercase hexadecimal revision, not ${JSON.stringify(expected)}`,
        )
      }
      if (expected !== participant.base) {
        throw new ConfigError(
          `participant ${entry.alias}: expectedRevision ${expected} is not the handle's installed revision ${participant.base}; refresh the handle and evaluate again; nothing was published`,
        )
      }
    }
    if (intent.operation === "move" && (typeof intent.to !== "string" || intent.to === "")) {
      throw new ConfigError(`participant ${entry.alias}: a move needs a destination ref`)
    }
    request(intent)
  }
  const tx: GitDbParticipantTransaction = {
    alias: entry.alias,
    base: participant.base,
    delete: (options) => lifecycle({ operation: "delete" }, options),
    execute: executor.execute,
    moveTo: (ref, options) => lifecycle({ operation: "move", to: ref }, options),
    query: async (sql) => (await transaction.execute(sql)).rows,
    ref: entry.identity.ref,
    table: (definition) => new GitDbTable(executor, definition),
  }
  return Object.freeze(tx)
}

/** The result of a standalone lifecycle operation (#39). */
export type GitDbLifecycleResult = {
  readonly transactionId: string
  /** The ref that was deleted, or the source of the move. */
  readonly ref: string
  /** The exact revision the source ref held (its lease). */
  readonly expectedRevision: string
  /** For a move: the destination ref and the revision it was created at (the source revision itself). */
  readonly destination: { readonly ref: string; readonly revision: string } | null
}

/**
 * Deletes `db`'s database ref (#39) in one leased push, only while the
 * remote ref is exactly `expectedRevision` (which must be the handle's
 * installed revision). It runs as a one-participant cross-database
 * transaction, so it reuses the certified atomic publication, typed
 * conflicts and durable recovery of `transactAcross`, and fails closed on
 * an uncertified transport (GitHub included) before anything happens. On
 * success the handle is retired. A stale expected revision is a
 * `GitDbMultiRefConflictError` with nothing changed.
 */
export async function deleteDatabase(
  db: GitDb,
  options: { readonly expectedRevision: string },
): Promise<GitDbLifecycleResult> {
  requireExpected(options)
  const result = await transactAcross({ database: db }, async (tx) => {
    tx.database.delete({ expectedRevision: options.expectedRevision })
  })
  const entry = result.participants[0] as GitDbParticipantOutcome
  return {
    destination: null,
    expectedRevision: entry.base as string,
    ref: entry.ref,
    transactionId: result.transactionId as string,
  }
}

/**
 * Moves `db`'s database to the ref `to` (#39), for example to archive it or
 * restore it, in ONE atomic push that deletes the source under its exact
 * lease `expectedRevision` and creates the absent destination at exactly that
 * revision (identical commit and history). A stale source or an existing
 * destination (even at the same revision) is a `GitDbMultiRefConflictError`
 * with neither ref changed. On success the handle is retired.
 */
export async function moveDatabase(
  db: GitDb,
  options: { readonly to: string; readonly expectedRevision: string },
): Promise<GitDbLifecycleResult> {
  requireExpected(options)
  const result = await transactAcross({ database: db }, async (tx) => {
    tx.database.moveTo(options.to, { expectedRevision: options.expectedRevision })
  })
  const entry = result.participants[0] as GitDbParticipantOutcome
  const moved = entry.lifecycle as Extract<GitDbParticipantLifecycle, { operation: "move" }>
  return {
    destination: { ref: moved.ref, revision: moved.revision },
    expectedRevision: entry.base as string,
    ref: entry.ref,
    transactionId: result.transactionId as string,
  }
}

function requireExpected(options: { readonly expectedRevision?: unknown } | undefined): void {
  if (typeof options?.expectedRevision !== "string") {
    throw new ConfigError(
      "a standalone lifecycle operation needs the exact expectedRevision of the database ref; nothing was published",
    )
  }
}
