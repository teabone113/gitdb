# Independent structured-journal reader (#37)

Status: implemented as the cross-language reader lane of #37. Format: [SPEC.md](SPEC.md) version 1. Runtime replay: [REPLAY.md](REPLAY.md). Migration and its API are documented separately (MIGRATION.md, API.md) and are not part of this lane.

`scripts/structured-journal/reader/gitdb_structured_reader.py` is a second, independent implementation of the structured-journal reader algorithm in Python with the standard library only. It does not use GitDB, AlaSQL, the SQL runtime or any TypeScript/JavaScript code. It reads the stored bytes of one database, verifies them, replays the recorded effects and reports the logical state and its digest (SPEC.md §13). Otherwise it refuses the database with one SPEC.md §12 error category and promotes nothing.

Canonical JSON (RFC 8785) and the logical-state normalization are reused from the #34 checker [`check_vectors.py`](../../scripts/structured-journal/check_vectors.py) rather than duplicated. The reader adds a strict byte-level parser, document shape validation, layout and sequence checks, checkpoint verification and replay of all twelve operations.

## Interface

Requires only a Python 3 interpreter (tested on 3.14.5). There is nothing to install.

```bash
# A database prefix on disk (a checkout's gitdb/v1, or files exported from a Git revision)
python3 -I scripts/structured-journal/reader/gitdb_structured_reader.py replay <prefix-dir> [--state] [--history=tail|full|require-full]

# A published fixture (docs/structured-journal/examples/*.json): replay its `database`
python3 -I scripts/structured-journal/reader/gitdb_structured_reader.py fixture docs/structured-journal/examples/10-checkpoint-and-tail.json

# Every published example, invalid case and digest vector
python3 -I scripts/structured-journal/reader/gitdb_structured_reader.py conformance [docs/structured-journal]

# Write a fixture's stored files into a directory (the prefix layout of SPEC.md §2)
python3 -I scripts/structured-journal/reader/gitdb_structured_reader.py export <example.json> <prefix-dir>
```

To read a committed revision without GitDB, use Git to export it: `git -C <repo> archive <rev> gitdb/v1 | tar -x -C <dir>`, then run `replay <dir>/gitdb/v1`.

Exit status is `0` on success, `2` when the database was refused, and `1` for a usage or I/O error. Output is JSON:

- **Success:** `{"ok": true, "sequence", "stateDigest", "checkpoint", "origin", "history", "stats", "tables": [...]}`. With `--state`, the normalized logical-state document is included as well.
- **Refusal:** `{"ok": false, "category", "message"}`. No state is printed.

The Python API is used the same way by the tests and the benchmark:

```python
import gitdb_structured_reader as reader
result = reader.read_database(reader.DirectorySource("gitdb/v1"), history="tail")
result.sequence, result.state_digest, result.logical_state()
for rid, row in result.tables["items"].rows(): ...  # physical (replay) order; rid is None for keyed tables
# reader.ReaderError.category is one of the SPEC.md section 12 categories
# reader.MemorySource({path: bytes}) and reader.read_fixture(example["database"]) read in memory
```

`--history` controls how much history is verified:

- **`tail`** (the default) is the SPEC.md §12 algorithm: the checkpoint, if there is one, plus the listed envelopes.
- **`full`** also replays the envelopes the writer retains at or before the checkpoint, when they form the whole history `1..C`. That replay must reach the checkpoint's `stateDigest`; otherwise the database is refused with `digest`. When the history is incomplete, the reader reports it as unverified instead.
- **`require-full`** is the same as `full`, but refuses (`sequence`) when the history before the checkpoint is not completely stored.

## What it verifies

The checks run in SPEC.md order. Any failure discards the partial state.

1. **Bytes.** The document must be strict UTF-8, and must be JSON whose value is an object. `NaN`/`Infinity` tokens and a byte-order mark are refused as `malformed`, which matches ECMAScript `JSON.parse`. Values outside binary64, such as a raw `-0`, `1e400` or a lone surrogate, are `malformed`. Bytes that are not exactly the RFC 8785 serialization are `nonCanonical`: whitespace, member order (by UTF-16 code units), duplicate members, escapes, and number spellings such as `1.0`, `1e21` or `9007199254740993`.
2. **Versions and operations.** For the manifest: `version` 3, then `journal.format` and `formatVersion`. For each document: `format`, `kind` and `formatVersion`. Then every `op` must be known (`unknownOperation`), and only then the document shape (`malformed`). The shape validator is written by hand for speed. A test checks that it accepts exactly what the published JSON Schema accepts (below).
3. **Layout** (directory input). These are M4/M5 checks:
   - A prefix with files but no manifest is refused (`sequence`). An empty prefix is never read as an empty database (`sequence`, "no manifest").
   - Under `log/`, only listed envelopes, envelopes retained at or before the checkpoint, and checkpoint documents (when the manifest names a checkpoint) may appear. A SQL segment beside a version 3 manifest, an unlisted envelope or a stray file is `sequence`.
   - Checkpoint documents without a manifest checkpoint are `integrity`.
   - The visible snapshot outside `log/` is ignored.
