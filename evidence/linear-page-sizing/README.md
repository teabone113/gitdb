# Linear visible-page sizing (#22): snapshot encoding CPU

Offline before/after timings for `githubVisibleSnapshotEntries` (the shared page,
index and checkpoint encoder used by the REST, native Git and local stores). These
runs make no network calls or live writes. The only code difference between the two
builds is `visibleTablePages` in `src/storage/visible-pages.ts`.

- **Before:** `d955a8fcabaf54d51585edbe32201a20bfda8146` (Phase 1 merge), the quadratic
  candidate-array copy that re-serializes the whole page.
- **After:** the #22 commit on `t3/linear-page-sizing`, with each row encoded once and
  page bytes kept as a running sum.
- **Environment:** Apple M1 Pro, macOS 27.2, Node v22.12.0. Both builds ran one at a
  time on an otherwise idle machine, with nothing else under test.
- **Harness:** the unmodified `scripts/baseline/snapshot-encode-cpu.mjs`, run from each
  build with its own `dist/`. `scripts/` is identical in both builds.
- **Settings:** `DEFAULT_VISIBLE_SNAPSHOT_PAGE_SIZE_BYTES` (4 MiB) and prefix `gitdb/v1`.

## Results (ms per full snapshot encode)

| Profile | Rows | Build | Samples | Median | p95 | Min | Max |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| p1-small | 100 | before | 20 | 1.03 | 3.52 | 0.88 | 7.21 |
| p1-small | 100 | after | 20 | 0.20 | 0.65 | 0.12 | 0.77 |
| p2-rows | 10,000 | before | 10 | 7,863.28 | 7,936.44 | 7,775.15 | 7,936.44 |
| p2-rows | 10,000 | after | 10 | 16.18 | 23.35 | 14.89 | 23.35 |
| p4-large-probe | 100,000 | before | 3 | 338,049.91 | 341,042.37 | 334,203.82 | 341,042.37 |
| p4-large-probe | 100,000 | after | 10 | 234.63 | 280.12 | 211.36 | 280.12 |

The raw per-sample timings (`timingsMs`), per-file byte sizes (`files`) and summary
`stats` are in `before-*.json` and `after-*.json`. The p95 uses the nearest-rank
percentile from `scripts/baseline/stats.mjs`, so with 10 or fewer samples it equals
the maximum.

- The 100,000-row "before" run has only **3 samples**, because each Phase 1 encode takes
  about 5.6 minutes. Every other profile and build uses the same sample count on both
  sides.
- The 10,000-row "before" median (7.86 s) matches the Phase 1 baseline in
  [`../baseline/snapshot-encode-cpu-p2-rows.json`](../baseline/snapshot-encode-cpu-p2-rows.json)
  (7.63 s).
- The timed region is `githubVisibleSnapshotEntries` alone. Reading the fixture happens
  before the timer starts, and only `visibleTablePages` changed between the builds, so
  the difference belongs to page sizing. Index-artifact building and final
  serialization run unchanged in both builds.

## Output parity

For each profile, both builds' `files` lists (path and UTF-8 byte length of every
entry) are identical. [`output-digests.jsonl`](output-digests.jsonl) holds a SHA-256
over every entry's path and content from both builds, at the 4 MiB default and a
64 KiB budget (148 files at 100,000 rows). All six before/after digest pairs match.

## Fixtures

The fixtures are seeded once with the unmodified `scripts/baseline/fixtures.mjs` and
`profiles.mjs` plans (p1-small, p2-rows, p4-large-probe). Both builds then read the
same frozen fixtures. Seeding alone writes no visible snapshot, so one write in the
style of the baseline workload is applied first: `UPDATE items SET revision = 1 WHERE
id = 'p0'` under `{ mode: "everyMutation" }`. The fixture trees hash as follows (sorted
`shasum -a 256` of `gitdb/**`, truncated): p1-small `18e84d54cb8804a4`, p2-rows
`2b4521a2432563f5`, p4-large-probe `69ba22b940163be9`.

## Commands

`$BEFORE` and `$AFTER` are build checkouts (`git archive <rev> | tar -x`, then
`tsc -p tsconfig.json`), and `$FX` is a scratch fixture directory.

