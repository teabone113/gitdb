# GitDB structured mutation journal — format version 1

Status: **normative contract for Phase 5** (#26). Issue #34 delivers the specification and evidence only; capture (#35), replay (#36), migration and the independent reader (#37) and verification (#38) implement against it. The runtime is unchanged. **SQL-text journals stay the default**; a database uses structured journals only when it is explicitly created or migrated in that mode.

The key words MUST, MUST NOT, SHOULD, SHOULD NOT and MAY are used as in RFC 2119.

Artifacts that are part of this contract:

| Artifact | Role |
| --- | --- |
| [`schema/gitdb-structured-journal-v1.schema.json`](schema/gitdb-structured-journal-v1.schema.json) | JSON Schema (draft 2020-12) for every stored document |
| [`examples/01-…11-*.json`](examples/) | Normative examples: stored documents, the SQL that produced them (informative), final logical state and digest |
| [`examples/invalid-cases.json`](examples/invalid-cases.json) | 29 defective databases and the error category a reader MUST report |
| [`vectors/state-digests.json`](vectors/state-digests.json) | Canonical logical-state bytes and SHA-256 digests |
| [`../../scripts/structured-journal/check_vectors.py`](../../scripts/structured-journal/check_vectors.py) | Independent stdlib-only Python implementation of canonicalization and digests |
| [`../../tests/structured-journal-spec.test.ts`](../../tests/structured-journal-spec.test.ts) | Validates schema, examples, invalid cases and vectors with a test-only reference reader |
| [`../../tests/structured-journal-legacy-readers.test.ts`](../../tests/structured-journal-legacy-readers.test.ts) | Observed behavior of every pre-Phase-5 reader on candidate layouts (§17) |
| [`BASELINE.md`](BASELINE.md) | SQL-journal baseline fixtures and metrics for later comparisons |

## 1. Model

A structured journal records **resolved effects**, not SQL text: the rows each transaction inserted, updated or deleted (with before-images), the schema changes it made and the identity counters it moved, in execution order. A reader reconstructs the database by applying those effects; it never parses or executes SQL, never evaluates defaults, identities, checks or foreign keys, and never derives one effect from another.

Goals: language-neutral, deterministic bytes, verifiable replay, the same transaction boundaries and publication atomicity as SQL journals, and fail-closed handling of anything a reader does not fully understand.

Non-goals for version 1: encryption (structured mode is plaintext-only; encrypted stores keep SQL journals), views, triggers, non-primitive values, mixed SQL/structured history inside one database, and SQL intent reconstruction.

## 2. Storage layout

A structured database lives under the same configurable prefix as a SQL-journal database (default `gitdb/v1`). Paths are relative to the prefix:

```text
manifest.json                         version 3 manifest (§10)
log/<segment>.structured.json         one transaction envelope per segment (§9)
log/checkpoint.structured.json        checkpoint head, when a checkpoint exists (§11)
log/checkpoint/<sha256-hex>.json      checkpoint pages, content-addressed
snapshot.json, <table>/…              visible snapshot, unchanged SQL-mode format (optional)
```

`<segment>` is the 20-digit, zero-padded decimal `lastSequence` of the envelope it holds. Everything new lives under `log/`, which every existing visible-snapshot reader already excludes from table discovery, so no table name is newly reserved; the table name `log` (any ASCII case) remains reserved (§4).

The visible snapshot keeps its SQL-mode format and cadence for its existing consumers (people browsing the repository, tools reading tables). It carries no types, keys, constraints or counters and cannot carry `-0`, infinities or NaN, so a structured reader MUST NOT use it as a replay base; it uses checkpoints.

## 3. Canonical JSON and stored bytes

Every structured document (manifest, envelope, checkpoint head, checkpoint page) MUST be stored as exactly the RFC 8785 (JSON Canonicalization Scheme) serialization of its value, encoded as UTF-8, without byte-order mark, whitespace or trailing newline:

- object members sorted by the UTF-16 code units of their names; no duplicate names;
- strings serialized as ECMAScript `JSON.stringify` does (minimal escapes: `\"`, `\\`, `\b`, `\f`, `\n`, `\r`, `\t`, other controls below U+0020 as lowercase `\u00xx`; everything else literal); lone surrogates are forbidden;
- numbers serialized as ECMAScript `Number.prototype.toString` (shortest round-trip binary64: `100`, `0.1`, `1e+21`, `1e-7`, `5e-324`); `-0`, `NaN` and infinities never appear as JSON numbers (§5).

A reader MUST reject a document whose bytes differ from the canonical serialization of what it parses (`nonCanonical`). This one check rejects duplicate member names (which JSON parsers resolve differently), alternative number spellings, insignificant whitespace and non-normalized escapes, so every conforming reader sees the same value for the same bytes, and content hashes are reproducible. All digests in this format are `sha256:` followed by the lowercase hexadecimal SHA-256 of such bytes.

Invalid UTF-8 must be rejected before parsing. Compare the canonical encoding against the original bytes, including any byte-order mark. Object members refer only to fields explicitly present in the document. For example, a column named `__proto__` is an ordinary identifier and its value cannot be supplied by an inherited property.

## 4. Names

Table, column and index names MUST match `^[A-Za-z_][A-Za-z0-9_]{0,127}$` (the GitDB table API identifier rule). Names are case-sensitive and compared by exact code points. Because visible-snapshot tables are directories, a writer MUST refuse to create or rename a table to a name equal, ignoring ASCII case, to an existing table, and to the reserved name `log` in any case. Index names are unique within their table. A schema whose names do not satisfy these rules cannot be captured (§14).

## 5. Values

A cell value is one of:

| Value | Encoding |
| --- | --- |
| SQL NULL (including an absent column) | `null` |
| boolean | `true` / `false` |
| string | JSON string of the exact code-point sequence; no Unicode normalization (`"é"` and `"é"` are different values); the empty string is not NULL |
| finite IEEE 754 binary64 other than negative zero | JSON number in canonical form |
| negative zero, +∞, −∞, NaN | `{"$float":"-0"}`, `{"$float":"Infinity"}`, `{"$float":"-Infinity"}`, `{"$float":"NaN"}` |

There is one numeric domain, binary64, because GitDB's engine (AlaSQL) has no other: integer literals past 2^53 are already rounded when the SQL is parsed (9007199254740993 is stored as 9007199254740992), `DECIMAL`/`NUMERIC` are binary64 (`1.005` stays the nearest double), and integers and floats are not distinguished. A reader MUST convert every JSON number to binary64 (not to arbitrary-precision integers or decimals); canonical bytes guarantee the conversion is exact. Objects, arrays, dates, binary data and JavaScript `undefined` other than as NULL are outside version 1.

Two values are **equal** if and only if their canonical serializations are byte-identical. So `1` ≠ `"1"`, `0` ≠ `{"$float":"-0"}`, and `{"$float":"NaN"}` equals itself.

**Declared column types are advisory metadata.** AlaSQL does not coerce or check values against declared types (a `FLOAT` column stores `'12'` as a string, an `INT` column stores `1.5`, a `BOOL` column stores `1`), so values carry their own JSON type and a reader MUST NOT coerce them. See example `09-values.json` and the `numbers`, `strings` and `loosely-typed-values` vectors.

## 6. Schema

A table schema (schema definition `tableSchema`) holds:

- `columns`: ordered column definitions `{name, type, notNull, default?}`. Order is significant (positional `INSERT … VALUES` and `SELECT *`). `type` is the declared type as GitDB normalized it (`TEXT`→`STRING`, `VARCHAR(n)`→`STRING`, `BOOLEAN`→`BOOL`, `SERIAL`→`INT`, …; see `src/sql/normalize.ts`), uppercase, optionally with size arguments, or `null` when undeclared. `default` is a constant value (§5); expression defaults are outside version 1.
- `primaryKey`: ordered key columns, `[]` for a table without a primary key.
- `uniques`: column-level and table-level `UNIQUE` constraints as column lists (a set).
- `checks`: `CHECK` expressions as GitDB-normalized SQL expression text (a set). **Opaque to readers**: a reader MUST NOT evaluate them; they are metadata for writers that continue writing and for digest parity.
- `foreignKeys`: `{columns, references: {table, columns}}` without referential actions (a set). Readers MUST NOT enforce them.
- `identity`: `{column, seed, step}` or `null`.

Indexes (`CREATE [UNIQUE] INDEX`) are `{name, columns, unique}` per table. Identity counters (`next`, the value the engine generates next) and, for tables without a primary key, the next row id are **state**, held in checkpoints and moved by operations.

## 7. Row identity

- **Tables with a primary key**: a row's identity is its **key**, the array of its primary-key values in key order (example `04`: `["mel","a"]`). Key values MUST NOT be NULL (`null` in a key address is `malformed`; a NULL key value in a row is `integrity`). Identities are unique in a table under value equality (§5). A key change is an `update` of key columns: the operation addresses the row by its key before the operation, and the row's identity becomes the new key, which MUST NOT already exist.
- **Tables without a primary key**: every row has a writer-assigned **row id** (`rid`), a positive integer unique in its table, assigned in insertion order, strictly greater than every rid allocated since that table was created (checkpoints carry `nextRid`). Identical rows stay distinguishable. Dropping a table retires its row identities. An independent creation starts its own row IDs, even when it reuses a table name. Rids are journal addressing only: they are excluded from the logical state (§13), which treats such a table's rows as a multiset.
- A unique constraint without a primary key does not make a table keyed; its rows use rids.

AlaSQL's own key equality is lossy: it indexes a key as the string concatenation of its values joined by a backtick, so `1` and `'1'` collide, `('x`','y')` and `('x','`y')` collide, one row with a NULL key is accepted, and two NULLs in a `UNIQUE` column collide. A GitDB writer only ever records states the engine accepted, so recorded identities are always distinct under value equality. A GitDB materializer (#36) MUST reject a structured state whose distinct identities would collide in the engine's indexes rather than merge them (PG-9).

## 8. Operations

Operations are applied in array order. Each states its preconditions; a violated precondition is an `integrity` error. Operation names not listed here are `unknownOperation`.

| `op` | Members | Preconditions | Effect |
| --- | --- | --- | --- |
| `insert` | `table`, `row`, `rid` (keyless tables only) | table exists; `row` holds exactly every column; NOT NULL and key columns non-NULL; identity new | appends the row |
| `update` | `table`, `key` or `rid`, `before`, `after` | row exists; `before` and `after` name the same non-empty column set; `before` equals the current values; at least one value differs; NOT NULL holds after; a new key does not exist | replaces those values in place |
| `delete` | `table`, `key` or `rid`, `before` | row exists; `before` is the full current row | removes the row |
| `createTable` | `table`, `schema` | name free (§4); columns unique; every named column exists | creates an empty table; identity `next` = `seed`; `nextRid` = 1 for keyless tables |
| `dropTable` | `table`, `rowCount` | table exists; `rowCount` equals its rows; no other table's foreign key references it | removes the table, its rows, indexes and counters |
| `renameTable` | `table`, `to` | `to` free; the table neither references nor is referenced by a foreign key | renames |
| `addColumn` | `table`, `column` (`{name, type, notNull: false}`, no default) | name new | appends the column; existing rows read NULL |
| `dropColumn` | `table`, `column` | column exists and is not the table's only column; not in the key, a unique constraint, a foreign key, an index or the identity; the table has no `CHECK` (its text is opaque) | removes the column from the schema and every row |
| `renameColumn` | `table`, `column`, `to` | column exists and is not in the key, a unique constraint, a foreign key, an index or the identity; the table has no `CHECK`; `to` new | renames the column in the schema and every row |
| `createIndex` | `table`, `index` | index name new in the table; columns exist | adds the index definition |
| `dropIndex` | `table`, `index` | index exists | removes it |
| `setIdentity` | `table`, `column`, `next` | the table's identity is on `column` | sets the counter |

Notes:

- **Resolved values.** Inserts carry values after defaults and identity generation; replay never generates or defaults anything (example `06`). A writer MUST emit `setIdentity` with the counter value after every statement that changed a counter, including AlaSQL's jump after an explicit identity value (inserting 100 under `IDENTITY(10,5)` makes the next value 105). `TRUNCATE` does not reset counters; `DROP` + `CREATE` does.
- **Multi-row statements** become one operation per affected row, in the order the engine applied them (examples `01`–`03`). AlaSQL applies key changes row by row and refuses one that collides at that moment (`UPDATE s SET id = id + 1` over keys 1, 2, 3 fails), so engine order never needs a transient duplicate.
- **Same row, several statements**: every effect is recorded in execution order; writers MUST NOT fold them into a net effect (example `04`).
- **No-op effects** are not recorded: an `UPDATE` that matches rows but changes no value, `CREATE TABLE IF NOT EXISTS` on an existing table.
- **Cascading effects**: every row a transaction changed is its own operation, in effect order, wherever the change originated (example `08`). Readers apply operations as written and never derive effects from foreign keys.
- `TRUNCATE TABLE` and predicate `DELETE` are one `delete` per row. `INSERT … SELECT` and `SELECT … INTO` are inserts.

## 9. Transactions, sequences and publication

An envelope (`kind: "transaction"`) holds one **logical transaction**: a `GitDb.transaction` callback, or one SQL/CRUD write call outside a transaction.

- `id`: 32 lowercase hexadecimal characters, random, unique per transaction in the database's history.
- `group.id`: present exactly when the transaction is a participant of a Phase 4 cross-database transaction; equal to `GitDbRevisionCandidate.transaction.id`, i.e. the `GitDB-Transaction` trailer of the participant's candidate commit (example `11`).
- `firstSequence`, `lastSequence`: **the sequence space is SQL mode's.** A transaction that executed *k* ≥ 1 write calls (the *k* journal entries SQL mode would have written for it) occupies sequences `base+1 … base+k`; its envelope is stored once, as segment `lastSequence`. Snapshot policies keep their meaning (`interval` is evaluated at the batch's final sequence, exactly as SQL mode evaluates it), migrated history keeps its numbering, and a structured database and its SQL equivalent are at the same sequence after the same transactions.
- `committedAt`: the writer's clock when it prepared the envelope; informative, never part of logical state.
- `operations`: may be empty. A transaction SQL mode would publish (one that executed a write call) MUST be published even when it resolves to no effect, so publication behavior, revisions and sequence numbering match SQL mode (example `05`, sequence 12).