4. **Manifest invariants M1–M3:** strictly increasing segments; sequence 0 has no journal state; the checkpoint is not past the sequence; segments come after the checkpoint; the last segment ends at the sequence.
5. **Checkpoint**, each failure with its category:

   | Check | Refusal |
   | --- | --- |
   | Head missing | `sequence` |
   | Head bytes do not match the manifest `digest` | `digest` |
   | Head parse and shape | as in step 2 |
   | Head `sequence`/`stateDigest` differ from the manifest entry | `integrity` |
   | Table names (reserved `log`, ASCII-case collisions), schema columns, indexes | `integrity` |
   | `identityNext` null exactly when there is no identity; `nextRid` null exactly when keyed | `integrity` |
   | Page missing | `sequence` |
   | Page bytes do not hash to its name | `digest` |
   | Page parse and shape | as in step 2 |
   | Full rows, NOT NULL, non-NULL keys, unique identities, rids only on keyless tables | `integrity` |
   | `rowCount` | `integrity` |
   | `nextRid` not past every rid | `integrity` |
   | Loaded logical state does not match `stateDigest` | `digest` |

6. **Envelopes**, in `logSegments` order:
   - A missing envelope is `sequence`.
   - The name must equal `lastSequence`, `firstSequence` must not be after `lastSequence`, and envelopes must be contiguous from the checkpoint (`sequence`).
   - Operations are applied with every SPEC.md §8 precondition (`integrity`).
   - The last envelope must end at the manifest sequence (`sequence`).

Semantics, following SPEC.md §5–§8:

- **Exact binary64.** Every JSON number becomes one Python value per binary64: `int` for integral values below 1e21 (exact, because canonical bytes guarantee the spelling round-trips) and `float` otherwise. Tagged values (`{"$float":"-0"}`, `Infinity`, `-Infinity`, `NaN`) stay tags. Value equality is "same canonical serialization", implemented as type identity plus `==`. So `1`, `"1"` and `true` are distinct, `0` is not `-0`, and `NaN` equals itself.
- **Types and constraints.** Declared types are advisory and never coerce. `CHECK` expressions, foreign keys and defaults are never evaluated. Uniqueness of non-key columns is not checked (a MAY in SPEC.md §12).
- **Identity.**
  - Keyed rows are identified by the tuple of their type-tagged key values. AlaSQL's string-joined key collisions, such as `` ('x`', 'y') `` against `` ('x', '`y') ``, therefore stay distinct.
  - Keyless rows are identified by `rid`. A rid must be at least `nextRid` (from `createTable` = 1, the checkpoint, or the last insert plus one), so rids are never reused.
  - A dropped and re-created table starts its own rids.
  - Rids and `nextRid` are excluded from the logical state.
- **Unicode.** Strings are compared and sorted by exact code points, with no normalization (NFC ≠ NFD). Rows sort by the UTF-8 bytes of their canonical serialization.
- **Physical order is preserved.** Inserts append, updates (including key changes) stay in place, and deletes remove. Physical order is not part of the digest.
- **All twelve operations** are implemented, including `renameTable`, `dropColumn`, `renameColumn` and `dropIndex`, which the GitDB writer and runtime reader still refuse (REPLAY.md "Deferred"). So normative example 05 replays to its documented digest here, and the invalid case `drop-table-row-count` reports its published `integrity` category. The runtime reports `unknownOperation` for both.

The digest is computed by serializing each row with the C JSON encoder. Rows with integers outside the safe integer range or floats below 1e-4 whose Python spelling differs (for example `1e-05`) use `check_vectors.canonical`. An integral binary64 value is stored as its exact integer in Python, even when RFC 8785 uses a shorter rounded decimal to serialize it. Rows are then sorted and the document is assembled with `check_vectors.normalize`/`canonical`. Tests assert that this equals `check_vectors.digest` for every published state and every synthetic and writer-produced database.

