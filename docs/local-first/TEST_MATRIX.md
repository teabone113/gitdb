# Phase 2 test matrix: backends, publication modes and release gates (#20)

This matrix lists, for every supported store and publication mode, which
functional scenarios run, in which suite, and why a combination does not apply.
Results are from the final tree run recorded at the end of this page.

## Supported stores and publication modes

| Id | Store | Entry point | Runtime | Publication | Encryption |
| --- | --- | --- | --- | --- | --- |
| LP | `LocalPlaintextStore` | `@teabone113/gitdb` | Node | local files (atomic writes, lock) | plaintext |
| LE | `LocalEncryptedStore` | `@teabone113/gitdb` | Node | local files | AES-GCM |
| RP | `GitHubPlaintextStore` (Octokit REST, legacy) | `@teabone113/gitdb` | Node | synchronous REST tree commits | plaintext |
| RE | `GitHubEncryptedStore` | `@teabone113/gitdb` | Node | synchronous REST tree commits | AES-GCM |
| BP | `GitHubFetchPlaintextStore` | `@teabone113/gitdb/browser` | browser API (`fetch`) | synchronous REST tree commits | plaintext |
| BE | `GitHubFetchEncryptedStore` | `@teabone113/gitdb/browser` | browser API (`fetch`, WebCrypto) | synchronous REST tree commits | AES-GCM |
| NS | `NativeGitPlaintextStore`, `publication: "sync"` (Phase 1) | `@teabone113/gitdb` | Node + `git` | push per commit | plaintext |
| NM | `NativeGitPlaintextStore`, `publication: "localFirst"`, manual | `@teabone113/gitdb` | Node + `git` | local commit; `flush()`/`sync()` | plaintext only |
| NA | `NativeGitPlaintextStore`, `publication: "localFirst"`, automatic | `@teabone113/gitdb` | Node + `git` | local commit; background push | plaintext only |