**Atomic publication.** One logical transaction is one envelope and one segment, published with its manifest (and any due visible snapshot and checkpoint) in exactly one atomic publication at the existing durability boundary: one `GitDbCommitBatch` for `sync` and local-first stores (one local commit in local-first mode), one `GitDbRevisionCandidate` published by one compare-and-swap in remote-authoritative mode, and one Phase 4 group publication across participants. The batch or candidate carries exactly that one new segment, and the new manifest's `sequence` is the envelope's `lastSequence`. A failed statement, constraint violation, abort, refused capture or failed candidate preparation publishes nothing. Read-only transactions publish nothing, as in SQL mode.

## 10. Manifest version 3

```json
{"createdAt":"…","journal":{"checkpoint":null,"format":"gitdb.structured-journal","formatVersion":1,"origin":{"kind":"created"}},"logSegments":["00000000000000000001","00000000000000000002"],"metadata":{"storageEngine":"gitdb"},"sequence":2,"updatedAt":"…","version":3}
```

`version: 3` is what makes a database structured, and what every pre-Phase-5 reader refuses (§17). `journal.checkpoint` is `null` or `{sequence, digest, stateDigest}`: the checkpoint's sequence, the digest of the checkpoint head's bytes and its logical-state digest. `journal.origin` is `{kind: "created"}` or `{kind: "migrated", history, source}` (§18).

