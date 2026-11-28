# REST vs native Git live comparison (issue #7)

This compares the GitHub plaintext REST store (`GitHubPlaintextStore`) with the
native Git store (`NativeGitPlaintextStore`) on live GitHub. Both run the same
workloads, from the same starting commit, on the same private repository. It
reuses the #3 baseline profiles, fixtures, workloads, sample plan and remote
guards ([`docs/baseline/README.md`](../baseline/README.md)).

- Generated per-profile tables: [RESULTS.md](RESULTS.md)
- Raw evidence, with every sample, request and Git process:
  [`evidence/compare/`](../../evidence/compare/), one JSON file per profile
- Harness: [`scripts/compare/`](../../scripts/compare/). The shared parts live in
  [`scripts/baseline/`](../../scripts/baseline/).
- Focused tests: [`tests/compare-harness.test.ts`](../../tests/compare-harness.test.ts)

All numbers below come from live run `20261128T022454Z` on 2026-11-28 between
02:25 and 02:58 UTC. No local-transport native measurement is part of this
comparison (see Gaps).

## Revision and environment

| Field | Value |
| --- | --- |
| Production code | Integrated `55302734273d3dfdef12c89993adfcad139b36a2`. `src/`, `pnpm-lock.yaml` and `tsconfig.json` are unchanged, and each raw file records `productionCodeMatchesIntegrated: true`. |
| Harness commit measured | `c2dc801d54aa8902181257fe9228a04b171cbcce` (recorded as `environment.gitHead`) |
| Machine | Apple M1 Pro, 8 cores, 16 GiB, Darwin 27.2.0 arm64 |
| Runtime | Node v22.12.0, git 2.54.0 (Apple Git-157), `@octokit/rest` 22.0.1 |
| Network | One developer workstation, so one vantage point, connecting to `api.github.com` and `github.com` |
| Remote | Private `teabone113/gitdb_store`. Every profile uses two fresh refs, `gitdb-compare/20261128T022454Z/<profile>/{rest,native}`. |
| Credential | `gh auth token`, read in-process. REST passes it to Octokit. Native Git gets it through a credential helper (see below). The evidence guard rejects any output that contains the token or anything shaped like a token. |

## What makes the comparison equal

Each raw file records these conditions under `equality`, `remote` and `run`.

- **Starting fixture and history.** Both refs are created at the same commit:
  the #3 fixture commit for that profile (`--fixture-source baseline`). The
  harness first fetches it and checks four things: the commit count, the
  manifest sequence, the synthetic `gitdb-baseline` author, and the row count
  after opening the fixture tree with `LocalPlaintextStore`. Each ref is then
  created with the #3 guards. The repository must be `teabone113/gitdb_store`
  and private, the ref must be absent through both REST and `ls-remote`, and
  creation uses an empty `--force-with-lease`. Both views are read back
  afterwards. This is the same data the #3 REST baseline measured, so the
  historical baseline numbers apply to it directly.
- **Snapshot policy.** `{ mode: "everyMutation" }` on both, through
  `GitDb.open({ store, snapshotPolicy })`. Both use the default 4 MiB visible
  snapshot page.
- **Freshness.** Every open reads the current remote ref through a new store
  instance:
  - REST reads through the Contents API at the branch.
  - Native runs one `git fetch` of the ref into its persistent bare cache. The
    cache holds Git objects only, never decoded database state.
  - The "after ref advance" workload proves freshness. A writer publishes, and
    the reopened reader must return the new revision. Both stores passed 15/15
    times.
- **Writes.** Every paired write sample runs identical `UPDATE` statements with
  identical revisions on both refs.
- **Pairing.** Samples are interleaved one pair at a time, and the store that
  goes first alternates on each pair. Writes are paced at least 5 s apart for
  each store. Pacing waits are excluded from the timings.