**Independence.** The code was written from SPEC.md, the JSON Schema, the normative examples, the invalid cases and the digest vectors. I consulted the test-only reference reader (`tests/structured-journal-reference.ts`) and the native store's layout checks only for category choices SPEC.md leaves open (missing checkpoint head or page → `sequence`, a head that disagrees with its manifest entry → `integrity`, an unreferenced checkpoint document → `integrity`), so both readers report the same category there. No code was ported from them.

## Conformance

```bash
python3 -I -m unittest discover -s scripts/structured-journal/reader -p 'test_*.py' -v
# needs `corepack pnpm build` and node for the writer-produced databases; GITDB_READER_SKIP_NATIVE=1 skips them
```

Result at this revision: **54 tests passed**. Without `dist/` the three writer-artifact tests are skipped. The tests take about 7 s; generating the writer-produced databases adds about 65 s.

- **Published fixtures.**
  - All 11 normative examples replay to their documented sequence, state and digest, both in memory and from a directory (with a visible snapshot beside them). With `--history=full` they also verify.
  - All 29 invalid cases report exactly their `expectedError`, both in memory and from a directory.
  - All 21 digest vectors match.
  - Every stored document re-serializes to its bytes.
- **Canonical bytes and binary64.** These tests cover:
  - Shortest ECMAScript spellings (`0.1`, `1e+21`, `1e-7`, `0.00001`, `5e-324`, `1.7976931348623157e+308`, `2^53` neighbours, `123456789012345680000`) and every non-canonical alternative.
  - Values outside binary64 (`-0`, `-0.0`, `1e400`, `NaN`, `Infinity`), which are refused.
  - Minimal string escapes, literal U+2028/U+2029, DEL, lone surrogates, invalid and surrogate-encoded UTF-8, BOM, whitespace, member order by UTF-16 code units, and duplicate members.
  - About 700 generated doubles round-tripped through the parser hooks.
- **Values and identity.** Tagged and untyped keys, before-image type mismatches, `-0` versus `0`, `NaN` no-ops, AlaSQL-colliding composite keys, NFC/NFD and other confusable strings, key changes (collision, NULL, stale address, order kept), keyless rids (identical rows, deletes, reuse refused, rid floor, re-created tables), full rows and NOT NULL, and unevaluated defaults, `CHECK`s and foreign keys.
- **Schema operations.** Reserved and case-colliding names, `createTable` preconditions, identity counters, `dropTable` with references and row counts, add/drop/rename column preconditions, indexes, and `renameTable`.
- **Malformed and unknown input.** Unknown members at every level, unknown operations (checked before shape), versions and kinds, values and identifiers outside version 1 (including a trailing newline), and field formats.
- **Sequences, layout and promotion.** Multi-sequence spans, contiguity, M1–M5 and directory layout. A refused database yields a CLI exit status of 2 and no state.
- **Checkpoints.** Every row of the step 5 table above, plus tail rids continuing from `nextRid`, compacted databases (no tail), page order being the writer's choice, and full-history verification against the checkpoint.
- **Published JSON Schema agreement.** A test-only interpreter of the draft 2020-12 subset the schema uses evaluates more than 5,000 single-site mutations of every document in the examples (replaced scalars, added and removed members, appended items). The reader must accept a document's structure exactly when the published schema does. Loosening one validator makes this test fail.
- **Writer-produced databases.** `write-native-fixtures.mjs workloads` runs two workloads through `GitDb` on `NativeGitPlaintextStore` (`sync`, `journal: "structured"`), each with three snapshot policies (`never`, interval 4, `everyMutation`), against temporary bare remotes over `file://`. It reads the files back with Git plumbing. The workloads are:
  - the #36 reopen workload: composite keys, unique, identity jumps, defaults, `CHECK`, foreign key, keyless duplicates, index, `ADD COLUMN`, drop/re-create, multi-statement transactions;
  - a values workload: `-0`, ±∞, NaN, `0.1`, `0.00001`, `1e+21`, `5e-324`, `1.5e-7`, the largest double, a literal past 2^53, NFC/NFD, astral, control and private-use characters, backtick keys, keyless duplicates and a re-created keyless table.

  Every database replays to the writer's `logicalStateDigest()` and sequence. Checkpointed databases also verify their full retained history. The `plan` fixtures reproduce BASELINE.md's digests, and tampered page, head and envelope bytes are refused (`digest`, `digest`, `nonCanonical`).