Invariants (violations are `sequence` errors unless stated):

- M1: `logSegments` is strictly increasing; each entry names an existing segment whose envelope's `lastSequence` it encodes.
- M2: envelopes are contiguous: the first starts at `C + 1`, where `C` is the checkpoint sequence or 0; each next one starts at the previous `lastSequence + 1`; the last ends at `sequence`. With a checkpoint at `sequence`, `logSegments` is empty.
- M3: `sequence` 0 means an empty, initialized database: no segments and no checkpoint.
- M4: every envelope and checkpoint document has the manifest's `formatVersion`. A database never mixes format versions or SQL entries (`mixed history` is unsupported).
- M5: a structured reader MUST refuse, as corrupt, a version 1 or 2 manifest beside structured artifacts (`log/*.structured.json`, `log/checkpoint*`) and a prefix holding database files but no manifest. It MUST NOT open either as empty or as a SQL database.

## 11. Checkpoints

A checkpoint is the complete typed state at an envelope boundary. Its head (`kind: "checkpoint"`) lists, per table: `schema`, `indexes`, `identityNext` (or `null`), `nextRid` (keyless tables) or `null`, `rowCount` and `pages`. Each page (`kind: "checkpointPage"`) holds rows `{row}` or `{rid, row}` and is stored at `log/checkpoint/<hex>.json`, where `<hex>` is the SHA-256 of its bytes, so unchanged pages are reused and deduplicated by Git. Rows are in the engine's physical order (which replay preserves); page boundaries are the writer's choice.