Native Git stores are Node-only and are never reachable from the browser entry
point. Local-first storage is plaintext by design (#14): there is no encrypted
native or local-first store, so encrypted × local-first cells are inapplicable.

## Application-level scenarios

`P` = passes in the named suite. `n/a` = not applicable, with the reason.
Suites: **MP** = `tests/publication-mode-parity.test.ts` and
`tests/publication-mode-parity-sql.test.ts` (one runner, every scenario under
RP, NS, NM and NA, and the published result read back through NS, RP and BP);
**CP** = `tests/sql-constraint-parity.test.ts`; **NW** =
`tests/native-git-write.test.ts`; **LF** = `tests/native-git-local-first.test.ts`;
**SY** = `tests/native-git-synchronization.test.ts`; **E2E** = `tests/e2e.test.ts`;
**SE** = `tests/sql-engine.test.ts`; **GT** = `tests/gitdb.test.ts`;
**IR** = `tests/index-runtime.test.ts`; **BR** = `tests/browser-github-store.test.ts`;
**EA** = `tests/encrypted-adapter-parity.test.ts` (RE and BE on real Git history,
against the plaintext REST reference).

| Scenario (shared fixtures and assertions) | LP | LE | RP | RE | BP | BE | NS | NM | NA |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Schema init on a nonempty ref, CRUD, reopen | P (GT, IR) | P (E2E, SE) | P (MP, NW) | P (EA) | P² (MP reader) | P (EA) | P (MP, NW) | P (MP) | P (MP) |
| Backend-switching round trip ×3 snapshot policies (insert/upsert/delete, filters, joins, transaction, rollback, reopen) | n/a³ | n/a³ | P (MP, NW) | P (EA, default policy) | P² (MP reader) | P (EA, default policy) | P (MP, NW, LF) | P (MP, LF, SY) | P (MP, SY) |
| Multi-statement transaction is one commit; failed transaction rolls back | P (SE) | P (SE) | P (MP, NW) | P¹ (EA, github-tree-store) | P² | P¹ (EA) | P (MP, NW) | P (MP, LF) | P (MP) |
| Visible snapshot cadence ×3 policies and paged layout | P (plaintext-store, page-snapshot) | n/a⁴ | P (MP, NW) | n/a⁴ | n/a⁴ (journal replay) | n/a⁴ | P (MP, NW) | P (MP, LF) | P (MP) |
| Primary/secondary index lookups, rebuild on reopen | P (IR) | n/a⁵ | P (MP) | n/a⁵ | P² | n/a⁵ | P (MP) | P (MP) | P (MP) |
| Bulk table API is atomic (empty, invalid, upsertMany) | P (GT) | P (E2E) | P (MP) | n/a⁵ | P² | n/a⁵ | P (MP) | P (MP) | P (MP) |
| Joins and aggregates, replay after reopen | P (SE) | P (SE) | P (MP) | P (EA: joins, GROUP BY) | P² | P (EA) | P (MP) | P (MP) | P (MP) |
| 13 SQL constraint/schema cases (PK, unique, CHECK, NOT NULL, FK, defaults, identity, drop/recreate), before and after reopen | P (CP) | n/a⁵ | P (MP) | n/a⁵ | P² | n/a⁵ | P (CP, MP) | P (CP, MP) | P (MP) |
| Published files byte-identical to REST (except manifest/journal timestamps); journal identical | — | — | reference | — | — | — | P (MP, NW) | P (MP) | P (MP) |
| Commit history equals REST; local-first = REST with each snapshot-only commit folded into its transaction | — | — | reference | — | — | — | P (MP, NW) | P⁶ (MP, LF) | P⁶ (MP) |
| Encrypted payloads stay opaque; Node and browser encrypted adapters read each other's data with the same key, reject a wrong key | n/a | P (local-encrypted-store, E2E) | n/a | P (EA, github-encrypted-store, github-tree-store) | n/a | P (EA, BR) | n/a | n/a | n/a |
| Compaction, writer locks, v1 migration, torn-write recovery | P (compaction, local-lock, migration, local-atomic-write) | P (local-atomic-write, store-contract) | n/a⁷ | n/a⁷ | n/a⁷ | n/a⁷ | n/a⁷ | n/a⁷ | n/a⁷ |

1. The encrypted REST and browser adapters run the backend-switching scenario in
   EA (results and reopened state must equal the plaintext REST reference) and
   their own store suites. They are not part of the plaintext-format parity
   runner: their tree is ciphertext, so byte-for-byte file and history parity
   with the plaintext stores does not apply, and they have no local-first mode.
2. BP reads the published state of every MP scenario in every mode, through a
   `fetch` bridge onto the same bare remote (`tests/support/bare-remote-fetch.ts`),
   and must return the writer's reopened state. It also writes in the
   interchange test (`tests/local-first-durability.test.ts`). BP never reads a
   visible snapshot (it has no `readVisibleSnapshot`), so it always replays the
   journal.
3. The backend-switching example targets one plaintext ref through REST and
   native Git; it does not use local files or encrypted stores.
4. Encrypted stores and the browser stores do not write visible snapshots.
5. Encrypted and local-file stores run the same engine; these scenarios are
   covered for them by the engine suites listed, not re-run per adapter.
6. **Known, accepted format difference.** Phase 1 sync (and REST) publish a due
   visible snapshot as a second commit; local-first commits it with the
   transaction. The files, journal and snapshot are identical; only the number
   of commits differs (one per transaction instead of two). Readers do not
   depend on it.
7. These are local-file mechanisms; Git-backed stores use ref leases and
   tree commits instead, covered in the native and REST suites.

## Durability and synchronization guarantees (independent of parity)

| Guarantee | NS | NM | NA | Suite |
| --- | --- | --- | --- | --- |
| One local commit per transaction (manifest, journal, due snapshot); failed/aborted keeps previous state | n/a | P | P | LF (`atomic local commits`, `failed local writes`), MP |
| Zero network on the open/query/commit path (instrumented git wrapper, remote disconnected) | n/a (pushes by design) | P | P | LF (`zero network`), `local-first-durability` (offline writes), `local-first-harness` (spawn-origin attribution) |
| Offline open, query, write and reopen after initial bootstrap | n/a (fetches on open) | P | P | LF, `local-first-durability`, benchmark offline phase |
| Acknowledged commit survives `SIGKILL` right after the ack; commit killed before the ref update is absent | n/a | P | P | LF (`local durability boundary`), `native-git-sync-state` |
| Offline writes → restart → interrupted publication (killed before the push / after the push landed) → restart → flush: nothing lost, nothing duplicated, remote history = local history | n/a | P | — | `local-first-durability` (2 cases) |
| Background publication resumes after reconnect without a new write; bounded backoff | n/a | — | P | `local-first-durability`, SY (`backs off transient failures`) |
| Batching: burst of local commits → one append-only push, every commit kept | n/a | P (SY) | P | `local-first-durability`, SY |
| `flush()` barrier and `sync()` adoption guarded against an intervening local commit | n/a | P | P | SY, `native-git-reconciliation` |
| Lost push acknowledgement reconciled by candidate identity; later work preserved | n/a | P | P | `native-git-reconciliation`, `local-first-durability` |
| Divergence detected (remote advanced/deleted/rewritten/created), no overwrite, conflict persists across restart | n/a | P | P | `native-git-reconciliation`, `local-first-durability` (REST writer) |
| Pending work and attempts survive gc/prune/repack/cleanup | n/a | P | P | `native-git-sync-state` |
| Mode boundary: sync refuses a cache with unpublished local-first work | P | P | P | LF, `native-git-sync-state` |
| Ownership handover: stop, flush, verify tip upstream, new owner from that revision | n/a | P | P | `native-git-reconciliation` (`ownership handover`), benchmark factory workload |
| Interchange: local-first ⇄ legacy REST ⇄ browser fetch on one ref | — | P | — | `local-first-durability` (interchange), NW/LF (REST ⇄ native) |

`—` = covered by the same mechanism in the other local-first policy (manual
and automatic share the publication cycle; they differ only in what starts it).

## Browser compatibility

- `tests/package-metadata.test.ts` walks the import graph of `src/browser.ts`
  and fails if any reachable module imports `node:` built-ins or `native-git`.
- `tests/browser-github-store.test.ts` exercises BP and BE with only `fetch`
  (and WebCrypto for BE) against an in-memory GitHub fake; the MP runner and
  the interchange test exercise BP against real Git history.
- Limit: these run in Node's `fetch`/WebCrypto, not in a browser engine. No
  browser runtime test runner exists in the repository, and none was added.

## Release gates

| Gate | Command | Result on the final tree |
| --- | --- | --- |
| Lint and type check | `COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm check` | pass |
| Build (Node and browser entry points) | `COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm build` | pass |
| Complete suite (original, Phase 1 and Phase 2 suites, assertions intact) | `COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm test` | 48 files, 447/447 passed |
| Functional equivalence across modes | `corepack pnpm exec vitest run tests/publication-mode-parity.test.ts tests/publication-mode-parity-sql.test.ts` | passed (part of the complete suite) |
| New persistence guarantees | `corepack pnpm exec vitest run tests/local-first-durability.test.ts tests/native-git-local-first.test.ts tests/native-git-sync-state.test.ts tests/native-git-synchronization.test.ts tests/native-git-reconciliation.test.ts` | passed (part of the complete suite) |
| Performance verification | [README.md](README.md) | zero network operations on the transaction path in both local-first modes; latency targets met with the direct Git binary and missed with the macOS PATH shim |

## Final run

Final tree: revision `7242acf729a9d15d706a107fe4c1b91417899d87` (tests and
harness), with docs and evidence committed after it. Apple M1 Pro, macOS
Darwin 27.2.0, Node v22.12.0, git 2.54.0. Production code (`src/`) is
unchanged from the reviewed head `63a161f`.

| Gate | Command | Result |
| --- | --- | --- |
| Lint and type check | `COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm check` | pass (biome, 163 files; `tsc --noEmit`) |
| Build | `COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm build` | pass |
| Complete suite | `COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm test` | **48 files, 447 tests, all passed** (the starting tree had 43 files / 407 tests; no existing assertion removed or weakened) |
| Same suite, recorded per test | `COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm exec vitest run --reporter=json` | 447/447 passed, [per-test evidence](../../evidence/local-first/tests/final.json) |
| Browser entry point graph in `dist/` | walk relative imports from `dist/src/browser.js` | 28 modules, external imports `zod` and `alasql` only, no `node:` and no `native-git` module |

New suites in this issue: `publication-mode-parity` (8 tests),
`publication-mode-parity-sql` (16), `local-first-durability` (6),
`encrypted-adapter-parity` (3) and `local-first-harness` (7). The SQL
constraint cases were moved unchanged into `tests/sql-constraint-cases.ts`, so
`sql-constraint-parity` and the mode-parity suite share them (42 tests, as
before).

During the final verification, two of the new tests failed once under
full-suite load, because they assumed timing. The burst test assumed eight
commits land within a 3 s publication delay. The instrumentation test
assumed no background push overlaps the commit window. They now check the
precondition explicitly (burst duration below a 10 s delay) and count only
store-path network processes. Two complete runs on the final revision then
passed.

Preexisting discrepancies found, not hidden:

- History shape: Phase 1 sync and REST publish a due snapshot as a separate
  commit, while local-first commits it with the transaction. Files, journal and
  snapshot are identical. This is asserted explicitly (`foldSnapshotCommits`).
- The browser plaintext adapter never reads visible snapshots: it always
  replays the journal. It returns the same state.
- The encrypted REST and browser adapters had only store-level suites, with no
  application-level scenario. This issue added `encrypted-adapter-parity`.