- **Native transport.** HTTPS with `GIT_CONFIG_GLOBAL=/dev/null` and
  `GIT_CONFIG_NOSYSTEM=1`. Inherited credential helpers are cleared and one
  helper is scoped to `https://github.com`. It prints the token from the Git
  process environment, so no configuration value contains it. `gc.auto=0` and
  `maintenance.auto=false` stop an unrelated repack from landing inside a
  sample; at these object counts auto-gc would not trigger anyway. HTTPS was
  chosen because an SSH handshake from this workstation cost about 2.0–2.3 s
  (`ssh -T`, `git ls-remote` over SSH), against about 0.9 s for `git ls-remote`
  over HTTPS. That is a local measurement of this machine's SSH setup, not a
  property of either store.

## Workloads and sample plan

The workloads match #3. The two new ones are marked †.

| Workload | Definition | Samples per store |
| --- | --- | ---: |
| Cold open | New Node process per sample. Native also starts from an empty bare cache, so it clones the ref's full history. Timed from `GitDb.open` to the end of a `COUNT(*)` that must equal the profile's row count. | 7 (p4: 3) |
| Warm reopen | Same process, new store instance, ref unchanged. One unrecorded first open per store fills the native reader cache and warms the REST connection pool. | 10 (p4: 3) |
| Hot queries | Point lookup, indexed `team_id` filter and `GROUP BY` count on an open database, after 20 unrecorded warm-ups each. | 200 each |
| Replay open | `readVisibleSnapshot` is hidden, which forces journal replay of every manifest segment. Native runs it on the warm reader cache. | 3 (p3: 1) |
| Single / batched write | `db.execute` with 1 `UPDATE`, or `db.transaction` with 10 or 100. The writer uses its own native cache. | 7 / 5 / 3 |
| † Warm reopen after ref advance | The writer publishes 1 mutation. A new reader store then reopens on the warm reader cache (native) and must return the new revision. Both the advancing write and the reopen are recorded. | 5 |
| † Native transfer diagnostics | `transferDiagnostics: true`, not timed as performance. Three cases: cold cache, warm cache with the ref unchanged, and warm cache after one more 1-mutation advance. | 1 each |
| Post-write reopen | A fresh open verifies every written row's revision against the revisions from successful writes only. | 1 |
| Remote audit | After the profile, the harness fetches both refs and counts the commits each gained since the fixture. It compares that count with the instrumented confirmed publications and checks there are no merges, the fixture is an ancestor, and the REST ref view equals the fetched head. | — |

p4 (100,000 rows) is an open-only probe, the same as in #3.

### Instrumentation (benchmark process only)

- **REST.** The #3 `globalThis.fetch` recorder logs method, operation, status,
  duration, the store method that issued the request, and *decoded* request and
  response body bytes. Headers are never read.
- **Native.** `GitSpawnRecorder` (`scripts/compare/git-recorder.mjs`) swaps
  `child_process.spawn` and re-syncs the ESM binding with
  `syncBuiltinESMExports`. The store imports `spawn` through that binding, so
  every Git process it starts is timed and no production code changes. Each
  event records only the subcommand, exit code, duration, stdout byte count and
  current store method. Arguments, environment and URLs are never recorded.
  - Publication calls = `git push` processes.
  - Confirmed publications = pushes that exited 0. The store also requires an
    accepted porcelain status, or it throws.
- **Performance samples run with `transferDiagnostics` off.** The only Git
  traffic in them is the store's ordinary `fetch` and `push`. Pack bytes and
  object counts come only from the separate diagnostic samples.
- **Byte units differ.** REST bytes are decoded JSON bodies, which include
  base64 content. Native bytes are Git pack bytes as transferred, before
  thin-pack completion. Neither figure is compressed wire bytes, so do not
  compare them as if they were the same unit.

## Results (live GitHub)

The overview below gives median and p95 in ms. "Paired" is the median of the
per-pair ratios REST ÷ native, where a value above 1 means native was faster.
With fewer than 20 samples, p95 is the worst observed sample. Full tables are in
[RESULTS.md](RESULTS.md): min/max, network operations, local Git commands,
publications, snapshot writes, bytes, a time split into network / local Git /
store / engine, hot queries, diagnostics and audits.

