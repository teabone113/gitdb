# Multi-ref conflicts and refresh primitives (#29)

Phase 4 (#25). This work adds the conflict and refresh primitives that a
multi-ref transaction will use after a refusal. They are built from the
Phase 3 single-ref model (`GitDbObservedRevision`, expected/observed per ref)
and the Phase 3 existing-handle refresh (`GitDb.refresh`). The API is in
[API.md](../API.md#multi-ref-conflicts-and-refresh-primitives-phase-4-29).

**This is not multi-ref transactions.** GitDB has no multi-ref staging
(#30), atomic publisher (#31) or group recovery (#32) yet. Every group push
here goes through a **test-only** transport: one `git push --atomic
--porcelain` with an explicit `--force-with-lease` per ref, sent from the
writer's private cache to a hermetic bare remote. It exists to produce real
group refusals and acceptances. It has no recovery record, no capability
probe, no participant validation and no local promotion. Its latency and
throughput are not transaction measurements, and nothing here claims
released multi-ref atomicity.

## Pieces

| Module | Runtime | Role |
| --- | --- | --- |
| `src/multi-ref/conflict.ts` | browser-safe | `GitDbMultiRefConflictError` and the `stale` / `notShownStale` / `unavailable` classification; `GitDbDatabaseIdentity` |
| `src/native-git/native-git-ref-observation.ts` | Node only, internal | `observeRefsAfterRejection` (exact-ref batched fetch into private pins, verified commits) and `observeMultiRefConflict` (observation plus typed conflict; this is the call #31 makes at its rejection site) |
| `src/multi-ref/refresh.ts` | browser-safe | `refreshConflictedHandles`: one handle-owned `refresh()` per participant and one result per participant |
| `src/native-git/native-git-remote-identity.ts` | Node only, internal | `resolveRemoteRepository`: the verified, credential-free key of the one repository a cache's Git fetches from and pushes to for a remote, resolved locally from its Git configuration |
| `GitDbStore.resolveDatabaseIdentity()`, `GitDb.resolveDatabaseIdentity()` | both | exact repository, ref and prefix ownership, resolved at each use. Optional; only the native Git store states it |

## Test matrix

[`tests/multi-ref-conflict-refresh.test.ts`](../../tests/multi-ref-conflict-refresh.test.ts)
runs real bare remotes and custom refs. Handles are opened through
`GitDb.open` (remote-authoritative), and candidates are staged through the
public `pinRevision().stage()` contract.

| Case | Verifies |
| --- | --- |
| Model classification | 7 expected/observed combinations, present or absent: verified stale, not shown stale, unavailable; frozen entries; identity lookup scoped to the repository |
| Ambiguous participant sets | empty set, duplicate identity, one ref with two leases or two observations, missing repository key: all rejected with `ConfigError`. Two prefixes on one ref share the lease and the observation |
| Losing claimant, overlapping claim | the winner's group is accepted. The loser's group is refused, and the remote refs are byte-for-byte unchanged by it. One batched observation fetch shows both refs stale at the winner's commits, and the expected values equal the handles' revisions. Both existing handles are refreshed in place (the same objects; Phase 3 materialization). The caller re-reads and re-evaluates (three evaluations in total; the claim is taken) and does not retry. A fresh public open shows only the winner's claim on both refs |
| Shared ref stale, explicit retry | only the shared index ref is stale; the other is `notShownStale` and skipped with no network operation. The caller re-evaluates and explicitly re-stages the whole transaction on the refreshed revisions. The retry is accepted under the new leases. A fresh open shows both claimants' rows exactly once |
| Newer and failed refresh | after the observation, one ref moves on through an ordinary single-ref write and the other is deleted. The results stay in conflict order: `installed` with `newerThanObserved` / `newerThanRequested`, and `failed` (`GitDbRevisionHistoryError`) with the revision and rows unchanged |
| Observation states | present (deduplicated, 1 fetch), absent, mixed (≤ 1 fetch per missing ref), and an expected-absent ref still absent (`notShownStale`). No pins are left in the cache. An offline remote leaves every ref `unavailable`; the target-less refresh fails and keeps state; a participant with no handle is `noHandle` |
| Ownership | a handle of another repository, two handles for one database, a legacy (identity-less) handle and a bad option are each refused before any refresh runs, with 0 network operations |
| Uncontended success | an accepted group runs exactly 1 network operation (the push), no observation and no identity resolution |
| Same alias, different repositories | two caches with `origin` → A and B, and two caches with one identical URL rewritten by per-cache `insteadOf` to A and B, report different identities; the conflict observed through A refuses B's handle alone and together with A's, with no network operation and no handle changed. A remote name, a rewritten URL and the explicit URL of A all report the explicit URL's identity and refresh normally |
| Ambiguous or changed repository | `pushurl` split, `pushInsteadOf` split on an explicit URL and two URLs on one remote name: `resolveDatabaseIdentity` rejects, `observeMultiRefConflict` rejects before any fetch, and `refreshConflictedHandles` refuses all handles with nothing refreshed. A publisher repository key that no longer matches is refused before any fetch. Re-pointing `origin` after the observation refuses the handle at refresh; restoring it accepts it |
| Resolution changes while observing | `origin` is re-pointed right after the observation fetch: every observation is `unknown`, never attributed to the conflict's repository |
| Handle behind the observation | `notShownStale` with `refresh`: a remote reverted to the handle's older base and a sibling built on that base both fail with `GitDbRevisionTargetError`, keeping revision and rows; the exact observed revision installs with `newerThanObserved: false`; a later revision containing it installs with `newerThanObserved: true`. Default `skip` is unchanged |

Full suite on 610be7d: `corepack pnpm check`, `test` (62 files, 860
tests) and `build` all pass.

## Benchmark

```sh
corepack pnpm build && node scripts/multi-ref/bench-conflict-refresh.mjs --rounds 8 --warmup 1 --writers 1,4,16
```

- Revision `610be7d`.
- Machine: Apple M1 Pro (8 cores), darwin 27.2.0, Node v22.12.0, git 2.54.0
  (Apple Git-157).
- Remote: hermetic `file://` bare remote.
- Evidence:
  [`evidence/multi-ref/20261129T054007Z-conflict-refresh-local.json`](../../evidence/multi-ref/20261129T054007Z-conflict-refresh-local.json).
- Setup: 2 participant refs per transaction. Each writer has a private
  cache and one handle per ref.
- Rounds: 8 measured rounds after 1 warm-up round. Seam and control
  alternate by round, with matched data and cache state.
- Phases:
  - `race`: N writers push concurrently from the same base. With N = 1 this
    is the uncontended success path.
  - `stale`: an external group lands first, then all N writers are refused.
    This gives N = 1 a conflict too.
- Conflict work:
  - seam: `observeMultiRefConflict`, one batched exact-ref fetch plus the
    typed error.
  - control: one Phase 3-style single-ref observation fetch per ref.
- Refresh work:
  - seam: `refreshConflictedHandles`.
  - control: each handle's own `refresh({ target })`.
- Network operations are counted per writer by a logging `gitBinary`.

Median / p95 ms per refused writer. Network operations per refused writer
are the same at every N:

| Work | Seam ops | Control ops |
| --- | --- | --- |
| Conflict detection | 1 | 2 |
| Refresh | 2 | 2 |

| N | Phase | Refused (seam + control) | Conflict seam | Conflict control | Refresh seam | Refresh control | Conflict rate | Winners / round | Transport confirmed/s | Indeterminate |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | race | 0 | — | — | — | — | 0% | 1 | 6.68 | 0 |
| 1 | stale | 4 + 4 | 152 / 159 | 280 / 349 | 974 / 993 | 964 / 995 | 100% | — | — | 0 |
| 4 | race | 12 + 12 | 378 / 446 | 777 / 870 | 2,337 / 2,629 | 2,508 / 2,603 | 75% | 1 | 0.29 | 0 |
| 4 | stale | 16 + 16 | 384 / 729 | 858 / 1,197 | 2,391 / 3,288 | 2,607 / 2,964 | 100% | — | — | 0 |
| 16 | race | 60 + 60 | 714 / 873 | 1,398 / 1,565 | 4,927 / 5,279 | 4,502 / 4,896 | 94% | 1 | 0.14 | 0 |
| 16 | stale | 64 + 64 | 691 / 781 | 1,301 / 1,530 | 4,493 / 5,191 | 4,381 / 5,704 | 100% | — | — | 0 |

Readings:

- Conflict detection: batched exact-ref observation runs 1 fetch instead of
  1 per ref. At every N it is about 2× faster than per-ref observation for
  2 refs.
- Refresh: the seam adds no network operation and no measurable latency
  over calling each handle's `refresh({ target })` directly. The two
  variants are within noise (±10%), and both replay incrementally for every
  handle after warm-up.
- Most of the absolute refresh time is the existing Phase 3 refresh on this
  machine, not the seam. In an isolated profile, one plain `refresh()` ran
  22 git processes and took about 1 s. That time grows with N because the
  N writers share 8 cores.
- Contention: overlapping races always produced exactly one transport
  winner per round, with no indeterminate outcomes. Conflict rate is
  (N − 1)/N in the race phase. The confirmed/s column is the test
  transport's settle rate: confirmed winners divided by the time until
  every loser had observed and refreshed. It is not GitDB transaction
  throughput.
- Uncontended success: the accepted group ran 1 network operation (the
  push), with no extra request for conflict reporting.

## Not finalized here (#30 / #31 / #32 / #33)

- **#31** owns the real call site and the true end-to-end measurements:
  - Wire `observeMultiRefConflict` at the definite-refusal branch of the
    real atomic publisher. An unknown outcome must stay with #32 and never
    become a conflict.
  - Confirm that the success path still runs zero observation requests.
  - Report publication latency, bytes, confirmed transaction throughput
    and the ≤ 2× single-ref target.
  - Settle GitHub's atomic custom-ref anomaly from #27 as a live gate there
    (not exercised here; no live writes).
- **#31** can optionally pass push-reported per-ref status (`stale info`
  versus `atomic push failed`) as extra evidence. The classification here
  deliberately depends only on post-refusal observation.
- **#30** owns staging that replaces this test transport's hand-built
  candidates, the participant-set validation (mixed repositories, duplicate
  identities, unresolved or local-first state), and read-dependency guards.
  Guarded read-only refs would appear in a conflict exactly like updated
  participants.
- **#32** owns group recovery of uncertain outcomes. Refresh of a handle
  whose authority has a pending attempt is refused by the existing Phase 3
  `GitDbPublicationPendingError` and is reported here as `failed`.
- **#28** owns shared caches and batched fetch. The observer writes only
  `refs/gitdb/observations/` pins, which are deleted afterwards, into
  whichever cache it is given.
- **#33** owns live GitHub conflict/refresh measurements and the
  matched-fixture regression and parity matrix. Only local hermetic runs
  exist so far.