## Benchmark

Local and hermetic: Apple M1 Pro (8 cores), 16 GiB, macOS (Darwin 27.2.0), Python 3.14.5. The fixtures were written by Node v22.12.0. The evidence records the pre-squash revision `08ade2c`, whose reader and harness source files are identical to those in `94f1ba2`. The subsequent exact-integer and export fixes were not benchmarked. One run, with 7 samples per cell at 100 and 10k rows and 5 at 100k. Each sample is a fresh `python3 -I` process reading the prefix from local disk, after one discarded warm-up per fixture. No Git, no network.

```bash
corepack pnpm build
python3 -I scripts/structured-journal/reader/bench_gitdb_structured_reader.py --rev "$(git rev-parse HEAD)" \
  --rows 100,10000,100000 --segments 10,100,1000 --samples 7,7,5 --fixtures <dir> \
  --out evidence/structured-journal/independent-reader-20261130-local.json
```

**Fixtures.** The fixtures are the #3/#34 commit plan (one keyless `items` table, no NULLs, keys or indexes) for every rows × segments × policy. They are written by `write-native-fixtures.mjs plan` exactly as `run-replay.mjs` writes #36's structured fixtures (GitDb structured mode on the in-memory structured store, one envelope per statement). The stored bytes are therefore the ones REPLAY.md's isolated benchmark replays: for example, 13,372 bytes for 100 × 10 `never`.

**Policies.**

- `never`: the full journal.
- `checkpoint`: one checkpoint at the last sequence and no tail.
- `tail`: a checkpoint at 90 % plus a 10 % tail.

**Digest parity.** Every sample's digest had to equal three values, or the run would have aborted, and all of them did:

1. the plan's digest, computed in the harness from the plan alone without the reader or any engine;
2. the writer's `logicalStateDigest()`;
3. BASELINE.md's published digest.

**Columns.**

- *Wall* is in-process `read_database` time: read, verify, replay and digest.
- *Read* is file I/O.
- *Decode* covers the envelopes' bytes, version, operation and shape checks.
- *Apply* is the operations.
- *Checkpoint* covers the head, the pages and the checkpoint's own state digest.
- *Digest* is the final state digest.
- *Process* includes interpreter start-up and imports (about 55–60 ms).
- *TS isolated* is #36's TypeScript isolated replay of the same fixture (REPLAY.md, from memory, at `baf8d67`), shown for scale only.