| Profile | Workload | REST median / p95 | Native median / p95 | Paired REST ÷ native |
| --- | --- | --- | --- | ---: |
| p1-small (100 rows, 10 commits) | cold open | 2,093 / 2,489 | 1,268 / 1,531 | 1.62× |
| | warm reopen | 1,719 / 2,152 | 933 / 1,082 | 1.82× |
| | warm reopen after ref advance | 2,001 / 2,130 | 1,269 / 1,343 | 1.54× |
| | replay open | 3,188 / 3,289 | 1,025 / 1,105 | 3.11× |
| | write 1 / 10 / 100 | 6,194 / 6,243 / 6,516 | 3,948 / 3,956 / 4,178 | 1.54× / 1.58× / 1.56× |
| p2-rows (10,000 rows, 100 commits) | cold open | 3,315 / 4,313 | 2,614 / 2,684 | 1.27× |
| | warm reopen | 3,447 / 3,933 | 2,124 / 2,190 | 1.60× |
| | warm reopen after ref advance | 3,351 / 4,179 | 2,478 / 2,566 | 1.31× |
| | replay open | 30,343 / 30,679 | 3,028 / 3,064 | 9.99× |
| | write 1 / 10 / 100 | 15,631 / 16,940 / 17,587 | 12,049 / 13,220 / 13,539 | 1.30× / 1.26× / 1.30× |
| p3-history (100 rows, 1,000 commits) | cold open | 2,166 / 2,399 | 1,466 / 1,580 | 1.49× |
| | warm reopen | 1,946 / 2,276 | 972 / 1,388 | 1.93× |
| | warm reopen after ref advance | 1,937 / 2,165 | 1,291 / 1,439 | 1.50× |
| | replay open (n=1) | 303,593 | 15,885 | 19.1× |
| | write 1 / 10 / 100 | 6,364 / 6,634 / 6,472 | 3,975 / 4,009 / 4,141 | 1.61× / 1.57× / 1.64× |
| p4-large-probe (100,000 rows, 10 commits) | cold open | **fails** (`SyntaxError: Unexpected end of JSON input`, 1/1) | 13,151 / 13,413 (n=3) | **no claim** |
| | warm reopen | not run (cold open failed) | 13,241 / 13,291 (n=3) | **no claim** |

**p4 makes no relative-speed claim.** The REST store cannot open this profile
at all. As in #3, the 4 MB page comes back from the Contents API without inline
content. The native numbers only show that native can open 100,000 rows, taking
about 13 s, of which about 11.4–12.0 s is engine restore and index build. They
are not a speed-up over REST. p4 writes were not measured on either side.

**Hot queries.** No network on either side, so this is engine work in both.
REST medians were 0.002–0.41 ms and native 0.002–0.40 ms. The p1 and p3
differences of up to 1.7× come from sub-0.03 ms timings and run order (REST ran
first). They are not a store effect.

### Operations and publications per transaction (all profiles, every sample)

| | REST | Native |
| --- | --- | --- |
| Open / reopen | 6 sequential REST requests (manifest, snapshot, listing, schema, page index, page) | 1 `git fetch`. Then `rev-parse`, `ls-tree` and 5 `cat-file` locally (7 at p4). |
| Replay open | 1 + 1 per log segment (11 / 101 / 1,001 requests) | 1 `git fetch` + 1 `cat-file` per segment, all local (14 / 104 / 1,004 commands) |
| Write transaction (1, 10 or 100 mutations) | 11 requests. 6 publication calls (create tree, create commit, update ref, twice), 2 confirmed ref advances, 1 snapshot write. | 2 `git push` (both confirmed), 17 local plumbing commands, 1 snapshot write, 0 fetches |
| Confirmed publications per profile vs remote commits | 40 = 40 on p1, p2 and p3 (20 transactions) | 42 = 42 on p1, p2 and p3 (21 transactions, including the diagnostic advance) |
| Failed writes, snapshot errors, stale reads | 0, 0, 0 | 0, 0, 0 |
| Post-write committed state | 100 / 362 / 100 rows checked, 0 mismatches | 100 / 363 / 100 rows checked, 0 mismatches |