A reader MUST verify the head against the manifest (`digest` of its bytes, `sequence`, `stateDigest`), every page against its name, every `rowCount`, `nextRid` beyond every rid, and the loaded state against `stateDigest`, before applying any envelope (example `10`). A writer MAY write a checkpoint at any envelope boundary, in the same publication as that envelope; GitDB's writer writes one whenever the snapshot policy makes a visible snapshot due, and compaction writes one at the manifest sequence and lists no segments.

## 12. Replay and error handling

Reader algorithm:

1. Parse the manifest: canonical bytes (§3); `version` 3; `journal.format` and `journal.formatVersion`; then the schema. Check M1–M5.
2. If `journal.checkpoint` is set, load and verify the checkpoint (§11); otherwise start from the empty state.
3. For each segment in `logSegments` order: read it (absent: `sequence`); parse it (canonical bytes, `format`, `kind`, `formatVersion`, every `op` known, then the schema); check its name and contiguity; apply its operations in order (§8).
4. Check the last envelope ends at the manifest `sequence`.
5. Promote the result only after every step succeeded. On any error the reader MUST discard the partially built state, promote nothing and change nothing.

Error categories (the reference reader and the invalid cases use exactly these):

| Category | Meaning | Examples (`invalid-cases.json`) |
| --- | --- | --- |
| `malformed` | not JSON, wrong document shape, unknown member, value outside §5 | `truncated-segment`, `unknown-member`, `raw-negative-zero`, `null-in-key-address`, `add-column-with-default` |
| `nonCanonical` | bytes are not the canonical serialization | `non-canonical-bytes`, `duplicate-member` |
| `unsupportedVersion` | manifest `version` ≠ 3, or a `formatVersion` the reader does not implement | `unknown-format-version`, `unknown-journal-version`, `unknown-manifest-version` |
| `unknownOperation` | an `op` the reader does not implement | `unknown-operation` |
| `sequence` | missing, duplicate, out-of-order, misnamed or non-contiguous segments; manifest/journal disagreement | `missing-segment`, `out-of-order-segments`, `duplicate-segment`, `sequence-gap`, `segment-name-mismatch`, `manifest-ahead-of-journal` |
| `integrity` | an operation's precondition fails against the state | `before-image-mismatch`, `duplicate-key-insert`, `missing-row`, `key-change-collision`, `null-key-component`, `partial-insert-row`, `rid-reused`, `key-and-rid`, `reserved-table-name`, `drop-table-row-count` |
| `digest` | checkpoint or page bytes or state do not match their digests | `checkpoint-page-tampered`, `checkpoint-state-digest` |

