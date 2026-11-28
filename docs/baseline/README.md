# GitHub plaintext REST baseline (issue #3)

This is the measured baseline of the existing `GitHubPlaintextStore` (GitHub REST
Contents + Git Database APIs) before the native Git adapter work in Phase 1 (#1).
The native-store comparison in #7 reuses the same profiles, workloads, sample plan
and commands.

- Generated per-profile tables: [RESULTS.md](RESULTS.md)
- Raw evidence (one JSON per target × profile, every sample and every HTTP request):
  [`evidence/baseline/`](../../evidence/baseline/)
- Harness: [`scripts/baseline/`](../../scripts/baseline/)

## Baseline revision

| Field | Value |
| --- | --- |
| Runtime baseline | `d5f4ca27702904539a7c1f1a3b70d2fac5cf5063` (`feat: add GitDB website benchmarks (#4)`, = `origin/main` at measurement time) |
| SHA in the issue | `d5f4ca27702904539a7c1f1a3b70ad86c77d8e02` does **not** resolve (GitHub returns 422 "No commit found"). It shares the first 28 hex digits with the real commit; the real SHA above was used. |
| Measured checkout | branch `t3/measure-backend-baseline`, based on `4a6effd` (docs-only on top of the baseline) |
| Production code | `src/`, `pnpm-lock.yaml` and `tsconfig.json` are byte-identical to the baseline (`git diff --quiet d5f4ca2 -- src pnpm-lock.yaml tsconfig.json`); every raw file records `productionCodeMatchesBaseline: true` |

The harness changes only `scripts/baseline/`, `tests/baseline-harness.test.ts`,
`package.json` scripts, `biome.json` (ignore the gitignored `.gitdb` scratch
directory) and these docs/evidence.

## Environment

| Field | Value |
| --- | --- |
| Machine | Apple M1 Pro, 8 cores, 16 GiB, macOS (Darwin 27.2.0, arm64) |
| Runtime | Node v22.12.0, `@octokit/rest` 22.0.1, git 2.54.0 |
| Network | Developer workstation to `api.github.com` (single vantage point); ~0.25–0.45 s per REST request observed |
| Remote | private `teabone113/gitdb_store`, dedicated refs under `refs/heads/gitdb-baseline/` |
| Live runs | `20261128T005848Z` (p1, p2), `20261128T011349Z` (p3), `20261128T012313Z` (p4 probe), 2026-11-28 UTC |

### Check, test and build

Run on the measured checkout (baseline production code plus this harness):

| Command | Result |
| --- | --- |
| `corepack pnpm check` | pass — biome checked 111 files, `tsc --noEmit` clean |
| `corepack pnpm test` | pass — 31 files, 121 tests (includes the 10 new `tests/baseline-harness.test.ts` tests) |
| `corepack pnpm build` | pass — `rm -rf dist && tsc -p tsconfig.json` |

## Engine-to-store operations

Traced from `src/sql/engine.ts` and `src/github/*` at the baseline, and confirmed
by the store-method and HTTP traces in every raw sample (`storeCalls`, `requests`).
All requests are sequential; nothing is cached between store instances.

| Phase | Store methods (`GitDbStore`) | REST requests issued by `GitHubPlaintextStore` |
| --- | --- | --- |
| `GitDb.open` | `readManifest` → `readVisibleSnapshot`; if the snapshot is missing or its sequence ≠ manifest sequence, `readMutations(all logSegments)`; `writeManifest` only for a new database (sequence 0) | `GET contents/manifest.json`; `GET contents/snapshot.json`; `GET contents/<prefix>` (directory listing); per table `GET schema.json`, `GET pages.json`, `GET pages/<page>` × pages. Replay path: `GET contents/log/<segment>.json` × every segment in the manifest |
| Query (`db.query` / `execute` SELECT) | none | none — served from the in-memory AlaSQL database and equality index |
| Write (`db.execute` mutation or `db.transaction`) | `commitBatch` (all mutations + manifest, compare-and-swap on sequence), then `writeVisibleSnapshot` (policy `everyMutation`, best-effort) | `commitBatch`: `GET contents/manifest.json` (CAS), `GET git/ref`, `GET git/commits/<sha>`, `POST git/trees` (all segments + manifest inline), `POST git/commits`, `PATCH git/refs`. `writeVisibleSnapshot`: `GET git/ref`, `GET git/commits/<sha>`, `POST git/trees` (**every** table page, schema, page index, `indexes.json`, `snapshot.json` inline), `POST git/commits`, `PATCH git/refs` |
| Reopen | identical to open: a fresh store re-downloads the manifest and the whole visible snapshot | identical to open |

So one logical write is **11 requests, 6 publication calls (3 × create tree/commit/update ref per
Git commit) and 2 ref advances**, independent of mutations per transaction, and the
snapshot commit re-uploads the full table contents every time.
`GitHubTreeCommitWriter` retries only 409 conflicts, 429/5xx and a first-write 404
(bootstrap). A 422 "Update is not a fast forward" on `PATCH git/refs`, which GitHub
returns when the preceding `GET git/ref` served a stale SHA, is **not** retried
(see findings).

## Method

### Fixtures

- Synthetic table `items (id STRING, name STRING, team_id STRING, revision INT)`;
  row `i` is `('p<i>', 'Item <i>', 't<i mod 10>', 0)`. No real data.
- `commitPlan` (`scripts/baseline/profiles.mjs`) emits exactly one GitDB mutation per
  Git commit: commit 1 is `CREATE TABLE`, rows are spread over the following
  commits as multi-row `INSERT`s, and any remaining commits are single-row
  `UPDATE`s. History length is therefore independent of row count, and the
  manifest lists one log segment per commit.
- The fixture is built with the **unmodified** `LocalPlaintextStore` through
  `GitDb.open`, committing the work tree after every mutation (synthetic
  `gitdb-baseline <gitdb-baseline@example.invalid>` identity). That store writes
  the same `gitdb/v1/...` manifest, log and visible-snapshot layout that the REST
  store reads, so the REST store opens it on the fast snapshot path.
- Seeding through Git instead of REST is deliberate: one REST write costs 6
  content-creating requests, so seeding 1,000 commits through the API would exceed
  GitHub's secondary content-creation limits (≈80/min, ≈500/h) before measuring
  anything. Note that a REST write creates **two** Git commits (data + snapshot),
  while each seeded commit holds both.
- The fixture is pushed over SSH (existing authorized `gh`/SSH setup) to a **new**
  ref `refs/heads/gitdb-baseline/<runId>/<profile>` in the private
  `teabone113/gitdb_store` (never `--force`). The run id must be a single safe
  path/ref component (`[A-Za-z0-9_-]`, 1-64 characters, starting alphanumeric) and
  is checked before any fixture setup. The Git push URL is derived from
  `GITDB_BASELINE_OWNER`/`GITDB_BASELINE_REPO`; an override must name the same
  github.com repository. Before any remote mutation the harness checks via REST that
  the repository's canonical `full_name` is the configured `owner/repo` and that it
  is `private: true`, and that the dedicated ref is absent through both REST and
  `git ls-remote`. The push creates the ref with an empty
  `--force-with-lease=<ref>:` so a competing ref created meanwhile rejects it, even
  one the candidate would fast-forward. After the push both `ls-remote` and the REST
  ref must equal the local fixture commit. Owner, repo, ref and SHAs are stored in
  each raw file under `remote`.

### Workloads and sample plan

All workloads use the public `GitDb.open({ store, snapshotPolicy })` entry point and
a fresh `GitHubPlaintextStore` instance per open.

| Workload | Definition | Samples |
| --- | --- | ---: |
| Cold open | New Node process per sample (no module cache, no TLS pool, new store); timed from `GitDb.open` to the end of a `COUNT(*)` that must return the profile's row count. `processMs` (spawn to exit) is also recorded. | 7 |
| Warm reopen | Same process after one unrecorded priming open (warm TLS pool and JIT); new store instance each sample, same timing boundary. The REST store has no persistent object cache, so this re-downloads everything. | 10 |
| Hot queries | On an open database: point lookup by `id`, equality filter on `team_id` (both served by the equality index), and `GROUP BY team_id` count (AlaSQL scan). 20 unrecorded warm-ups each. | 200 each |
| Replay open | Open with the store's `readVisibleSnapshot` hidden by the tracing proxy, forcing the engine's replay of every manifest log segment, which is what the engine does whenever the snapshot is missing or stale. | 3 (1 for 1,000 commits) |
| Single write | `db.execute(UPDATE … WHERE id = …)`: 1 mutation per transaction. | 7 |
| Batched write | `db.transaction` with 10 or 100 `UPDATE` statements. | 5 (10/txn), 3 (100/txn) |
| Post-write reopen | Fresh open after all writes, verifying every updated row's `revision` against the expected value (committed-state check). | 1 |

Writes are paced to start ≥ 5 s apart (`GITDB_BASELINE_PACE_MS`) to stay under the
secondary content-creation limit; the measured time excludes the pacing wait.

**Snapshot policy:** `{ mode: "everyMutation" }`, the engine default, passed
explicitly. Every write therefore also republishes the full visible snapshot. The
stale-snapshot replay cost is measured separately by the replay-open workload.

### Measurements

- Wall clock via `performance.now()`. Median, and p95 by nearest rank (with fewer
  than 20 samples p95 equals the maximum, so read it as "worst observed").
- **Network operations**: every request goes through `globalThis.fetch`, which
  `@octokit/request` resolves per call, so the harness wraps it (benchmark process
  only) and records method, classified operation, status, duration, decoded
  request/response body bytes and the store method that issued it. Headers are not
  read, so the Authorization header never reaches the evidence.
- **Publication calls** = `POST git/trees` + `POST git/commits` + `PATCH git/refs`
  (including failed ones); **ref advances** = successful `PATCH git/refs`.
- **Store calls**: a `Proxy` around the store records each `GitDbStore` method,
  its duration and summary arguments (mutation count, snapshot rows).
- **Not measurable / not measured**: wire bytes after gzip and TLS/header
  overhead (fetch exposes decoded bodies; `content-length` is recorded when
  GitHub sends it, usually not); GitHub server-side time vs. network RTT split;
  object reuse or incremental transfer (the REST store has neither, which is the
  point of comparison for #1); the 100,000-row profile beyond the probe below.

### Credentials

Live runs take `GITDB_GITHUB_TOKEN` if set, otherwise run `gh auth token`
in-process (stdout captured, never printed) and hand the value to the store and,
via the child environment only, to cold-open processes. Before any raw file is
written, `assertNoSecrets` rejects the output if it contains that value or any
token-shaped string. Fixture pushes use the existing SSH remote setup.

### Scaling profiles for #7

| Profile | Rows | Commits | Mutations/txn measured | Why |
| --- | ---: | ---: | --- | --- |
| `p1-small` | 100 | 10 | 1, 10, 100 | Fixed per-request and per-commit cost with negligible payload. |
| `p2-rows` | 10,000 | 100 | 1, 10, 100 | Row-count scaling: the single snapshot page is 918 KB (plus a 1.2 MB `indexes.json`), just below the 1 MB inline limit of the Contents API, so the REST store can still open it. |
| `p3-history` | 100 | 1,000 | 1, 10, 100 | History scaling at constant rows: 1,000-segment manifest and replay log. |
| `p4-large-probe` | 100,000 | 10 | — (open only) | Probes the large end; see results. |

This is a diagonal subset of the suggested 3 × 3 × 3 grid: each profile changes one
dimension from `p1-small`, and all three mutation sizes are run on every
measurable profile. The full grid would need 27 fixtures and ~400 more REST
writes, which the content-creation limits make slow without adding much: the trace
above shows write cost depends on snapshot size (rows) and manifest size
(history), not on mutations per transaction beyond payload bytes.

## Live GitHub results (REST baseline)

All numbers are live `api.github.com` runs against the private store. Per-workload
tables with min/max and bytes are in [RESULTS.md](RESULTS.md); every sample and
every request is in the raw JSON.

| Profile | Workload | n | Median ms | p95 ms | Requests | Publication calls | Ref advances | Upload / download per sample |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| p1-small (100 rows, 10 commits) | cold open | 7 | 1,902 | 2,186 | 6 | 0 | 0 | 0 / 21.9 KiB |
| | warm reopen | 10 | 1,705 | 1,957 | 6 | 0 | 0 | 0 / 21.9 KiB |
| | replay open | 3 | 3,012 | 3,113 | 11 | 0 | 0 | 0 / 18.7 KiB |
| | single write (1 mutation) | 7 | 5,700 | 6,814 | 11 | 6 | 2 | 25.4 KiB / 8.9 KiB |
| | batched write (10) | 5 | 6,115 | 6,338 | 11 | 6 | 2 | 29.8 KiB / 9.8 KiB |
| | batched write (100) | 3 | 6,443 | 6,625 | 11 | 6 | 2 | 59.3 KiB / 14.7 KiB |
| p2-rows (10,000 rows, 100 commits) | cold open | 7 | 3,453 | 3,856 | 6 | 0 | 0 | 0 / 1.22 MiB |
| | warm reopen | 10 | 3,204 | 4,330 | 6 | 0 | 0 | 0 / 1.22 MiB |
| | replay open | 3 | 29,668 | 29,851 | 101 | 0 | 0 | 0 / 576 KiB |
| | single write (1) | 7 | 15,803 | 16,245 | 11 | 6 | 2 | 2.36 MiB / 12.3 KiB |
| | batched write (10) | 5 | 16,873 | 17,777 | 11 | 6 | 2 | 2.37 MiB / 13.2 KiB |
| | batched write (100) | 3 | 17,363 | 17,631 | 11 | 6 | 2 | 2.40 MiB / 18.1 KiB |
| p3-history (100 rows, 1,000 commits) | cold open | 7 | 2,055 | 2,669 | 6 | 0 | 0 | 0 / 59.6 KiB |
| | warm reopen | 10 | 1,749 | 2,085 | 6 | 0 | 0 | 0 / 59.6 KiB |
| | replay open | 1 | 300,463 | 300,463 | 1,001 | 0 | 0 | 0 / 1.35 MiB |
| | single write (1) | 7 | 6,450 | 6,771 | 11 | 6 | 2 | 58.7 KiB / 46.3 KiB |
| | batched write (10) | 5 | 6,310 | 6,832 | 11 | 6 | 2 | 62.0 KiB / 47.2 KiB |
| | batched write (100) | 3 | 6,359 | 6,366 | 11 | 6 | 2 | 89.4 KiB / 52.1 KiB |
| p4-large-probe (100,000 rows, 10 commits) | cold open | 1 | **fails** after 2,354 ms | — | 6 | 0 | 0 | 0 / 10.4 KiB |

Hot queries (live-opened database, 200 samples each) make **zero** requests. Median
/ p95 in ms: point lookup 0.0034 / 0.0066 (p1), 0.0024 / 0.0026 (p2), 0.0023 / 0.0040
(p3); `team_id` filter 0.0043 / 0.0045, 0.0335 / 0.0384, 0.0030 / 0.0033;
`GROUP BY` count 0.0300 / 0.0501, 0.3183 / 0.4315, 0.0200 / 0.0366.

Every post-write reopen verified all updated rows (100, 357 and 100 rows) with 0
mismatches. No recorded write sample failed, so these counts are unaffected by the
later fix that records a sample's expected revisions only after its write succeeds
(a failed write no longer drops an earlier successful revision from the check). Cold-open child processes took a further ~50 ms for Node startup and
module loading (`processMs` vs `ms` in the raw data).

### Findings

1. **Fixed write cost.** Every write transaction is 11 sequential requests, 6
   publication calls and 2 ref advances (data commit, then snapshot commit),
   whatever the mutation count. Mutations per transaction barely matter
   (5.7 → 6.4 s at 100 rows), so batching is the only lever today.
2. **Snapshot republish dominates at scale.** With `everyMutation`, the snapshot
   commit re-uploads every page plus `indexes.json`: 2.36 MiB per write at 10,000
   rows to change one row. `commitBatch` stays ~3.0–3.5 s at every profile;
   `writeVisibleSnapshot` grows from ~2.8 s (100 rows) to ~12.6 s (10,000 rows).
   Most of that growth is **client CPU, not GitHub**: encoding the snapshot
   (`githubVisibleSnapshotEntries`, shared page/index code) alone takes a median
   7.6 s at 10,000 rows versus 1 ms at 100 rows, which is superlinear
   ([`snapshot-encode-cpu-p2-rows.json`](../../evidence/baseline/snapshot-encode-cpu-p2-rows.json),
   5 samples, offline). Any store that reuses this encoder inherits that cost, so
   #7 should report it separately from transport time.
3. **No reuse on reopen.** Opening is 6 sequential Contents API GETs. A warm
   reopen in the same process is only ~0.2–0.3 s faster than a cold process
   (TLS/connection reuse) and re-downloads the same bytes, 1.22 MiB at 10,000
   rows (base64 plus JSON overhead on a 918 KB page). This is the reference for
   #1's warm-reopen object reuse criterion.
4. **Replay is one request per log segment.** About 0.3 s per segment: 3.0 s (10),
   29.7 s (100), 300 s (1,000 commits). The engine takes this path whenever the
   visible snapshot is missing or its sequence does not match the manifest.
5. **Stale-ref 422 is not retried.** In 1 of 45 live writes (p1, single write #3),
   `GET git/ref` right after the data commit returned the previous SHA and the
   snapshot `PATCH git/refs` failed with 422 "Update is not a fast forward". The
   writer retries only 409, so the best-effort snapshot was skipped. The data
   commit was durable and the next write republished the snapshot. Had it been the
   last write, the next open would have fallen back to replay (finding 4).
6. **About 1 MB is the practical size ceiling.** The Contents API returns no inline
   content for files over 1 MB. At 100,000 rows the 4.0 MB page arrives empty and
   `GitDb.open` fails with `SyntaxError: Unexpected end of JSON input`. With this
   row shape the ceiling is roughly 11,000 rows (918 KB at 10,000). The default
   4 MiB page size cannot be read back by the REST store.
7. **History has a small effect on the fast path.** At 1,000 commits the manifest
   is 40 KB, read on every open and CAS check and rewritten on every write. Compared
   with p1, opens are +0.04–0.15 s and writes −0.1 to +0.75 s, mostly within noise.
   History length mainly hurts the replay path (finding 4).
8. **Rate limits shape any run.** Each write uses 6 content-creating requests, so
   GitHub's secondary limit (~80/min, ~500/h) caps sustained REST writes at about
   13/min. The core-limit counter read 1,288 of 5,000 used at the end of the p3 run
   (cumulative for the hour); most of that was replay reads.

## Local reference run (not the REST baseline)

`--target local` runs the same fixtures and workloads through the unmodified
`LocalPlaintextStore` on the local filesystem, with no network, no publication
calls and no Git. It shows how much of the cost is the engine rather than GitHub.
It is **not** a native-Git measurement and must not be compared with #7 as one.

| Profile | Cold open | Warm reopen | Replay open | Write 1 | Write 10 | Write 100 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| p1-small | 32 / 33 | 13 / 15 | 9 / 11 | 56 / 72 | 106 / 119 | 473 / 501 |
| p2-rows | 1,194 / 1,248 | 1,160 / 1,198 | 639 / 699 | 7,907 / 7,965 | 9,176 / 9,336 | 9,597 / 9,707 |
| p3-history | 32 / 33 | 13 / 15 | 256 (n=1) | 56 / 86 | 108 / 116 | 514 / 520 |

Median / p95 in ms, run `20261128T015424Z`, same sample plan. Local writes fsync
each file. At 10,000 rows, ~1.1 s of every open is engine restore and index
rebuild (the store calls take ~14 ms locally), and ~7.8 s of every write is
`writeVisibleSnapshot`, mostly snapshot encoding. The same client-side cost sits
inside the live numbers above: of the 3.2 s median live warm reopen at p2, a
median 1.9 s is in store calls (network plus JSON parsing) and 1.3 s is engine work.

## Reproducing (and reusing for #7)

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm check && corepack pnpm test && corepack pnpm build

# Live REST baseline: fresh refs gitdb-baseline/<runId>/<profile>; refuses non-private repos,
# an existing ref, or a push URL for a different repository.
# Credentials: GITDB_GITHUB_TOKEN, or an authorized `gh` (read in-process). Pushes use SSH.
GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
  node scripts/baseline/run-baseline.mjs --target github --profiles p1-small,p2-rows,p3-history

# Large-profile probe (open only).
GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store GITDB_BASELINE_COLD=1 \
  node scripts/baseline/run-baseline.mjs --target github --profiles p4-large-probe

# Local reference.
node scripts/baseline/run-baseline.mjs --target local --profiles p1-small,p2-rows,p3-history

# Offline snapshot-encoding CPU on a seeded fixture (path printed by the runner's seed step).
node scripts/baseline/snapshot-encode-cpu.mjs .gitdb/baseline-fixtures/<runId>/p2-rows 5 \
  evidence/baseline/snapshot-encode-cpu-p2-rows.json

# Regenerate RESULTS.md from evidence/baseline/*.json.
corepack pnpm benchmark:baseline:summary
```

`corepack pnpm benchmark:baseline:github` and `benchmark:baseline:local` wrap the
runner with a build first; pass `--profiles …` after them.

Sample-plan overrides, all optional: `GITDB_BASELINE_COLD` (7), `_WARM` (10), `_HOT`
(200), `_HOT_WARMUP` (20), `_REPLAY` (3), `_REPLAY_LONG` (1, profiles ≥ 1,000
commits), `_WRITES_1` (7), `_WRITES_10` (5), `_WRITES_100` (3), `_PACE_MS` (5000 live),
`GITDB_BASELINE_PREFIX` (`gitdb/v1`), `GITDB_BASELINE_PUSH_URL` (defaults to the SSH URL of OWNER/REPO; must name the same repo),
`--run-id` (defaults to a UTC timestamp).

For #7, keep the profile ids, `commitPlan`, workloads, snapshot policy and sample
plan unchanged, and add a target in `scripts/baseline/targets.mjs` that builds the
native store against the same pushed ref (or a fresh one seeded the same way).
`measureOpen`, `measureWrites` and the store-call tracer are store-agnostic. The
fetch recorder only sees REST traffic, so native Git transfer needs its own
counter (for example `GIT_TRACE_PACKET` / pack byte counts).

## Remaining gaps

- p95 with 3–10 samples is the worst observed value; the 100-mutation write and
  replay workloads are deliberately small because of rate limits and duration.
- Single network vantage point and a single run per profile; no cross-day variance.
- Wire-level (compressed) bytes are not measured (see Measurements).
- The live write timing does not separate snapshot-encoding CPU from network inside
  `writeVisibleSnapshot`; the offline encoder measurement covers that split.
- Fixture seeding hit a local Git object error once (p3, commit 185, a race with
  background auto-gc). Seeding now runs with `gc.auto=0` and
  `maintenance.auto=false`, and p3 was rerun cleanly as run `20261128T011349Z`.
- The 422 stale-ref race appeared once; its frequency is not characterised.
- Refs left in `teabone113/gitdb_store` for inspection:
  `gitdb-baseline/20261128T005848Z/{p1-small,p2-rows}`,
  `gitdb-baseline/20261128T011349Z/p3-history`,
  `gitdb-baseline/20261128T012313Z/p4-large-probe`. Delete them with
  `git push git@github.com:teabone113/gitdb_store.git :refs/heads/<ref>` once no
  longer needed.