Both stores publish two commits per write transaction (data, then visible
snapshot), and the audit confirms it. Native does not reduce the number of
commits or remote ref updates. It reduces network round trips per transaction
from 11 to 2.

### Transfer evidence, separate from replay (native diagnostics)

| Profile | Cold cache: objects / pack | Warm, unchanged | Warm after 1-mutation advance | Cache after cold fetch |
| --- | --- | --- | --- | --- |
| p1 | 791 / 69.6 KiB | 0 / 0 | 16 objects / 1.4 KiB | 791 objects |
| p2 | 1,961 / 827.7 KiB | 0 / 0 | 16 / 1.5 KiB | 1,961 |
| p3 | 12,762 / 938.7 KiB | 0 / 0 | 16 / 1.4 KiB | 12,762 |

For comparison, REST downloads the same decoded snapshot on every open, warm
or not: 22 KiB at p1, 1.22 MiB at p2 and 60 KiB at p3. After a 1-mutation
advance, the native warm cache received 16 objects (about 1.4 KiB of pack), and
the reopen cost about 0.3 s more than with no change. The extra time is the
fetch negotiating and receiving a pack (fetch about 1.12–1.18 s against about
0.80–0.85 s). Replay work is reported separately: in replay opens, native spent
0.80–0.87 s in `fetch` and the rest in local `cat-file` processes (0.2 s, 1.4 s
and 13.9 s for 10, 100 and 1,000 segments).

## Main gains and regressions (from the measurements above)

1. **Opens and reopens are 1.3–1.9× faster with native.**
   - Native makes one network round trip (`fetch`, about 0.8 s when unchanged)
     where REST makes 6 sequential requests (about 1.7–2.3 s).
   - The engine restore is the same on both (about 1.17 s at 10,000 rows), so
     the ratio shrinks as rows grow.
   - Object reuse works: an unchanged warm reopen transfers no pack data at all.
2. **Replay improves by 3–19× and grows with history.** REST pays about 0.3 s
   per log segment over the network. Native reads segments from its local cache.
   Native replay is still O(segments), though. One `cat-file` process per
   segment cost about 14 ms each, or 13.9 s at 1,000 segments. A batched
   `cat-file --batch` would be the next lever. This matters whenever the visible
   snapshot is missing or stale.
3. **Writes are about 1.55–1.65× faster at 100 rows and 1.3× faster at 10,000
   rows.** Native spends about 3.6–3.8 s on its two pushes (about 1.8–2.1 s
   each over HTTPS), against about 6.2–6.5 s for REST's 11 requests. At 10,000
   rows both spend about 8.0 s of client CPU encoding the visible snapshot. That
   cost is identical because both use the shared encoder (#3 finding 2), and it
   now dominates the native write. Mutations per transaction barely matter on
   either side.
4. **Native removes the REST size ceiling.** REST cannot open p4, while native
   opens it in about 13 s. No speed comparison is possible (see above).
5. **Regressions and costs.**
   - A native cold open clones full history into the cache: 12,762 objects and
     939 KiB at p3, against about 60 KiB of decoded snapshot for REST. At these
     sizes it is still faster, but cache size grows with history while REST's
     open payload does not.
   - Native warm reopen after an advance is about 0.3 s slower than an
     unchanged warm reopen, which REST does not show.
   - Native write transactions run 19 Git processes, 17 of them local, totalling
     about 0.3 s.
   - Native still publishes 2 commits per transaction, the same as REST.
   - Because the transport is HTTPS, results depend on the credential helper
     setup. Over this workstation's SSH setup each network command would cost
     about 1.1–1.4 s more (see the transport note above). That was not measured
     as part of this comparison.

## Historical comparison with the #3 REST baseline (reused, not paired)

The same fixture commits were measured by #3 (`evidence/baseline/`, runs
`20261128T005848Z` and `20261128T011349Z`). Those runs used the same sample
plan from the same workstation about 1.5 h earlier, on a different ref per
profile, with production code at `d5f4ca2`. Today's fresh REST medians are close
to them:

| Profile | Workload | REST in #3 | REST in this run |
| --- | --- | ---: | ---: |
| p1 | warm reopen | 1,705 | 1,719 |
| p1 | single write | 5,700 | 6,194 |
| p2 | warm reopen | 3,204 | 3,447 |
| p2 | single write | 15,803 | 15,631 |
| p3 | replay open (n=1) | 300,463 | 303,593 |

The ratios in this document use only the paired fresh samples. The historical
runs are shown only as evidence that the REST measurement is stable.

## Reproducing

```bash
COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm install --frozen-lockfile
COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm check && COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm test && COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm build

# Live paired comparison. Needs an authorized `gh` (or GITDB_GITHUB_TOKEN). Creates
# fresh refs gitdb-compare/<runId>/<profile>/{rest,native}; refuses a non-private
# repository, an existing ref, or a push URL that names a different repository.
GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
  node scripts/compare/run-compare.mjs \
  --profiles p1-small,p2-rows,p3-history,p4-large-probe --run-id 20261128T022454Z
# (corepack pnpm benchmark:native-compare -- --profiles ... builds first.)

# Regenerate RESULTS.md from evidence/compare/*.json.
COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm benchmark:native-compare:summary
```

Options:

- `--fixture-source seed` seeds fresh fixtures, as #3 did, instead of reusing
  the #3 commits.
- `--out <dir>` changes the evidence directory.
- The sample plan uses the #3 variables: `GITDB_BASELINE_COLD`, `_WARM`, `_HOT`,
  `_HOT_WARMUP`, `_REPLAY`, `_REPLAY_LONG`, `_WRITES_{1,10,100}` and `_PACE_MS`.
- Added for this comparison: `GITDB_COMPARE_ADVANCE` (5), `GITDB_COMPARE_PROBE_COLD`
  (3) and `GITDB_COMPARE_PROBE_WARM` (3).

A rerun with the same run id fails by design, because the refs already exist.
The full run took about 33 minutes and used about 2,600 of the 5,000-per-hour
core REST quota, most of it on the p3 REST replay.

## Gaps and limitations

- **Sample sizes and coverage.**
  - One live run per profile and one vantage point, so there is no cross-day or
    cross-network variance.
  - p95 with 3–10 samples is the worst observed sample.
  - p3 replay and the post-write reopens have n=1.
  - The diagnostics have one sample per case.
- **Scaling grid.** The profiles follow #3's diagonal (rows, history and
  mutations per transaction each varied from p1), not the full 3 × 3 × 3 grid.
- **Transfer bytes.**
  - Native pack bytes exist only in diagnostic samples, which copy the pack.
    The timed samples carry no byte counts for native.
  - REST bytes are decoded bodies.
  - Neither store's compressed wire bytes, TLS overhead or push pack sizes were
    measured. Push uploads are not instrumented.
- **No local transport run.** The native store was not measured against a local
  bare remote in this pass. The #3 local reference (`LocalPlaintextStore`) is
  not a native measurement. Keep it apart from these numbers.
- **Native cache scope.** Cold-open native samples include a full-history
  clone. Warm samples reuse a per-profile cache that only this run wrote to.
  Long-lived caches with many packs were not tested.
- **REST race.** The REST 422 stale-ref race seen once in #3 did not occur in
  these 60 REST write transactions, so its rate is still unknown.
- **Interpreting the time split.** "Store other" in writes is mostly
  snapshot encoding. "Network" for native is whole-process time for `git
  fetch`/`git push`, which includes TLS setup, credential-helper start and local
  pack indexing.

## Live refs left for inspection

In `teabone113/gitdb_store`:

- `gitdb-compare/20261128T022454Z/{p1-small,p2-rows,p3-history,p4-large-probe}/{rest,native}`
  (8 refs, the measured run)
- `gitdb-compare/smoke1/p1-small/{rest,native}` (harness smoke run with a
  1-sample plan; its evidence was not committed)

Delete them with
`git push https://github.com/teabone113/gitdb_store.git :refs/heads/<ref>` once
they are no longer needed.