Unknown versions, operations and members are never skipped or ignored: a reader that does not fully understand a document refuses the database.

Replay invariants a conforming reader MUST enforce: the manifest invariants M1–M5; identity uniqueness and addressing (§7); full-row inserts; before-image equality for updates and deletes; NOT NULL; the schema-operation preconditions (§8); checkpoint verification (§11). A reader MUST NOT evaluate `CHECK` expressions, enforce foreign keys or apply defaults. A reader MAY check unique constraints and indexes, but uniqueness of non-key columns with NULLs follows the engine (PG-9), so only the GitDB materializer, which builds the engine's indexes, MUST reject a state whose indexes conflict. Physical row order is preserved by replay (inserts append; updates are in place; deletes remove) but is not part of the logical state.

## 13. Logical state and digests

The **logical state** is a JSON document:

```json
{"format":"gitdb.logical-state","formatVersion":1,"tables":[{"checks":[],"columns":[…],"foreignKeys":[],"identity":null,"indexes":[],"name":"…","primaryKey":[…],"rows":[[…],…],"uniques":[]}]}
```

Normalization rules:

- tables sorted by the UTF-8 bytes of their names;
- `columns` in declared order, each `{name, notNull, type}` plus `default` when declared;
- `primaryKey` and index column lists in declared order;
- `uniques`, `checks`, `foreignKeys` sorted by the UTF-8 bytes of their canonical serializations (they are sets);
- `indexes` sorted by name;
- `identity` is `{column, next, seed, step}` or `null`;
- each row is the array of its values in column order, absent values as `null`; `rows` sorted by the UTF-8 bytes of their canonical serializations (a multiset; physical order excluded);
- excluded: rids and `nextRid`, sequences, transaction ids and timestamps, journal and checkpoint layout, the visible snapshot.