| Rows | Segments | Policy | Bytes read | n | Wall ms (median / p95) | Read | Decode | Apply | Checkpoint | Digest | Process ms (median / p95) | Peak RSS MiB | TS isolated ms |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 10 | never | 13,372 | 7 | 2.5 / 2.8 | 0.5 | 1.0 | 0.2 | 0.0 | 0.5 | 65.5 / 85.3 | 27 | 1.6 |
| 100 | 10 | checkpoint | 8,648 | 7 | 2.2 / 2.5 | 0.2 | 0.0 | 0.0 | 1.3 | 0.2 | 62.9 / 70.3 | 27 | 1.8 |
| 100 | 10 | tail | 8,995 | 7 | 2.1 / 5.6 | 0.2 | 0.1 | 0.0 | 1.3 | 0.2 | 60.3 / 92.4 | 27 | 2.2 |
| 100 | 100 | never | 38,598 | 7 | 8.7 / 10.0 | 3.8 | 3.1 | 0.3 | 0.0 | 0.5 | 66.5 / 75.6 | 27 | 2.3 |
| 100 | 100 | checkpoint | 8,691 | 7 | 2.4 / 2.5 | 0.2 | 0.0 | 0.0 | 1.4 | 0.2 | 63.9 / 68.6 | 28 | 1.6 |
| 100 | 100 | tail | 11,890 | 7 | 3.5 / 6.7 | 0.6 | 0.3 | 0.0 | 1.6 | 0.2 | 66.3 / 69.3 | 27 | 2.5 |
| 100 | 1,000 | never | 327,077 | 7 | 80.3 / 91.5 | 40.2 | 29.4 | 2.7 | 0.0 | 0.5 | 140.3 / 168.6 | 28 | 7.5 |
| 100 | 1,000 | checkpoint | 8,854 | 7 | 6.4 / 6.5 | 0.2 | 0.0 | 0.0 | 1.6 | 0.2 | 67.2 / 72.9 | 28 | 1.8 |
| 100 | 1,000 | tail | 41,445 | 7 | 13.4 / 15.6 | 3.9 | 2.8 | 0.2 | 1.5 | 0.2 | 81.9 / 88.9 | 28 | 3.4 |
| 10,000 | 10 | never | 1,109,574 | 7 | 110.3 / 117.0 | 1.0 | 80.8 | 12.6 | 0.0 | 14.0 | 171.9 / 177.2 | 35 | 31.5 |
| 10,000 | 10 | checkpoint | 809,249 | 7 | 102.6 / 104.7 | 1.1 | 0.0 | 0.0 | 89.0 | 12.9 | 164.7 / 173.3 | 38 | 41.6 |
| 10,000 | 10 | tail | 842,441 | 7 | 102.9 / 107.6 | 1.0 | 8.1 | 1.3 | 79.3 | 13.0 | 165.2 / 176.8 | 37 | 38.4 |
| 10,000 | 100 | never | 1,130,457 | 7 | 114.8 / 131.0 | 5.1 | 81.0 | 13.4 | 0.0 | 13.6 | 178.7 / 198.6 | 34 | 32.7 |
| 10,000 | 100 | checkpoint | 809,252 | 7 | 101.9 / 119.7 | 1.0 | 0.0 | 0.0 | 86.9 | 13.3 | 167.9 / 186.1 | 38 | 38.9 |
| 10,000 | 100 | tail | 839,229 | 7 | 102.2 / 105.7 | 1.4 | 7.2 | 1.1 | 79.3 | 13.4 | 164.4 / 167.5 | 38 | 38.0 |
| 10,000 | 1,000 | never | 1,348,963 | 7 | 173.2 / 189.6 | 39.5 | 98.4 | 13.5 | 0.0 | 13.9 | 233.1 / 251.3 | 34 | 35.9 |
| 10,000 | 1,000 | checkpoint | 809,335 | 7 | 104.0 / 107.2 | 0.9 | 0.0 | 0.0 | 85.9 | 13.1 | 164.0 / 174.8 | 38 | 39.6 |
| 10,000 | 1,000 | tail | 843,885 | 7 | 113.0 / 128.9 | 4.9 | 3.7 | 0.4 | 86.0 | 13.8 | 176.8 / 191.2 | 38 | 40.2 |
| 100,000 | 10 | never | 11,369,575 | 5 | 1118.8 / 1794.4 | 2.1 | 808.3 | 163.3 | 0.0 | 152.1 | 1195.1 / 1976.4 | 128 | 323.0 |
| 100,000 | 10 | checkpoint | 8,383,202 | 5 | 1094.8 / 1166.9 | 9.0 | 0.0 | 0.0 | 926.9 | 153.8 | 1167.2 / 1234.1 | 156 | 427.2 |
| 100,000 | 10 | tail | 8,714,844 | 5 | 1098.9 / 1213.7 | 8.6 | 83.5 | 15.2 | 827.8 | 162.2 | 1171.7 / 1284.8 | 144 | 435.1 |
| 100,000 | 100 | never | 11,390,458 | 5 | 1112.8 / 1156.5 | 9.6 | 804.9 | 135.1 | 0.0 | 166.8 | 1184.5 / 1230.6 | 118 | 318.3 |
| 100,000 | 100 | checkpoint | 8,383,205 | 5 | 1085.0 / 1117.7 | 9.5 | 0.0 | 0.0 | 911.8 | 151.9 | 1162.3 / 1183.4 | 155 | 445.5 |
| 100,000 | 100 | tail | 8,684,602 | 5 | 1069.3 / 1098.4 | 8.8 | 80.4 | 13.5 | 811.2 | 161.9 | 1137.0 / 1166.0 | 144 | 440.2 |
| 100,000 | 1,000 | never | 11,601,757 | 5 | 1160.0 / 1213.8 | 50.0 | 804.8 | 137.3 | 0.0 | 160.1 | 1233.1 / 1296.2 | 117 | 325.3 |
| 100,000 | 1,000 | checkpoint | 8,383,208 | 5 | 1072.7 / 1106.0 | 9.2 | 0.0 | 0.0 | 911.4 | 153.3 | 1142.4 / 1181.5 | 155 | 433.3 |
| 100,000 | 1,000 | tail | 8,681,936 | 5 | 1083.5 / 1101.3 | 13.5 | 78.6 | 12.3 | 824.3 | 154.5 | 1154.5 / 1178.9 | 145 | 438.4 |