```sh
node runner/seed.mjs "$AFTER" "$FX" p1-small p2-rows p4-large-probe
node runner/snapshot.mjs "$AFTER" "$FX/p1-small" "$FX/p2-rows" "$FX/p4-large-probe"
for build in "$BEFORE" "$AFTER"; do
  (cd "$build" &&
    node scripts/baseline/snapshot-encode-cpu.mjs "$FX/p1-small" 20 out-p1-small.json &&
    node scripts/baseline/snapshot-encode-cpu.mjs "$FX/p2-rows" 10 out-p2-rows.json)
done
(cd "$AFTER" && node scripts/baseline/snapshot-encode-cpu.mjs "$FX/p4-large-probe" 10 out-p4.json)
(cd "$BEFORE" && node scripts/baseline/snapshot-encode-cpu.mjs "$FX/p4-large-probe" 3 out-p4.json)
node runner/hash.mjs "$AFTER" "$FX"/p1-small "$FX"/p2-rows "$FX"/p4-large-probe
node runner/hash.mjs "$BEFORE" "$FX"/p1-small "$FX"/p2-rows "$FX"/p4-large-probe
```

## Transaction-level before/after (added in #20)

The encoder timings above isolate `githubVisibleSnapshotEntries`. To show the
same gain on a whole write transaction, `scripts/compare/run-snapshot-write-local.mjs`
runs one single-row `UPDATE` per sample through `GitDb` and the Phase 1
synchronous `NativeGitPlaintextStore` against a temporary bare remote over
`file://`, with `{ mode: "everyMutation" }` (so every write encodes and
publishes the visible snapshot) and the default 4 MiB page.

- **Before:** `d955a8fcabaf54d51585edbe32201a20bfda8146` (Phase 1 merge).
- **After:** `2358d82` (#22 alone, whose parent is `d955a8f`; the only source
  difference is `src/storage/visible-pages.ts`). This isolates #22 from #23 and
  from the Phase 2 local-first work.
- **Equal conditions:** the same freshly seeded #3 fixture commit on one bare
  remote, a separate branch and a separate primed writer cache per build, the
  same statements and revisions, one discarded warm-up per build, then samples
  in alternating order. Same machine and environment as above (Apple M1 Pro,
  macOS 27.2, Node v22.12.0, git 2.54.0), hermetic Git configuration.
- Raw samples: [`transaction-write-local.json`](transaction-write-local.json).

| Profile | Build | n | Write (median / p95 ms) | Snapshot write | of which encode | Snapshot Git commands | Pushes per write |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| p1-small (100 rows) | before | 15 | 405.0 / 434.4 | 193.4 / 209.4 | 12.9 / 14.9 | 180.8 / 196.0 | 2 |
| p1-small (100 rows) | after | 15 | 416.1 / 426.8 | 201.0 / 207.9 | 11.8 / 12.7 | 188.8 / 196.5 | 2 |
| p2-rows (10,000 rows) | before | 7 | 8,051.6 / 8,182.2 | 7,820.3 / 7,928.9 | 7,633.9 / 7,744.5 | 186.4 / 194.7 | 2 |
| p2-rows (10,000 rows) | after | 7 | 495.5 / 534.5 | 255.3 / 265.5 | 27.5 / 32.7 | 225.8 / 237.8 | 2 |

At 10,000 rows #22 cuts the whole write from 8.05 s to 0.50 s (16×), all of it
in snapshot encoding (7.63 s → 0.03 s). The Git work, the two pushes and the
19 Git processes per write are unchanged. At 100 rows the encoder was never the
bottleneck, and the two builds are within noise. This is a Phase 1 sync
measurement on purpose: it is the #22 gain alone, separate from the local-first
gains reported in [`docs/local-first/README.md`](../../docs/local-first/README.md).

```sh
# $BEFORE and $AFTER: `git archive <rev> | tar -x`, node_modules linked, `tsc -p tsconfig.json`
node scripts/compare/run-snapshot-write-local.mjs \
  --before "$BEFORE/dist" --before-rev d955a8fcabaf54d51585edbe32201a20bfda8146 \
  --after "$AFTER/dist" --after-rev 2358d82 \
  --profiles p1-small,p2-rows --samples 15,7 \
  --out evidence/linear-page-sizing/transaction-write-local.json
```