The **state digest** is `sha256:` + hex SHA-256 of the RFC 8785 bytes of the normalized document. It is defined without reference to any implementation; `check_vectors.py` re-implements it from this section alone with the Python standard library and reproduces every published vector and example digest. Digests compare states across SQL and structured histories (#36–#38): for a SQL-mode database, the logical state is extracted from the materialized schema and rows the same way. The baseline (BASELINE.md) publishes the digests of the shared fixtures.

## 14. Writer obligations and the supported subset

Capture (#35) MUST record the effects actually applied to the staged state of a successful transaction, not a translation of SQL text or an unresolved predicate. Anything it cannot record exactly MUST fail the transaction **before publication**, with no journal, manifest, snapshot or in-memory state change, exactly as an unsupported revision-aware write is refused today (`classifyPinnedSql`, `schemaWriteRefusal`).

The supported subset is what the existing functional suites exercise (`tests/sql-constraint-cases.ts`, `tests/sql-engine.test.ts`, `tests/revision-aware-*.test.ts`, the table API in `src/gitdb/schema.ts`) and the revision-aware write policy already accepts:

| Supported | As |
| --- | --- |
| `CREATE TABLE [IF NOT EXISTS]` with typed columns, `NOT NULL`, constant `DEFAULT`, `IDENTITY(seed, step)`, column or composite `PRIMARY KEY`, `UNIQUE`, `CHECK` (deterministic built-ins only), `REFERENCES t(c)` | `createTable` |
| `DROP TABLE [IF EXISTS]` of a table no foreign key references | `dropTable` |
| `CREATE [UNIQUE] INDEX` | `createIndex` |
| `ALTER TABLE … ADD COLUMN name type` | `addColumn` |
| `INSERT … VALUES`, `INSERT … SELECT`, `SELECT … INTO`, `INSERT OR REPLACE` | `insert` (and `update`/`delete` for replaced rows) |
| `UPDATE`, `DELETE`, `TRUNCATE TABLE` | `update`, `delete` |
| CRUD API (`insert`, `insertMany`, `upsert` = a key `DELETE` plus an `INSERT` in one transaction, `deleteWhere`), `syncSchema` | the same operations; an upsert of an existing row is a `delete` then an `insert` |

Defined by the format and verified against the engine by probe for this specification, but not covered by the shared functional suite yet: `ALTER TABLE … RENAME COLUMN`, `DROP COLUMN`, `RENAME TO`, and `DROP INDEX`. #35 MUST add shared-suite cases for each before its writer accepts them, and refuse them until then.

Refused before publication in structured mode:

- views and triggers (`CREATE VIEW`, `CREATE TRIGGER`);
- nondeterministic or external SQL already refused for revision-aware writes (clock, random, UUID, date functions and casts, application functions, parameters, JavaScript, external sources, explicit database qualifiers);
- values outside §5 (objects, arrays, dates, lone surrogates) and names outside §4 (including `log` and case-insensitive table collisions);
- a NULL primary-key value;
- declared referential actions (`ON DELETE …`, `ON UPDATE …`, PG-3) and expression defaults;
- `ALTER TABLE ADD COLUMN` with a default or any constraint (PG-5); dropping or renaming a constrained or indexed column, or any column of a table with a `CHECK`;
- dropping or renaming a table that takes part in a foreign key;
- encrypted stores (structured mode is plaintext-only).

Writers MUST emit canonical bytes (§3). A new database's first visible state MUST include the version 3 manifest. An empty initialization publishes the manifest alone. An atomic creation that also installs a journal or checkpoint, including a migration, publishes those files and the manifest together. A writer that cannot publish them atomically MUST refuse that combined creation. Writers may remove the manifest only as part of removing the entire database in one lifecycle operation.

## 15. SQL, schema and constraint parity boundaries

Each boundary is a place where SQL-mode behavior, the engine and the structured contract differ or need a decision. #35–#38 MUST test against these statements rather than against assumptions.

| # | Boundary | SQL journal behavior | Structured contract |
| --- | --- | --- | --- |
| PG-1 | Replay semantics | re-executes statements; effects depend on the replaying engine | applies recorded effects; never derives any |
| PG-2 | Nondeterministic SQL on the legacy non-revision-aware path (`NOW()`, `RANDOM()`) | replay re-evaluates them, so a reopened database can differ from the session that wrote it | such writes are refused (§14). Parity tests MUST NOT include them. |
| PG-3 | `ON DELETE/UPDATE CASCADE` and other referential actions | AlaSQL parses and silently discards them; deleting a referenced parent is not even refused | refused before publication; the format represents effects, never actions (example `08`) |
| PG-4 | Foreign keys | checked by the engine on child insert/update only | recorded as metadata; readers do not enforce; writers keep engine behavior |
| PG-5 | `ALTER TABLE ADD COLUMN … DEFAULT` | AlaSQL ignores the default for existing and later rows | refused; `addColumn` has no default or constraints |
| PG-6 | NULL vs absent | AlaSQL stores some NULLs as missing properties, so `SELECT *` omits them | one NULL in logical state; result-shape parity for NULL columns is a #36 verification item |
| PG-7 | `-0`, ±∞, NaN | journal replay reproduces them; the visible snapshot writes `0` or `null` | preserved exactly with `$float` tags |
| PG-8 | Numbers and types | binary64; literals past 2^53 rounded at parse; types not enforced | the same domain; types advisory (§5) |
| PG-9 | Key and unique equality | AlaSQL's string-joined index keys (collisions in §7); one NULL key allowed; NULLs collide in `UNIQUE` | value-equality identities; NULL keys refused; the GitDB materializer rejects engine collisions |
| PG-10 | Transaction numbering | one sequence and one segment per write call | the same sequence numbers; one segment per transaction |
| PG-11 | Unordered results | insertion order of the replaying engine | replay preserves physical order, but order is not logical state; tests MUST use `ORDER BY` for parity |
| PG-12 | NULL in a restored or `STRING` column (pre-existing defect) | observed at 6f33cf2 through `LocalPlaintextStore`: `INSERT INTO t VALUES ('1', NULL, NULL)` into `(id STRING, a STRING, n INT)` commits the batch, then throws a `ZodError` from `snapshotFromDatabase` (AlaSQL stored the `STRING` NULL as `undefined`); later writes fail their compare-and-swap and reopening fails. Restoring a visible snapshot that holds a NULL fails the same way, because restore declares every column `STRING`. Other store paths were not characterized here | out of #34 scope (runtime unchanged); structured capture MUST NOT inherit it, and SQL-mode parity fixtures avoid NULL until it is fixed |
| PG-13 | Statement atomicity | AlaSQL leaves earlier rows of a failed multi-row `INSERT` in place; the transaction is discarded or poisoned, so nothing partial is published | same: a failed statement publishes nothing |
| PG-14 | Compacted history | a revision-aware open cannot replay a compacted SQL journal (the visible snapshot has no schema) | checkpoints carry full typed state, so compacted structured databases replay |
| PG-15 | Encryption | encrypted stores keep SQL journals | structured mode is plaintext-only |

## 16. Versioning and compatibility

- `formatVersion` is one integer for the journal family: manifest `journal.formatVersion`, every envelope and every checkpoint document. Any change to structure, operations or semantics, including additions, increments it; version 1 has no extension points and forbids unknown members.
- A reader MUST refuse any version it does not implement completely (`unsupportedVersion`) and every unknown operation or member. It never skips, ignores or partially applies.
- A database has exactly one format version. Moving to a newer version is an explicit migration that writes a new checkpoint (§18); writers MUST NOT append a newer-version envelope to an older database.
- Manifest `version: 3` is reserved for the structured family; SQL-journal databases keep `version` 1 or 2 and their exact current formats and behavior. Nothing in this specification changes any SQL-mode reader or writer.

## 17. Isolation from SQL journal readers

`tests/structured-journal-legacy-readers.test.ts` builds candidate layouts from example `03-delete.json` and opens each with every pre-Phase-5 reader at 6f33cf2, using temporary directories and local bare remotes only. Each reader then attempts one write when its open succeeds. Results:

| Layout | Local plaintext | Local encrypted | GitHub REST | Browser fetch | Native `sync` | Native local-first | Native remote-authoritative (`never`, `ifMissing`, `openExisting`) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **`v3`** (chosen): manifest version 3, segments `log/*.structured.json`, visible snapshot | refuses (`GitDbStorageError`), nothing written | opens empty; writes `manifest.enc` beside it¹ | refuses (`ZodError`) | refuses (`ZodError`) | refuses (`ZodError`) | refuses (`NativeGitLocalStateCorruptError`) | refuse (`GitDbDatabaseLayoutError`), nothing written |
| `v2Marker`: manifest version 2 plus a `journal` member, envelopes at `log/*.json`, current visible snapshot | **opens from the snapshot; its write succeeds and drops the marker** | as above¹ | **opens; write drops the marker** | refuses (`ZodError` replaying an envelope) | **opens; write drops the marker** | **opens; write drops the marker** | open from the snapshot; writes refused |
| `v2MarkerNoSnapshot` | refuses (`ZodError`) | as above¹ | refuses | refuses | refuses | refuses | refuse |
| `separatePrefix`: the `v3` files under `gitdb/structured-v1` | **opens empty and writes a new database at `gitdb/v1`** | as above¹ | **opens empty, writes** | enters its write path | **opens empty, writes** | **opens empty, commits locally** | `never`: opens empty without writing; **`ifMissing`: publishes an empty database**; `openExisting`: `GitDbDatabaseNotFoundError` |
| `manifestMissing`: `v3` without its manifest | **opens empty and writes a new manifest over the structured files** | as above¹ | **opens empty, writes** | enters its write path | **opens empty, writes** | refuses (`NativeGitLocalStateCorruptError`) | refuse (`GitDbDatabaseLayoutError`) |
| `manifestUnreadable`: truncated manifest | refuses | as above¹ | refuses (`SyntaxError`) | refuses | refuses | refuses | refuse |

¹ `LocalEncryptedStore` reads only `manifest.enc`, so it treats any plaintext database (SQL or structured) as absent and creates an encrypted database beside it. This is existing behavior for every plaintext database, not specific to structured journals, and no file format can prevent it.

Conclusions, which are requirements:

1. **Layout.** Structured databases use manifest `version: 3` at the configured prefix (§2, §10). Every plaintext SQL-journal reader (local, GitHub REST, browser, native in all three publication modes, lifecycle-aware opens) refuses it at open and writes nothing, so a SQL reader never treats structured storage as a valid SQL journal.
2. **Rejected alternatives.** A version 2 manifest with a marker is unsafe: zod strips unknown members, so SQL readers open the database from its visible snapshot and their next write silently drops the marker and appends SQL segments. A separate prefix is unsafe: readers at the default prefix see an empty database and initialize one.
3. **Never without a manifest.** Local plaintext, REST, browser and native `sync` readers treat a prefix without a manifest as empty and write a new manifest over existing files. The first visible publication of a structured database always includes its manifest (§14). Replacing the manifest is atomic, and removal is supported only with the entire database. Structured readers refuse a missing manifest beside structured data (M5).
4. **Separate refs for migration.** Migration targets a new ref (native Git) or a new root (local) by default (§18), so SQL clients of the source never see the target. Clients that must not touch a structured database should be pointed away from its ref and prefix; old encrypted clients cannot be protected by format design (¹).
5. **Reader-version requirements.** Reading or writing a structured database requires a GitDB release implementing this format version (#36/#37). Every release up to and including 6f33cf2 refuses it as shown. After #35, a store opened in default SQL mode MUST keep refusing manifest version 3 (the `v3` row stays a regression guard).

## 18. Migration and mixed history

Mixed SQL and structured history inside one database is **not supported**: a manifest has one journal format (M4, M5). Conversion is an explicit migration (#37) between databases:

- **Target and source.** Migration publishes the complete target database in one create-if-absent publication to a new ref (native Git) or a new root, preserving the source untouched; in-place conversion requires an explicit request and is never the default. Interrupted, repeated or conflicting migrations use the normal compare-and-swap and recovery guarantees: a partially built target is never published, and a target that already exists is a conflict, not something to overwrite.
- **SQL → structured, history-preserving** (`origin.history: "transactions"`): replay the source journal statement by statement through the GitDB engine with capture, one envelope per SQL sequence (span 1), keeping every sequence number. Every historical statement must be capturable (§14); otherwise migration fails before publication. The source's logical state is, by definition, what SQL replay produces (PG-2).
- **SQL → structured, checkpoint** (`origin.history: "checkpoint"`): a checkpoint at the source sequence and no envelopes; `origin.source` records the source format, revision, sequence and state digest. Per-statement history then remains only in the source.
- **Structured → SQL**: produce a SQL-journal database that reconstructs the logical state (DDL plus inserts), verified by replaying it through the SQL engine and comparing state digests. Its statements are state reconstruction, not historical intent; they MUST NOT be presented as the original statements, and per-transaction history remains in the structured source. Provenance is recorded outside the SQL manifest, whose format is unchanged.
- **Verification.** Every migration verifies the target's state digest against the source's before publication and records it in `origin.source.stateDigest`.
- **Format upgrades** (a future version 2) are structured → structured checkpoint migrations.

## 19. Baseline

Matched SQL-journal fixtures and metrics (journal bytes per transaction and per database, capture and replay time, peak memory and state digests for 100/10k/100k rows and 10/100/1,000 segments, and local-ack latency for 1/10/100 rows per transaction) are in [BASELINE.md](BASELINE.md), produced by `scripts/structured-journal/run-baseline.mjs`.