### Reading the benchmark

- **Digest parity:** 171 of 171 samples matched the plan, writer and BASELINE.md digests.
- **Scale.** Independent verification and replay of 100k rows takes about 1.1 s on every policy, 1.15–1.25 s per process. At 10k rows it takes 0.10–0.17 s, and at 100 rows 2–13 ms (80 ms for 1,000 envelopes without a checkpoint). That is roughly 2.5–3.5× the TypeScript isolated replay at 10k–100k rows. The TypeScript figure is measured from memory without file I/O and on a different revision, so the comparison indicates scale only.
- **Where the time goes.** At 100k rows, 70–85 % of the time is decoding: the Python-level shape validation of every operation or checkpoint row (JSON parsing and the C-encoder canonical check are a small part). Applying 100k inserts takes 135–165 ms and the final digest 150–165 ms. A checkpoint load includes its own state digest (about 150 ms at 100k rows) on top of the final one.
- **Checkpoints and history length.** Checkpoints bound the cost of long histories: at 100 rows × 1,000 envelopes, a checkpoint reads 8.9 kB in 6.4 ms against 327 kB in 80 ms, and most of that 80 ms is opening 1,000 files and decoding 1,000 small documents. For the insert-dominated plans at 10k–100k rows they do not pay off, because each row is carried once either way.
- **Memory.** Peak RSS is 27–28 MiB at 100 rows (about 27 MiB is the interpreter), 34–38 MiB at 10k rows, and 117–156 MiB at 100k rows. Checkpointed databases peak higher (about 145–156 MiB) because pages are decoded while the table is built.
- **Bytes read** are exactly what the algorithm needs: the manifest plus the listed envelopes, or the checkpoint head, its pages and the tail. Retained envelopes are read only with `--history=full`. Total stored bytes per fixture are in the evidence (`storedBytes`).

### Benchmark limitations

- One machine, one run, local disk only; 5–7 samples per cell. The p95 at 100k × 10 `never` (1.79 s) is one slow sample.
- Only the #34 fixture shape is measured: one keyless table, no NULLs, keys or indexes. Keyed identity maintenance, updates with before-images on wide rows, and the `full` history mode are covered by the tests but not benchmarked.
- Python measurements include file reads from the page cache. The TypeScript comparison column is from memory, at `baf8d67`, and measures a different implementation (it also builds engine indexes). It is not a like-for-like speed comparison.
- `write-native-fixtures.mjs plan` (the writer side) took about 10 minutes for all 27 fixtures, most of it at 100k rows. It is not part of the measurement.

## Limitations and observations

- **Input.** The reader reads a database prefix from a directory or memory. It does not read Git objects or refs itself, so it does not see the publication's Git atomicity, compare-and-swap, the `GitDB-Transaction` trailer for `group.id`, or the visible snapshot, which is never a replay base. Export a revision with `git archive` to read it.
- **Not checked** (allowed or not required of readers by SPEC.md): uniqueness of `UNIQUE` columns and unique indexes (the GitDB materializer's PG-9 duty); the existence of a foreign key's referenced table and columns; uniqueness of envelope `id`s across history; `committedAt` ordering; `origin` consistency for migrated databases (reported, not verified); a checkpoint at sequence 0 when the manifest sequence is above 0.
- **Memory.** Each document is held in memory while it is checked, so a single page or envelope is bounded by RAM, and the whole replayed state is in memory. With `--history=full`, the retained history is replayed into a second state.
- **Category choices SPEC.md leaves open:**
  - Directory-level layout refusals (no manifest beside files, an unlisted envelope, a SQL segment, a stray `log/` file) use `sequence`.
  - Checkpoint documents without a manifest checkpoint use `integrity`, as in the reference reader.
  - A missing checkpoint head or page uses `sequence`.
  - A BOM-prefixed document is `malformed`, as `JSON.parse` decides. SPEC.md §3's sentence on comparing the canonical encoding "including any byte-order mark" could be read as `nonCanonical`. No published fixture covers a BOM.
- **Specification and fixtures.** No material defect was found in the normative fixtures: every example and invalid case agrees with SPEC.md as implemented here, and nothing under `docs/structured-journal/examples`, `schema` or `vectors` was changed. The only difference from the runtime reader is deliberate and documented above: the four deferred operations are implemented here.
