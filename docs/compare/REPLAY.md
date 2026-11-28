# Batched native journal replay (#23), local before/after

Phase 1 read each journal segment with its own `git cat-file blob` process
(about 14 ms per segment, 13.9 s at 1,000 segments in the live comparison).
Issue #23 replaces this with one `git cat-file --batch` process per
`readMutations` call. The process reads the blob IDs that the pinned tree
lists and frames each response by its declared size.

## Setup

- **Before:** `d955a8fcabaf54d51585edbe32201a20bfda8146` (Phase 1 merge), built from a clean export.
- **After:** `754491c` in the recorded evidence. The integrated `5197248` has the same Git tree. A follow-up smoke run at 10 and 100 segments confirmed the same process counts after the error-handling fixes.
- **Environment:** Apple M1 Pro (8 cores), 16 GiB, macOS (Darwin 27.2.0), Node v22.12.0, git 2.54.0 (Apple Git-157).
- **Fixtures:** 100 rows written as 10, 100 and 1,000 journal segments using the #3 commit plan (`commitPlan({ rows: 100, commits: N })`). There is no visible snapshot, so every open replays the whole journal. Each fixture is one commit in a temporary bare remote reached over `file://`. No network remote, credentials or user Git configuration were used.
- **Cache and policy:** both implementations open the same remote through the same bare cache. One fetch primed the cache before any sample, so every sample fetch is a no-op against an unchanged ref. The snapshot policy (`interval`, 10⁹ mutations) was the same for both.
- **Samples:** one discarded warm-up per implementation, then 15, 11 and 7 paired samples for 10, 100 and 1,000 segments. Each sample uses a fresh store instance, and the implementation that goes first alternates between samples.
- **Attribution:** every Git process is recorded with the store method in progress.
  - *Fetch* is the `git fetch` process time. It is the only transport and pack step.
  - *Object read* is the wall time of `readMutations`, the local retrieval of journal objects.
  - *Engine* is open time outside the store, mainly applying the replayed SQL.

```bash
COREPACK_ENABLE_AUTO_PIN=0 corepack pnpm build
node scripts/compare/run-replay-local.mjs \
  --before <base-checkout>/dist --before-rev d955a8fcabaf54d51585edbe32201a20bfda8146 \
  --after dist --after-rev 5197248 \
  --sizes 10,100,1000 --samples 15,11,7 --out evidence/replay/20261128-local.json
```

Raw per-sample results are in [`evidence/replay/20261128-local.json`](../../evidence/replay/20261128-local.json).

## Results (ms, median / p95)

| Segments | n | Open before | Open after | Object read before | Object read after | Fetch before | Fetch after | Engine before | Engine after |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 15 | 270.0 / 280.5 | 122.6 / 146.0 | 166.0 / 170.1 | 17.1 / 18.8 | 30.8 / 35.6 | 31.3 / 46.1 | 7.4 / 7.9 | 7.3 / 8.2 |
| 100 | 11 | 1,800.4 / 1,826.0 | 132.5 / 140.7 | 1,684.5 / 1,711.7 | 17.1 / 19.3 | 32.4 / 38.0 | 31.4 / 36.7 | 15.6 / 20.4 | 15.4 / 17.8 |
| 1,000 | 7 | 17,329.9 / 19,254.5 | 232.8 / 245.0 | 17,118.0 / 19,046.0 | 22.1 / 25.9 | 32.4 / 33.4 | 31.8 / 36.1 | 109.6 / 117.8 | 108.1 / 111.8 |

With only 7 samples at 1,000 segments, the p95 is the slowest sample.

## Git processes per replay open (identical in every sample)

| Segments | Before: object-read processes | After: object-read processes | Before: all Git processes | After: all Git processes |
| ---: | ---: | ---: | ---: | ---: |
| 10 | 10 `cat-file blob` | 1 `cat-file --batch` | 15 | 6 |
| 100 | 100 | 1 | 105 | 6 |
| 1,000 | 1,000 | 1 | 1,005 | 6 |

Both versions also run 1 `fetch`, 2 `rev-parse`, 1 `ls-tree` and 1 `cat-file blob` for the manifest on every open. The manifest and snapshot read paths are unchanged.

## Notes

- Object retrieval now costs about 17–22 ms at every size, mostly the start of one Git process. Before, it grew by about 17 ms per segment.
- Fetch time and engine replay time are the same before and after. The gain comes entirely from local object retrieval.
- At 1,000 segments the remaining open time is about 70 ms of manifest work (fetch, `rev-parse`, `ls-tree` and the manifest read), 22 ms of object reads and 108 ms of engine replay.
- These are local measurements only. A live GitHub run was not repeated for this issue. Fetch and transfer costs over HTTPS are reported in [README.md](README.md).
