"""Conformance tests for the independent structured-journal reader (#37).

    python3 -I -m unittest discover -s scripts/structured-journal/reader -p 'test_*.py' -v

Runs against the published fixtures (docs/structured-journal: examples,
invalid cases, digest vectors, JSON Schema) and synthetic databases built
here. When `dist/` is built (`corepack pnpm build`) and `node` is on PATH, it
also replays databases GitDB's own writer produces (write-native-fixtures.mjs,
local bare remotes only); set GITDB_READER_SKIP_NATIVE=1 to skip that.
"""

import copy
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.normpath(os.path.join(HERE, "..", "..", ".."))
SPEC = os.path.join(REPO, "docs", "structured-journal")
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.dirname(HERE))
import check_vectors  # noqa: E402
import gitdb_structured_reader as reader  # noqa: E402

sys.path[:2] = []


def load(path):
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


EXAMPLES = sorted(name for name in os.listdir(os.path.join(SPEC, "examples")) if name[:2].isdigit())
INVALID = load(os.path.join(SPEC, "examples", "invalid-cases.json"))["cases"]
SCHEMA = load(os.path.join(SPEC, "schema", "gitdb-structured-journal-v1.schema.json"))


def canonical_bytes(document):
    return check_vectors.canonical(document).encode("utf-8")


def sha(data):
    return hashlib.sha256(data).hexdigest()


# --------------------------------------------------------------------------
# Synthetic database builder (independent of the reader's replay)
# --------------------------------------------------------------------------

TS = "2026-11-30T00:00:00.000Z"


def schema(columns, primary_key=(), identity=None, uniques=(), checks=(), foreign_keys=()):
    cols = []
    for column in columns:
        if isinstance(column, str):
            column = {"name": column, "type": "STRING", "notNull": False}
        cols.append(column)
    return {
        "columns": cols,
        "primaryKey": list(primary_key),
        "uniques": [list(u) for u in uniques],
        "checks": list(checks),
        "foreignKeys": list(foreign_keys),
        "identity": identity,
    }


def envelope(sequence, operations, first=None, **extra):
    doc = {
        "format": reader.FORMAT,
        "formatVersion": 1,
        "kind": "transaction",
        "id": "%032x" % sequence,
        "firstSequence": sequence if first is None else first,
        "lastSequence": sequence,
        "committedAt": TS,
        "operations": operations,
    }
    doc.update(extra)
    return doc


def manifest(sequence, segments, checkpoint=None, origin=None):
    return {
        "version": 3,
        "sequence": sequence,
        "createdAt": TS,
        "updatedAt": TS,
        "logSegments": list(segments),
        "metadata": {"storageEngine": "gitdb"},
        "journal": {
            "format": reader.FORMAT,
            "formatVersion": 1,
            "checkpoint": checkpoint,
            "origin": origin or {"kind": "created"},
        },
    }


def history(*transactions):
    """Files of a checkpoint-free database: one envelope per list of operations."""
    files = {}
    segments = []
    for index, operations in enumerate(transactions, start=1):
        name = reader.segment_name(index)
        segments.append(name)
        files[reader.segment_path(name)] = canonical_bytes(envelope(index, operations))
    files[reader.MANIFEST_PATH] = canonical_bytes(manifest(len(transactions), segments))
    return files


def logical_table(name, table_schema, rows, indexes=(), identity_next=None):
    identity = None
    if table_schema["identity"] is not None:
        identity = dict(table_schema["identity"], next=identity_next)
    return {
        "name": name,
        "columns": table_schema["columns"],
        "primaryKey": table_schema["primaryKey"],
        "uniques": table_schema["uniques"],
        "checks": table_schema["checks"],
        "foreignKeys": table_schema["foreignKeys"],
        "identity": identity,
        "indexes": list(indexes),
        "rows": [dict(row) for row in rows],
    }


def checkpointed(tables, sequence, tail=(), page_size=2, tamper=None, bind="original"):
    """Files of a database whose checkpoint (at `sequence`) holds `tables`, plus `tail` envelopes.

    `tables`: dicts with name, schema, rows ([{rid?, row}]), indexes, identityNext, nextRid.
    The stateDigest is computed with check_vectors from the tables as given.
    `tamper(head, pages)` may edit the documents before they are stored. The
    manifest entry binds the head's bytes; its sequence and stateDigest are the
    original ones (`bind="original"`) or the tampered head's (`bind="head"`).
    """
    pages = {}
    head_tables = []
    state_tables = []
    for table in tables:
        names = []
        rows = table["rows"]
        for start in range(0, len(rows), page_size):
            page = {
                "format": reader.FORMAT,
                "formatVersion": 1,
                "kind": "checkpointPage",
                "rows": rows[start : start + page_size],
            }
            data = canonical_bytes(page)
            pages[sha(data)] = page
            names.append(sha(data))
        head_tables.append(
            {
                "name": table["name"],
                "schema": table["schema"],
                "indexes": table.get("indexes", []),
                "identityNext": table.get("identityNext"),
                "nextRid": table.get("nextRid"),
                "rowCount": table.get("rowCount", len(rows)),
                "pages": names,
            }
        )
        state_tables.append(
            logical_table(
                table["name"],
                table["schema"],
                [entry["row"] for entry in rows],
                table.get("indexes", []),
                table.get("identityNext"),
            )
        )
    state_digest = check_vectors.digest({"tables": state_tables})[1]
    head = {
        "format": reader.FORMAT,
        "formatVersion": 1,
        "kind": "checkpoint",
        "sequence": sequence,
        "stateDigest": state_digest,
        "tables": head_tables,
    }
    page_bytes = {name: canonical_bytes(page) for name, page in pages.items()}
    original = dict(sequence=head["sequence"], stateDigest=head["stateDigest"])
    if tamper is not None:
        tamper(head, page_bytes)
    head_bytes = canonical_bytes(head)
    files = {reader.CHECKPOINT_HEAD_PATH: head_bytes}
    for name, data in page_bytes.items():
        files[reader.page_path(name)] = data
    segments = []
    last = sequence
    for operations in tail:
        last += 1
        name = reader.segment_name(last)
        segments.append(name)
        files[reader.segment_path(name)] = canonical_bytes(envelope(last, operations))
    bound = original if bind == "original" else head
    entry = {"sequence": bound["sequence"], "digest": "sha256:" + sha(head_bytes), "stateDigest": bound["stateDigest"]}
    files[reader.MANIFEST_PATH] = canonical_bytes(manifest(last, segments, entry))
    return files


def read(files, history="tail"):
    return reader.read_database(reader.MemorySource(files), history=history)


class ReaderCase(unittest.TestCase):
    def refuses(self, category, files, history="tail", message=None):
        with self.assertRaises(reader.ReaderError) as caught:
            read(files, history)
        self.assertEqual(caught.exception.category, category, str(caught.exception))
        if message is not None:
            self.assertIn(message, str(caught.exception))
        return caught.exception

    def digest_both_ways(self, result):
        """The fast digest equals check_vectors' reference digest of the same state."""
        slow = check_vectors.digest(result._replay.logical_state())[1]
        self.assertEqual(result.state_digest, slow)
        self.assertEqual(result._replay.state_digest(slow=False), slow)


# --------------------------------------------------------------------------
# Published fixtures
# --------------------------------------------------------------------------


class PublishedFixtures(ReaderCase):
    def test_every_example_replays_to_its_documented_state(self):
        for name in EXAMPLES:
            with self.subTest(example=name):
                example = load(os.path.join(SPEC, "examples", name))
                result = reader.read_fixture(example["database"], history="full")
                self.assertEqual(result.state_digest, example["expected"]["stateDigest"])
                self.assertEqual(result.sequence, example["expected"]["sequence"])
                self.assertEqual(
                    check_vectors.canonical(result.logical_state()),
                    check_vectors.canonical(check_vectors.normalize(example["expected"]["state"])),
                )
                self.digest_both_ways(result)

    def test_every_invalid_case_reports_its_category(self):
        self.assertEqual(len(INVALID), 29)
        for case in INVALID:
            with self.subTest(case=case["name"]):
                with self.assertRaises(reader.ReaderError) as caught:
                    reader.read_fixture(case["database"])
                self.assertEqual(caught.exception.category, case["expectedError"], str(caught.exception))

    def test_examples_and_invalid_cases_read_the_same_from_a_directory(self):
        root = tempfile.mkdtemp(prefix="gitdb-reader-")
        try:
            for name in EXAMPLES:
                example = load(os.path.join(SPEC, "examples", name))
                target = os.path.join(root, name)
                for path, data in reader.fixture_files(example["database"]).items():
                    full = os.path.join(target, *path.split("/"))
                    os.makedirs(os.path.dirname(full), exist_ok=True)
                    with open(full, "wb") as handle:
                        handle.write(data)
                # Visible snapshot files beside the journal are not part of replay.
                with open(os.path.join(target, "snapshot.json"), "wb") as handle:
                    handle.write(b"{}")
                result = reader.read_database(reader.DirectorySource(target))
                self.assertEqual(result.state_digest, example["expected"]["stateDigest"], name)
                self.assertEqual(result.stats["bytesRead"], sum(
                    len(data) for path, data in reader.fixture_files(example["database"]).items()
                ), name)
            for case in INVALID:
                target = os.path.join(root, "invalid-" + case["name"])
                for path, data in reader.fixture_files(case["database"]).items():
                    full = os.path.join(target, *path.split("/"))
                    os.makedirs(os.path.dirname(full), exist_ok=True)
                    with open(full, "wb") as handle:
                        handle.write(data)
                with self.assertRaises(reader.ReaderError) as caught:
                    reader.read_database(reader.DirectorySource(target))
                self.assertEqual(caught.exception.category, case["expectedError"], case["name"])
        finally:
            shutil.rmtree(root)

    def test_digest_vectors(self):
        vectors = load(os.path.join(SPEC, "vectors", "state-digests.json"))["vectors"]
        for vector in vectors:
            with self.subTest(vector=vector["name"]):
                text, value = check_vectors.digest(vector["state"])
                self.assertEqual(text, vector["canonical"])
                self.assertEqual(value, vector["digest"])

    def test_conformance_command(self):
        script = os.path.join(HERE, "gitdb_structured_reader.py")
        done = subprocess.run([sys.executable, "-I", script, "conformance"], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertIn("ok: 11 examples, 29 invalid cases", done.stdout)

    def test_stored_documents_are_canonical_when_parsed_from_their_bytes(self):
        for name in EXAMPLES:
            example = load(os.path.join(SPEC, "examples", name))
            for path, data in reader.fixture_files(example["database"]).items():
                value = reader.parse_document(data, path)
                self.assertEqual(canonical_bytes(value), data)


# --------------------------------------------------------------------------
# Canonical bytes and exact binary64
# --------------------------------------------------------------------------


def wrap_value(text):
    """Bytes of an insert envelope whose cell is the literal JSON `text`."""
    return (
        '{"committedAt":"%s","firstSequence":2,"format":"gitdb.structured-journal","formatVersion":1,'
        '"id":"00000000000000000000000000000002","kind":"transaction","lastSequence":2,'
        '"operations":[{"op":"insert","row":{"k":"a","v":%s},"table":"t"}]}' % (TS, text)
    ).encode("utf-8")


def value_db(text):
    files = history([{"op": "createTable", "table": "t", "schema": schema(["k", "v"], ["k"])}], [])
    files[reader.segment_path(reader.segment_name(2))] = wrap_value(text)
    return files


class CanonicalBytes(ReaderCase):
    def test_shortest_ecmascript_numbers_are_canonical(self):
        cases = {
            "0": 0,
            "100": 100,
            "-5": -5,
            "0.1": 0.1,
            "1e+21": 1e21,
            "1e-7": 1e-7,
            "0.000001": 1e-6,
            "0.00001": 1e-5,
            "5e-324": 5e-324,
            "1.7976931348623157e+308": 1.7976931348623157e308,
            "9007199254740992": 9007199254740992,
            "9007199254740994": 9007199254740994,
            "1000000000000000100": 1000000000000000128,
            "123456789012345680000": int(float("123456789012345680000")),
            "1.5e+300": 1.5e300,
            "-2.5e-8": -2.5e-8,
        }
        for text, expected in cases.items():
            with self.subTest(number=text):
                result = read(value_db(text))
                (_, row), = result.tables["t"].rows()
                self.assertEqual(row["v"], expected)
                self.assertEqual(check_vectors.es_number(row["v"]), text)
                self.digest_both_ways(result)

    def test_other_number_spellings_are_not_canonical(self):
        for text in ("1.0", "1e3", "1E+21", "1e21", "0.10", "1000000000000000000000", "9007199254740993",
                     "1e-07", "+1", "01", "5e-325", "4.9406564584124654e-324", "100e-2", "2.50"):
            with self.subTest(number=text):
                category = "malformed" if text in ("+1", "01") else "nonCanonical"
                self.refuses(category, value_db(text))

    def test_values_outside_binary64_are_malformed(self):
        for text in ("-0", "-0.0", "-0e0", "1e400", "-1e400", "NaN", "Infinity", "-Infinity"):
            with self.subTest(number=text):
                self.refuses("malformed", value_db(text))

    def test_strings_use_minimal_ecmascript_escapes(self):
        accepted = ['"\\""', '"\\\\"', '"\\b\\f\\n\\r\\t"', '"\\u0000\\u001f"', '"\x7f"', '"\u2028\u2029"',
                    '"\u00e9"', '"e\u0301"', '"\U0001F600"', '"\ue000\uffff"', '"/"', '""']
        for text in accepted:
            with self.subTest(string=text):
                result = read(value_db(text))
                (_, row), = result.tables["t"].rows()
                self.assertEqual(json.dumps(row["v"], ensure_ascii=False), text)
                self.digest_both_ways(result)
        rejected = ['"\\u00e9"', '"\\u001F"', '"\\/"', '"\\ud83d\\ude00"', '"\\u007f"', '"\\u2028"', '"\x01"']
        for text in rejected:
            with self.subTest(string=text):
                self.refuses("malformed" if text == '"\x01"' else "nonCanonical", value_db(text))

    def test_lone_surrogates_and_invalid_utf8_are_malformed(self):
        self.refuses("malformed", value_db('"\\ud800"'))
        self.refuses("malformed", value_db('"\\udc00x"'))
        files = value_db('"x"')
        path = reader.segment_path(reader.segment_name(2))
        files[path] = files[path].replace(b'"x"', b'"\xff"')
        self.refuses("malformed", files)
        files[path] = files[path].replace(b'"\xff"', b'"\xed\xa0\x80"')  # UTF-8-encoded surrogate
        self.refuses("malformed", files)

    def test_whitespace_bom_order_and_duplicates_are_not_canonical(self):
        base = value_db('"x"')
        path = reader.segment_path(reader.segment_name(2))
        data = base[path]
        variants = {
            "trailing newline": data + b"\n",
            "leading space": b" " + data,
            "inner space": data.replace(b'"op":"insert"', b'"op": "insert"'),
            "member order": data.replace(b'{"op":"insert","row":{"k":"a","v":"x"},"table":"t"}',
                                         b'{"row":{"k":"a","v":"x"},"op":"insert","table":"t"}'),
            "duplicate member": data.replace(b'"table":"t"}', b'"table":"t","table":"t"}'),
            "duplicate other value": data.replace(b'"table":"t"}', b'"table":"u","table":"t"}'),
        }
        for label, variant in variants.items():
            with self.subTest(variant=label):
                files = dict(base)
                files[path] = variant
                self.refuses("nonCanonical", files)

    def test_byte_order_mark_and_deep_nesting_are_not_json(self):
        base = value_db('"x"')
        path = reader.segment_path(reader.segment_name(2))
        self.refuses("malformed", dict(base, **{path: b"\xef\xbb\xbf" + base[path]}))
        self.refuses("malformed", value_db("[" * 10000 + "]" * 10000))

    def test_member_names_sort_by_utf16_code_units(self):
        # U+E000 sorts before U+1F600 in code points but after it in UTF-16
        # (surrogates D83D DE00 < E000). Parsing alone, with no shape check.
        good = '{"\U0001F600":1,"\ue000":2}'.encode("utf-8")
        bad = '{"\ue000":2,"\U0001F600":1}'.encode("utf-8")
        self.assertEqual(reader.parse_document(good, "doc"), {"\U0001F600": 1, "\ue000": 2})
        with self.assertRaises(reader.ReaderError) as caught:
            reader.parse_document(bad, "doc")
        self.assertEqual(caught.exception.category, "nonCanonical")

    def test_not_json_or_not_an_object_is_malformed(self):
        for data in (b"", b"[]", b'"x"', b"{", b"null", b"{}x", b"{'a':1}"):
            with self.subTest(data=data):
                with self.assertRaises(reader.ReaderError) as caught:
                    reader.parse_document(data, "doc")
                self.assertEqual(caught.exception.category, "malformed")

    def test_number_hooks_agree_with_the_reference_canonicalizer(self):
        # Exhaustive-ish: powers, halves and neighbours across the binary64 range.
        values = [0.0, 5e-324, 2.2250738585072014e-308, 1.7976931348623157e308]
        for exponent in range(-30, 30):
            for mantissa in (1, 1.5, 3, 7.25, 123456789, 0.1):
                values.append(mantissa * 10.0 ** exponent)
                values.append(-mantissa * 2.0 ** exponent)
        for x in values:
            text = check_vectors.es_number(x)
            parsed = reader.parse_document(('{"a":%s}' % text).encode(), "doc")
            self.assertEqual(float(parsed["a"]), x, text)
            self.assertEqual(check_vectors.canonical(parsed), '{"a":%s}' % text)


# --------------------------------------------------------------------------
# Values, equality and identity
# --------------------------------------------------------------------------

FLOATS = {"-0": {"$float": "-0"}, "inf": {"$float": "Infinity"}, "-inf": {"$float": "-Infinity"}, "nan": {"$float": "NaN"}}


class ValuesAndIdentity(ReaderCase):
    def table(self, name, columns, key=()):
        return {"op": "createTable", "table": name, "schema": schema(columns, key)}

    def test_value_equality_is_exact_and_untyped_columns_keep_json_types(self):
        keys = [1, "1", True, 0, FLOATS["-0"], FLOATS["nan"], FLOATS["inf"], FLOATS["-inf"], 1.5, "", "\u00e9", "e\u0301", False]
        ops = [self.table("t", ["k", "v"], ["k"])]
        ops += [{"op": "insert", "table": "t", "row": {"k": key, "v": index}} for index, key in enumerate(keys)]
        result = read(history(ops))
        self.assertEqual(result.tables["t"].row_count(), len(keys))
        self.digest_both_ways(result)
        # Each identity is addressable by exactly its own value: NaN equals itself, -0 is not 0.
        deletes = [{"op": "delete", "table": "t", "key": [key], "before": {"k": key, "v": index}}
                   for index, key in enumerate(keys)]
        result = read(history(ops, deletes))
        self.assertEqual(result.tables["t"].row_count(), 0)

    def test_equal_looking_values_do_not_match_before_images(self):
        ops = [self.table("t", ["k", "v"], ["k"]), {"op": "insert", "table": "t", "row": {"k": "a", "v": 1}}]
        for wrong in ("1", True, 1.5, FLOATS["nan"], None, {"$float": "-0"}):
            with self.subTest(before=wrong):
                update = {"op": "update", "table": "t", "key": ["a"], "before": {"v": wrong}, "after": {"v": 2}}
                self.refuses("integrity", history(ops, [update]))
        zero = [self.table("z", ["k", "v"], ["k"]), {"op": "insert", "table": "z", "row": {"k": "a", "v": 0}}]
        update = {"op": "update", "table": "z", "key": ["a"], "before": {"v": FLOATS["-0"]}, "after": {"v": 1}}
        self.refuses("integrity", history(zero, [update]))
        same = {"op": "update", "table": "z", "key": ["a"], "before": {"v": 0}, "after": {"v": FLOATS["-0"]}}
        result = read(history(zero, [same]))
        (_, row), = result.tables["z"].rows()
        self.assertEqual(row["v"], FLOATS["-0"])
        noop = {"op": "update", "table": "z", "key": ["a"], "before": {"v": 0}, "after": {"v": 0}}
        self.refuses("integrity", history(zero, [noop]), message="changes nothing")

    def test_nan_to_nan_is_no_change_and_minus_zero_differs_from_zero(self):
        ops = [self.table("t", ["k", "v"], ["k"]), {"op": "insert", "table": "t", "row": {"k": "a", "v": FLOATS["nan"]}}]
        noop = {"op": "update", "table": "t", "key": ["a"], "before": {"v": FLOATS["nan"]}, "after": {"v": FLOATS["nan"]}}
        self.refuses("integrity", history(ops, [noop]), message="changes nothing")

    def test_keys_that_collide_in_string_joined_indexes_stay_distinct(self):
        ops = [self.table("pair", ["a", "b"], ["a", "b"])]
        ops.append({"op": "insert", "table": "pair", "row": {"a": "x`", "b": "y"}})
        ops.append({"op": "insert", "table": "pair", "row": {"a": "x", "b": "`y"}})
        ops.append({"op": "insert", "table": "pair", "row": {"a": 1, "b": "y"}})
        ops.append({"op": "insert", "table": "pair", "row": {"a": "1", "b": "y"}})
        result = read(history(ops))
        self.assertEqual(result.tables["pair"].row_count(), 4)
        duplicate = {"op": "insert", "table": "pair", "row": {"a": "x", "b": "`y"}}
        self.refuses("integrity", history(ops, [duplicate]), message="duplicate key")

    def test_unicode_is_not_normalized(self):
        ops = [self.table("u", ["k"], ["k"])]
        for text in ("\u00e9", "e\u0301", "\ufb01", "fi", "\U0001F600", "\ud7ff", "\ue000", "\u00c5", "A\u030a", "\u212b"):
            ops.append({"op": "insert", "table": "u", "row": {"k": text}})
        result = read(history(ops))
        self.assertEqual(result.tables["u"].row_count(), 10)
        self.digest_both_ways(result)
        # Rows sort by UTF-8 bytes of their canonical serialization (astral after U+E000).
        rows = result.logical_state()["tables"][0]["rows"]
        encoded = [check_vectors.canonical(row).encode("utf-8") for row in rows]
        self.assertEqual(encoded, sorted(encoded))

    def test_key_changes(self):
        ops = [self.table("t", ["k", "v"], ["k"])]
        ops += [{"op": "insert", "table": "t", "row": {"k": k, "v": k}} for k in (1, 2, 3)]
        move = {"op": "update", "table": "t", "key": [3], "before": {"k": 3}, "after": {"k": 4}}
        result = read(history(ops, [move, {"op": "delete", "table": "t", "key": [4], "before": {"k": 4, "v": 3}}]))
        self.assertEqual(sorted(row["k"] for _, row in result.tables["t"].rows()), [1, 2])
        collide = {"op": "update", "table": "t", "key": [1], "before": {"k": 1}, "after": {"k": 2}}
        self.refuses("integrity", history(ops, [collide]), message="collides")
        to_null = {"op": "update", "table": "t", "key": [1], "before": {"k": 1}, "after": {"k": None}}
        self.refuses("integrity", history(ops, [to_null]))
        stale = {"op": "update", "table": "t", "key": [3], "before": {"k": 3}, "after": {"k": 4}}
        self.refuses("integrity", history(ops, [move, stale]), message="no row")
        # Physical order is kept by a key change (update in place).
        result = read(history(ops, [{"op": "update", "table": "t", "key": [1], "before": {"k": 1}, "after": {"k": 9}}]))
        self.assertEqual([row["k"] for _, row in result.tables["t"].rows()], [9, 2, 3])

    def test_keyless_identity_by_rid(self):
        ops = [self.table("bag", ["w"])]
        ops += [{"op": "insert", "table": "bag", "rid": rid, "row": {"w": "same"}} for rid in (1, 2, 3)]
        delete_two = {"op": "delete", "table": "bag", "rid": 2, "before": {"w": "same"}}
        result = read(history(ops, [delete_two, {"op": "insert", "table": "bag", "rid": 7, "row": {"w": "same"}}]))
        self.assertEqual([rid for rid, _ in result.tables["bag"].rows()], [1, 3, 7])
        self.assertEqual(result.tables["bag"].next_rid, 8)
        state = result.logical_state()["tables"][0]
        self.assertEqual(state["rows"], [["same"], ["same"], ["same"]])
        self.assertNotIn("nextRid", check_vectors.canonical(result.logical_state()))
        # Rids never go back, even to a deleted one.
        self.refuses("integrity", history(ops, [delete_two, {"op": "insert", "table": "bag", "rid": 2, "row": {"w": "x"}}]))
        self.refuses("integrity", history(ops, [{"op": "insert", "table": "bag", "rid": 3, "row": {"w": "x"}}]))
        self.refuses("integrity", history(ops, [{"op": "insert", "table": "bag", "row": {"w": "x"}}]), message="need a rid")
        self.refuses("integrity", history(ops, [{"op": "delete", "table": "bag", "key": ["same"], "before": {"w": "same"}}]))
        self.refuses("integrity", history(ops, [{"op": "delete", "table": "bag", "rid": 9, "before": {"w": "same"}}]))

    def test_recreated_keyless_table_starts_its_own_rids(self):
        ops = [self.table("bag", ["w"]), {"op": "insert", "table": "bag", "rid": 5, "row": {"w": "a"}}]
        recreate = [{"op": "dropTable", "table": "bag", "rowCount": 1}, self.table("bag", ["w"]),
                    {"op": "insert", "table": "bag", "rid": 1, "row": {"w": "b"}}]
        result = read(history(ops, recreate))
        self.assertEqual([rid for rid, _ in result.tables["bag"].rows()], [1])

    def test_rows_hold_exactly_their_columns_and_not_null_holds(self):
        create = {"op": "createTable", "table": "t", "schema": schema(
            [{"name": "k", "type": "INT", "notNull": False}, {"name": "n", "type": "STRING", "notNull": True}], ["k"])}
        self.refuses("integrity", history([create, {"op": "insert", "table": "t", "row": {"k": 1}}]))
        self.refuses("integrity", history([create, {"op": "insert", "table": "t", "row": {"k": 1, "n": "a", "x": 1}}]))
        self.refuses("integrity", history([create, {"op": "insert", "table": "t", "row": {"k": 1, "n": None}}]))
        self.refuses("integrity", history([create, {"op": "insert", "table": "t", "row": {"k": None, "n": "a"}}]))
        ok = [create, {"op": "insert", "table": "t", "row": {"k": 1, "n": "a"}}]
        self.refuses("integrity", history(ok, [{"op": "update", "table": "t", "key": [1], "before": {"n": "a"}, "after": {"n": None}}]))
        self.refuses("integrity", history(ok, [{"op": "update", "table": "t", "key": [1], "before": {"n": "a"}, "after": {"x": "b"}}]))
        self.refuses("integrity", history(ok, [{"op": "delete", "table": "t", "key": [1], "before": {"k": 1}}]))
        self.refuses("integrity", history(ok, [{"op": "delete", "table": "t", "key": [1, 2], "before": {"k": 1, "n": "a"}}]))
        self.refuses("integrity", history(ok, [{"op": "insert", "table": "nope", "row": {"k": 1}}]))
        # Declared types are advisory: values keep their JSON type.
        loose = read(history(ok, [{"op": "insert", "table": "t", "row": {"k": "2", "n": 12}}]))
        self.assertEqual(sorted(json.dumps(row["k"]) for _, row in loose.tables["t"].rows()), ['"2"', "1"])

    def test_defaults_checks_and_foreign_keys_are_never_evaluated(self):
        parent = {"op": "createTable", "table": "p", "schema": schema(["id"], ["id"])}
        child = {"op": "createTable", "table": "c", "schema": schema(
            ["id", "p", {"name": "n", "type": "INT", "notNull": False, "default": 7}], ["id"],
            checks=["n >= 0"], foreign_keys=[{"columns": ["p"], "references": {"table": "p", "columns": ["id"]}}])}
        # A dangling reference and a value that fails the CHECK replay as recorded.
        result = read(history([parent, child, {"op": "insert", "table": "c", "row": {"id": "x", "p": "missing", "n": -1}}]))
        (_, row), = result.tables["c"].rows()
        self.assertEqual(row, {"id": "x", "p": "missing", "n": -1})


# --------------------------------------------------------------------------
# Schema operations
# --------------------------------------------------------------------------


class SchemaOperations(ReaderCase):
    def test_table_names(self):
        create = lambda name: {"op": "createTable", "table": name, "schema": schema(["a"])}  # noqa: E731
        for name in ("log", "LOG", "Log"):
            self.refuses("integrity", history([create(name)]), message="reserved")
        self.refuses("integrity", history([create("Items"), create("items")]), message="ignoring ASCII case")
        self.refuses("integrity", history([create("t"), create("t")]))
        result = read(history([create("logs"), create("_log")]))
        self.assertEqual(sorted(result.tables), ["_log", "logs"])
        self.refuses("integrity", history([create("a"), create("b"), {"op": "renameTable", "table": "a", "to": "B"}]))
        self.refuses("integrity", history([create("a"), {"op": "renameTable", "table": "a", "to": "log"}]))

    def test_create_table_preconditions(self):
        bad = [
            schema(["a", "a"]),
            schema(["a"], ["b"]),
            schema(["a"], ["a", "a"]),
            schema(["a"], uniques=[["b"]]),
            schema(["a"], identity={"column": "b", "seed": 1, "step": 1}),
            schema(["a"], foreign_keys=[{"columns": ["b"], "references": {"table": "x", "columns": ["y"]}}]),
            schema(["a"], foreign_keys=[{"columns": ["a"], "references": {"table": "x", "columns": ["y", "z"]}}]),
        ]
        for table_schema in bad:
            with self.subTest(schema=table_schema):
                self.refuses("integrity", history([{"op": "createTable", "table": "t", "schema": table_schema}]))

    def test_identity_counters(self):
        create = {"op": "createTable", "table": "t", "schema": schema(
            [{"name": "n", "type": "INT", "notNull": False}, "s"], ["n"], identity={"column": "n", "seed": 10, "step": 5})}
        result = read(history([create]))
        self.assertEqual(result.tables["t"].identity_next, 10)
        result = read(history([create, {"op": "insert", "table": "t", "row": {"n": 100, "s": "x"}},
                               {"op": "setIdentity", "table": "t", "column": "n", "next": 105}]))
        identity = result.logical_state()["tables"][0]["identity"]
        self.assertEqual(identity, {"column": "n", "next": 105, "seed": 10, "step": 5})
        self.refuses("integrity", history([create, {"op": "setIdentity", "table": "t", "column": "s", "next": 1}]))
        plain = {"op": "createTable", "table": "p", "schema": schema(["a"])}
        self.refuses("integrity", history([plain, {"op": "setIdentity", "table": "p", "column": "a", "next": 1}]))

    def test_drop_table(self):
        parent = {"op": "createTable", "table": "p", "schema": schema(["id"], ["id"])}
        child = {"op": "createTable", "table": "c", "schema": schema(
            ["id", "p"], ["id"], foreign_keys=[{"columns": ["p"], "references": {"table": "p", "columns": ["id"]}}])}
        self.refuses("integrity", history([parent, child, {"op": "dropTable", "table": "p", "rowCount": 0}]), message="referenced")
        result = read(history([parent, child, {"op": "dropTable", "table": "c", "rowCount": 0},
                               {"op": "dropTable", "table": "p", "rowCount": 0}]))
        self.assertEqual(result.tables, {})
        selfref = {"op": "createTable", "table": "s", "schema": schema(
            ["id", "up"], ["id"], foreign_keys=[{"columns": ["up"], "references": {"table": "s", "columns": ["id"]}}])}
        self.assertEqual(read(history([selfref, {"op": "dropTable", "table": "s", "rowCount": 0}])).tables, {})
        self.refuses("integrity", history([parent, {"op": "insert", "table": "p", "row": {"id": "a"}},
                                           {"op": "dropTable", "table": "p", "rowCount": 0}]))

    def test_columns(self):
        create = {"op": "createTable", "table": "t", "schema": schema(["k", "a", "b"], ["k"])}
        rows = [create, {"op": "insert", "table": "t", "row": {"k": "1", "a": "x", "b": "y"}}]
        added = read(history(rows, [{"op": "addColumn", "table": "t", "column": {"name": "c", "type": None, "notNull": False}}]))
        (_, row), = added.tables["t"].rows()
        self.assertEqual(row, {"k": "1", "a": "x", "b": "y", "c": None})
        self.refuses("integrity", history(rows, [{"op": "addColumn", "table": "t", "column": {"name": "a", "type": None, "notNull": False}}]))
        dropped = read(history(rows, [{"op": "dropColumn", "table": "t", "column": "a"}]))
        self.assertEqual(dropped.tables["t"].column_names, ["k", "b"])
        (_, row), = dropped.tables["t"].rows()
        self.assertEqual(row, {"k": "1", "b": "y"})
        renamed = read(history(rows, [{"op": "renameColumn", "table": "t", "column": "a", "to": "z"}]))
        self.assertEqual(renamed.tables["t"].column_names, ["k", "z", "b"])
        (_, row), = renamed.tables["t"].rows()
        self.assertEqual(row, {"k": "1", "z": "x", "b": "y"})
        for op in (
            {"op": "dropColumn", "table": "t", "column": "k"},
            {"op": "dropColumn", "table": "t", "column": "nope"},
            {"op": "renameColumn", "table": "t", "column": "k", "to": "q"},
            {"op": "renameColumn", "table": "t", "column": "a", "to": "b"},
        ):
            with self.subTest(op=op):
                self.refuses("integrity", history(rows, [op]))
        indexed = rows + [{"op": "createIndex", "table": "t", "index": {"name": "ia", "columns": ["a"], "unique": False}}]
        self.refuses("integrity", history(indexed, [{"op": "dropColumn", "table": "t", "column": "a"}]))
        self.refuses("integrity", history(indexed, [{"op": "renameColumn", "table": "t", "column": "a", "to": "z"}]))
        checked = {"op": "createTable", "table": "t", "schema": schema(["k", "a"], ["k"], checks=["a <> ''"])}
        self.refuses("integrity", history([checked, {"op": "dropColumn", "table": "t", "column": "a"}]))
        only = {"op": "createTable", "table": "o", "schema": schema(["a"])}
        self.refuses("integrity", history([only, {"op": "dropColumn", "table": "o", "column": "a"}]), message="at least one")
        parent = {"op": "createTable", "table": "p", "schema": schema(["id", "x"], ["id"])}
        child = {"op": "createTable", "table": "c", "schema": schema(
            ["id", "p"], ["id"], foreign_keys=[{"columns": ["p"], "references": {"table": "p", "columns": ["x"]}}])}
        self.refuses("integrity", history([parent, child, {"op": "dropColumn", "table": "p", "column": "x"}]))

    def test_indexes(self):
        create = {"op": "createTable", "table": "t", "schema": schema(["a", "b"])}
        index = {"op": "createIndex", "table": "t", "index": {"name": "i", "columns": ["b", "a"], "unique": True}}
        result = read(history([create, index]))
        self.assertEqual(result.logical_state()["tables"][0]["indexes"], [{"columns": ["b", "a"], "name": "i", "unique": True}])
        self.refuses("integrity", history([create, index, index]))
        self.refuses("integrity", history([create, {"op": "createIndex", "table": "t", "index": {"name": "j", "columns": ["z"], "unique": False}}]))
        self.assertEqual(read(history([create, index, {"op": "dropIndex", "table": "t", "index": "i"}])).tables["t"].indexes, {})
        self.refuses("integrity", history([create, {"op": "dropIndex", "table": "t", "index": "i"}]))
        # Uniqueness of non-key columns is not enforced by a reader (PG-9).
        dup = [{"op": "insert", "table": "t", "rid": r, "row": {"a": 1, "b": 1}} for r in (1, 2)]
        self.assertEqual(read(history([create, index], dup)).tables["t"].row_count(), 2)

    def test_rename_table(self):
        a = {"op": "createTable", "table": "a", "schema": schema(["x"], ["x"])}
        result = read(history([a, {"op": "insert", "table": "a", "row": {"x": "1"}}, {"op": "renameTable", "table": "a", "to": "b"}]))
        self.assertEqual(list(result.tables), ["b"])
        self.assertEqual(result.logical_state()["tables"][0]["name"], "b")
        fk = {"op": "createTable", "table": "c", "schema": schema(
            ["x"], foreign_keys=[{"columns": ["x"], "references": {"table": "a", "columns": ["x"]}}])}
        self.refuses("integrity", history([a, fk, {"op": "renameTable", "table": "a", "to": "b"}]))
        self.refuses("integrity", history([a, fk, {"op": "renameTable", "table": "c", "to": "d"}]))
        self.refuses("integrity", history([a, {"op": "renameTable", "table": "a", "to": "a"}]))


# --------------------------------------------------------------------------
# Malformed, unknown and unsupported input
# --------------------------------------------------------------------------


class MalformedInput(ReaderCase):
    def base(self):
        return history(
            [{"op": "createTable", "table": "t", "schema": schema(["k", "v"], ["k"])}],
            [{"op": "insert", "table": "t", "row": {"k": "a", "v": 1}}],
        )

    def with_envelope(self, edit, index=2):
        files = self.base()
        path = reader.segment_path(reader.segment_name(index))
        document = json.loads(files[path])
        edit(document)
        files[path] = canonical_bytes(document)
        return files

    def with_manifest(self, edit):
        files = self.base()
        document = json.loads(files[reader.MANIFEST_PATH])
        edit(document)
        files[reader.MANIFEST_PATH] = canonical_bytes(document)
        return files

    def test_unknown_members_anywhere_are_malformed(self):
        edits = [
            lambda d: d.update(extra=1),
            lambda d: d["operations"][0].update(extra=1),
            lambda d: d.update(group={"id": "0" * 32, "extra": 1}),
        ]
        for edit in edits:
            self.refuses("malformed", self.with_envelope(edit))
        self.refuses("malformed", self.with_envelope(lambda d: d["operations"][0]["schema"].update(extra=[]), 1))
        self.refuses("malformed", self.with_envelope(lambda d: d["operations"][0]["schema"]["columns"][0].update(extra=1), 1))
        for edit in (lambda d: d.update(extra=1), lambda d: d["journal"].update(extra=1), lambda d: d["metadata"].update(x=1)):
            self.refuses("malformed", self.with_manifest(edit))

    def test_operation_names(self):
        for op in ("upsert", "Insert", "truncate", "", 1, None):
            with self.subTest(op=op):
                self.refuses("unknownOperation", self.with_envelope(lambda d: d["operations"][0].update(op=op)))
        self.refuses("malformed", self.with_envelope(lambda d: d["operations"].append(["insert"])))
        self.refuses("malformed", self.with_envelope(lambda d: d.update(operations={})))

    def test_versions_and_kinds(self):
        self.refuses("unsupportedVersion", self.with_envelope(lambda d: d.update(formatVersion=2)))
        self.refuses("unsupportedVersion", self.with_envelope(lambda d: d.update(formatVersion=0)))
        self.refuses("malformed", self.with_envelope(lambda d: d.update(formatVersion="1")))
        self.refuses("malformed", self.with_envelope(lambda d: d.update(kind="checkpoint")))
        self.refuses("malformed", self.with_envelope(lambda d: d.update(format="gitdb.sql-journal")))
        for version in (1, 2, 4):
            self.refuses("unsupportedVersion", self.with_manifest(lambda d: d.update(version=version)))
        self.refuses("malformed", self.with_manifest(lambda d: d.pop("version")))
        self.refuses("unsupportedVersion", self.with_manifest(lambda d: d["journal"].update(formatVersion=2)))
        self.refuses("malformed", self.with_manifest(lambda d: d["journal"].update(format="x")))
        # Version is checked before shape: a v2 manifest with unknown members is unsupported, not malformed.
        self.refuses("unsupportedVersion", self.with_manifest(lambda d: d.update(version=2, mutations=[])))
        # An unknown operation is reported before any shape error of the same envelope.
        self.refuses("unknownOperation", self.with_envelope(lambda d: (d.update(extra=1), d["operations"].append({"op": "merge"}))))

    def test_values_and_names_outside_version_1(self):
        bad_values = [[1], {}, {"a": 1}, {"$float": "nan"}, {"$float": "0"}, {"$float": 1}, {"$float": "NaN", "x": 1}]
        for value in bad_values:
            with self.subTest(value=value):
                self.refuses("malformed", self.with_envelope(lambda d: d["operations"][0]["row"].update(v=value)))
        for name in ("1a", "a-b", "a\n", "\u00e9", "", "a" * 129, " a"):
            with self.subTest(name=name):
                self.refuses("malformed", self.with_envelope(lambda d: d["operations"][0].update(table=name)))
                self.refuses("malformed", self.with_envelope(lambda d: d["operations"][0]["row"].update({name: 1})))
        # 128 characters is a valid name (the table just does not exist).
        self.refuses("integrity", self.with_envelope(lambda d: d["operations"][0].update(table="a" * 128)))

    def test_field_formats(self):
        edits = {
            "id": lambda d: d.update(id="A" * 32),
            "short id": lambda d: d.update(id="0" * 31),
            "id newline": lambda d: d.update(id="0" * 31 + "\n"),
            "timestamp": lambda d: d.update(committedAt="2026-11-30 00:00:00Z"),
            "sequence zero": lambda d: d.update(firstSequence=0),
            "sequence float": lambda d: d.update(firstSequence=1.5),
            "sequence bool": lambda d: d.update(firstSequence=True),
            "sequence huge": lambda d: d.update(lastSequence=9007199254740992),
            "rid zero": lambda d: d["operations"][0].update(rid=0),
            "key and rid": lambda d: d["operations"].append({"op": "delete", "table": "t", "key": ["a"], "rid": 1, "before": {}}),
            "neither": lambda d: d["operations"].append({"op": "delete", "table": "t", "before": {}}),
            "empty key": lambda d: d["operations"].append({"op": "delete", "table": "t", "key": [], "before": {}}),
            "null key": lambda d: d["operations"].append({"op": "delete", "table": "t", "key": [None], "before": {}}),
            "empty before": lambda d: d["operations"].append({"op": "update", "table": "t", "key": ["a"], "before": {}, "after": {}}),
            "column type": lambda d: d["operations"].append({"op": "addColumn", "table": "t", "column": {"name": "c", "type": "int", "notNull": False}}),
            "added not null": lambda d: d["operations"].append({"op": "addColumn", "table": "t", "column": {"name": "c", "type": None, "notNull": True}}),
            "index unique type": lambda d: d["operations"].append({"op": "createIndex", "table": "t", "index": {"name": "i", "columns": ["k"], "unique": 1}}),
            "identity next": lambda d: d["operations"].append({"op": "setIdentity", "table": "t", "column": "k", "next": "1"}),
        }
        for label, edit in edits.items():
            with self.subTest(edit=label):
                self.refuses("malformed", self.with_envelope(edit))

    def test_manifest_shape(self):
        edits = {
            "segment id": lambda d: d.update(logSegments=["1", "00000000000000000002"]),
            "storage engine": lambda d: d["metadata"].update(storageEngine="other"),
            "origin": lambda d: d["journal"].update(origin={"kind": "copied"}),
            "migrated": lambda d: d["journal"].update(origin={"kind": "migrated", "history": "all", "source": {}}),
            "checkpoint digest": lambda d: d["journal"].update(checkpoint={"sequence": 1, "digest": "sha256:XYZ", "stateDigest": "sha256:" + "0" * 64}),
            "sequence negative": lambda d: d.update(sequence=-1),
        }
        for label, edit in edits.items():
            with self.subTest(edit=label):
                self.refuses("malformed", self.with_manifest(edit))
        migrated = {"kind": "migrated", "history": "transactions", "source": {
            "format": "sql", "revision": "a" * 40, "sequence": 2, "stateDigest": "sha256:" + "0" * 64}}
        result = read(self.with_manifest(lambda d: d["journal"].update(origin=migrated)))
        self.assertEqual(result.summary()["origin"], migrated)


# --------------------------------------------------------------------------
# Sequences, layout and promotion
# --------------------------------------------------------------------------


class SequencesAndLayout(ReaderCase):
    def test_spans_and_contiguity(self):
        create = {"op": "createTable", "table": "t", "schema": schema(["a"])}
        files = {reader.MANIFEST_PATH: canonical_bytes(manifest(5, ["00000000000000000003", "00000000000000000005"]))}
        files[reader.segment_path("00000000000000000003")] = canonical_bytes(envelope(3, [create], first=1))
        files[reader.segment_path("00000000000000000005")] = canonical_bytes(envelope(5, [], first=4))
        result = read(files)
        self.assertEqual(result.sequence, 5)
        self.assertEqual(result.stats["envelopes"], 2)
        broken = dict(files)
        broken[reader.segment_path("00000000000000000005")] = canonical_bytes(envelope(5, [], first=5))
        self.refuses("sequence", broken)
        broken[reader.segment_path("00000000000000000005")] = canonical_bytes(envelope(4, [], first=4))
        self.refuses("sequence", broken)
        inverted = dict(files)
        inverted[reader.segment_path("00000000000000000005")] = canonical_bytes(dict(envelope(5, [], first=4), firstSequence=6))
        self.refuses("sequence", inverted)

    def test_manifest_invariants(self):
        self.assertEqual(read({reader.MANIFEST_PATH: canonical_bytes(manifest(0, []))}).sequence, 0)
        self.refuses("sequence", {reader.MANIFEST_PATH: canonical_bytes(manifest(2, []))})
        self.refuses("sequence", {reader.MANIFEST_PATH: canonical_bytes(manifest(0, ["00000000000000000001"]))})
        self.refuses("sequence", {reader.MANIFEST_PATH: canonical_bytes(manifest(
            0, [], {"sequence": 0, "digest": "sha256:" + "0" * 64, "stateDigest": "sha256:" + "0" * 64}))})

    def test_directory_layout(self):
        root = tempfile.mkdtemp(prefix="gitdb-reader-layout-")
        try:
            def write(files):
                shutil.rmtree(root)
                os.makedirs(root)
                for path, data in files.items():
                    full = os.path.join(root, *path.split("/"))
                    os.makedirs(os.path.dirname(full), exist_ok=True)
                    with open(full, "wb") as handle:
                        handle.write(data)

            def refuses(category, files, message=None):
                write(files)
                with self.assertRaises(reader.ReaderError) as caught:
                    reader.read_database(reader.DirectorySource(root))
                self.assertEqual(caught.exception.category, category, str(caught.exception))
                if message:
                    self.assertIn(message, str(caught.exception))

            base = history([{"op": "createTable", "table": "t", "schema": schema(["a"])}])
            write(base)
            self.assertEqual(reader.read_database(reader.DirectorySource(root)).sequence, 1)
            refuses("sequence", {}, "no manifest")
            refuses("sequence", {k: v for k, v in base.items() if k != reader.MANIFEST_PATH}, "no manifest (M5)")
            refuses("sequence", dict(base, **{"log/00000000000000000002.structured.json": b"{}"}), "neither listed")
            refuses("sequence", dict(base, **{"log/00000000000000000002.json": b"{}"}), "SQL-journal")
            refuses("sequence", dict(base, **{"log/notes.txt": b"x"}), "unexpected file")
            refuses("integrity", dict(base, **{reader.CHECKPOINT_HEAD_PATH: b"{}"}), "names no checkpoint")
            refuses("integrity", dict(base, **{reader.page_path("0" * 64): b"{}"}), "names no checkpoint")
            sql_manifest = dict(base)
            sql_manifest[reader.MANIFEST_PATH] = b'{"createdAt":"x","logSegments":[],"sequence":0,"updatedAt":"x","version":2}'
            refuses("unsupportedVersion", sql_manifest)
            # Visible snapshot files are ignored.
            write(dict(base, **{"snapshot.json": b"[]", "t/rows.json": b"[]"}))
            self.assertEqual(reader.read_database(reader.DirectorySource(root)).sequence, 1)
        finally:
            shutil.rmtree(root)

    def test_nothing_is_promoted_on_refusal(self):
        files = history([{"op": "createTable", "table": "t", "schema": schema(["k"], ["k"])}],
                        [{"op": "insert", "table": "t", "row": {"k": "a"}}],
                        [{"op": "insert", "table": "t", "row": {"k": "a"}}])
        with self.assertRaises(reader.ReaderError):
            read(files)
        # The CLI prints the category and no state, with exit status 2.
        root = tempfile.mkdtemp(prefix="gitdb-reader-cli-")
        try:
            for path, data in files.items():
                full = os.path.join(root, *path.split("/"))
                os.makedirs(os.path.dirname(full), exist_ok=True)
                with open(full, "wb") as handle:
                    handle.write(data)
            script = os.path.join(HERE, "gitdb_structured_reader.py")
            done = subprocess.run([sys.executable, "-I", script, "replay", root, "--state"], capture_output=True, text=True)
            self.assertEqual(done.returncode, 2)
            output = json.loads(done.stdout)
            self.assertEqual(output["ok"], False)
            self.assertEqual(output["category"], "integrity")
            self.assertNotIn("state", output)
        finally:
            shutil.rmtree(root)

    def test_export_refuses_invalid_file_names_before_writing(self):
        with tempfile.TemporaryDirectory(prefix="gitdb-reader-export-") as root:
            database = {"manifest": {}, "pages": {"invalid/name": {}}}
            with self.assertRaises(reader.ReaderError) as caught:
                reader._export_fixture(database, root)
            self.assertEqual(caught.exception.category, "malformed")
            self.assertEqual(os.listdir(root), [])


# --------------------------------------------------------------------------
# Checkpoints
# --------------------------------------------------------------------------

ACCOUNTS = schema([{"name": "id", "type": "INT", "notNull": False}, "owner"], ["id"],
                  identity={"column": "id", "seed": 1, "step": 1})
TAGS = schema(["tag"])


def checkpoint_tables(**overrides):
    tables = [
        {"name": "accounts", "schema": ACCOUNTS, "identityNext": 4, "nextRid": None,
         "indexes": [{"name": "by_owner", "columns": ["owner"], "unique": False}],
         "rows": [{"row": {"id": i, "owner": o}} for i, o in ((1, "ada"), (2, "bob"), (3, "cy"))]},
        {"name": "tags", "schema": TAGS, "identityNext": None, "nextRid": 5,
         "rows": [{"rid": 1, "row": {"tag": "x"}}, {"rid": 4, "row": {"tag": "x"}}]},
    ]
    for table in tables:
        table.update(overrides.get(table["name"], {}))
    return tables


class Checkpoints(ReaderCase):
    TAIL = [[{"op": "insert", "table": "tags", "rid": 5, "row": {"tag": "y"}},
             {"op": "insert", "table": "accounts", "row": {"id": 4, "owner": "dee"}},
             {"op": "setIdentity", "table": "accounts", "column": "id", "next": 5}]]

    def test_checkpoint_plus_tail_and_compacted(self):
        result = read(checkpointed(checkpoint_tables(), 3, self.TAIL))
        self.assertEqual(result.sequence, 4)
        self.assertEqual(result.tables["tags"].next_rid, 6)
        self.assertEqual(result.stats["checkpointPages"], 3)
        self.digest_both_ways(result)
        compacted = read(checkpointed(checkpoint_tables(), 3))
        self.assertEqual(compacted.sequence, 3)
        self.assertEqual(compacted.stats["envelopes"], 0)
        # Tail rids continue from the checkpoint's nextRid, not from the rows.
        stale = [[{"op": "insert", "table": "tags", "rid": 4, "row": {"tag": "z"}}]]
        self.refuses("integrity", checkpointed(checkpoint_tables(), 3, stale))
        gap = [[{"op": "insert", "table": "tags", "rid": 2, "row": {"tag": "z"}}]]
        self.refuses("integrity", checkpointed(checkpoint_tables(), 3, gap))

    def test_head_binding(self):
        files = checkpointed(checkpoint_tables(), 3, self.TAIL)
        missing = {k: v for k, v in files.items() if k != reader.CHECKPOINT_HEAD_PATH}
        self.refuses("sequence", missing, message="missing")
        tampered = dict(files)
        tampered[reader.CHECKPOINT_HEAD_PATH] = files[reader.CHECKPOINT_HEAD_PATH].replace(b'"rowCount":3', b'"rowCount":4')
        self.refuses("digest", tampered, message="manifest digest")
        # A head bound by its digest but naming another sequence or stateDigest than the manifest entry.
        self.refuses("integrity", checkpointed(checkpoint_tables(), 3, self.TAIL, tamper=lambda h, p: h.update(sequence=2)))
        self.refuses("integrity", checkpointed(checkpoint_tables(), 3, self.TAIL,
                                               tamper=lambda h, p: h.update(stateDigest="sha256:" + "1" * 64)))
        rebound = json.loads(files[reader.MANIFEST_PATH])
        rebound["journal"]["checkpoint"]["stateDigest"] = "sha256:" + "1" * 64
        self.refuses("integrity", dict(files, **{reader.MANIFEST_PATH: canonical_bytes(rebound)}))
        # A head that is not canonical or has unknown members, bound correctly.
        self.refuses("malformed", checkpointed(checkpoint_tables(), 3, tamper=lambda h, p: h.update(extra=1)))
        self.refuses("unsupportedVersion", checkpointed(checkpoint_tables(), 3, tamper=lambda h, p: h.update(formatVersion=2)))

    def test_pages(self):
        files = checkpointed(checkpoint_tables(), 3, self.TAIL)
        page = next(path for path in files if path.startswith("log/checkpoint/") and b'"tag"' in files[path])
        self.refuses("sequence", {k: v for k, v in files.items() if k != page}, message="missing")
        self.refuses("digest", dict(files, **{page: files[page].replace(b'"x"', b'"q"')}), message="its name")

        def rename_page(head, pages):
            # Content is self-consistent but stored under a name that is not its hash.
            name = head["tables"][1]["pages"][0]
            pages["f" * 64] = pages.pop(name)
            head["tables"][1]["pages"][0] = "f" * 64

        self.refuses("digest", checkpointed(checkpoint_tables(), 3, tamper=rename_page))

        def unknown_member(head, pages):
            name = head["tables"][1]["pages"][0]
            document = json.loads(pages.pop(name))
            document["rows"][0]["extra"] = 1
            data = canonical_bytes(document)
            pages[sha(data)] = data
            head["tables"][1]["pages"][0] = sha(data)

        self.refuses("malformed", checkpointed(checkpoint_tables(), 3, tamper=unknown_member))

        def listed_twice(head, pages):
            head["tables"][0]["pages"].append(head["tables"][0]["pages"][0])
            head["tables"][0]["rowCount"] = 5

        self.refuses("integrity", checkpointed(checkpoint_tables(), 3, tamper=listed_twice), message="duplicate key")

    def test_tables_and_counters(self):
        cases = {
            "rowCount": dict(accounts={"rowCount": 2}),
            "nextRid on keyed": dict(accounts={"nextRid": 4}),
            "nextRid missing on keyless": dict(tags={"nextRid": None}),
            "nextRid not past rids": dict(tags={"nextRid": 4}),
            "identityNext without identity": dict(tags={"identityNext": 3}),
            "identity without identityNext": dict(accounts={"identityNext": None}),
            "rid on keyed row": dict(accounts={"rows": [{"rid": 1, "row": {"id": 1, "owner": "a"}}]}),
            "keyless row without rid": dict(tags={"rows": [{"row": {"tag": "x"}}]}),
            "duplicate rid": dict(tags={"rows": [{"rid": 1, "row": {"tag": "x"}}, {"rid": 1, "row": {"tag": "y"}}]}),
            "duplicate key": dict(accounts={"rows": [{"row": {"id": 1, "owner": "a"}}, {"row": {"id": 1, "owner": "b"}}]}),
            "partial row": dict(accounts={"rows": [{"row": {"id": 1}}]}),
            "null key": dict(accounts={"rows": [{"row": {"id": None, "owner": "a"}}]}),
            "index column": dict(accounts={"indexes": [{"name": "i", "columns": ["nope"], "unique": False}]}),
            "duplicate index": dict(accounts={"indexes": [{"name": "i", "columns": ["id"], "unique": False}] * 2}),
            "reserved name": dict(tags={"name": "LOG"}),
            "case collision": dict(tags={"name": "Accounts"}),
            "schema column": dict(tags={"schema": schema(["tag"], uniques=[["nope"]])}),
        }
        for label, overrides in cases.items():
            with self.subTest(case=label):
                self.refuses("integrity", checkpointed(checkpoint_tables(**overrides), 3))

    def test_state_digest(self):
        def wrong_state(head, pages):
            head["stateDigest"] = "sha256:" + "2" * 64

        # The manifest entry follows the head (both say 2222...), but the rows do not match it.
        self.refuses("digest", checkpointed(checkpoint_tables(), 3, tamper=wrong_state, bind="head"), message="stateDigest")

        def changed_identity(head, pages):
            head["tables"][0]["identityNext"] = 9

        self.refuses("digest", checkpointed(checkpoint_tables(), 3, tamper=changed_identity))

        def keyed_order(head, pages):
            # Page order and boundaries are the writer's choice: same state, other layout.
            head["tables"][0]["pages"].reverse()

        result = read(checkpointed(checkpoint_tables(), 3, tamper=keyed_order))
        self.assertEqual([row["id"] for _, row in result.tables["accounts"].rows()], [3, 1, 2])

    def test_checkpoint_sequences(self):
        files = checkpointed(checkpoint_tables(), 3, self.TAIL)
        document = json.loads(files[reader.MANIFEST_PATH])
        document["sequence"] = 3
        self.refuses("sequence", dict(files, **{reader.MANIFEST_PATH: canonical_bytes(document)}))
        document = json.loads(files[reader.MANIFEST_PATH])
        document["logSegments"] = ["00000000000000000003"]
        self.refuses("sequence", dict(files, **{reader.MANIFEST_PATH: canonical_bytes(document)}))
        document = json.loads(files[reader.MANIFEST_PATH])
        document["journal"]["checkpoint"]["sequence"] = 9
        self.refuses("sequence", dict(files, **{reader.MANIFEST_PATH: canonical_bytes(document)}))

    def test_full_history_is_verified_against_the_checkpoint(self):
        create = [{"op": "createTable", "table": "t", "schema": schema(["k"], ["k"])},
                  {"op": "insert", "table": "t", "row": {"k": "a"}}]
        tables = [{"name": "t", "schema": schema(["k"], ["k"]), "identityNext": None, "nextRid": None,
                   "rows": [{"row": {"k": "a"}}]}]
        files = checkpointed(tables, 1, [[{"op": "insert", "table": "t", "row": {"k": "b"}}]])
        self.assertEqual(read(files, "full").history["verified"], False)
        self.refuses("sequence", files, "require-full")
        files[reader.segment_path(reader.segment_name(1))] = canonical_bytes(envelope(1, create))
        result = read(files, "require-full")
        self.assertEqual(result.history["verified"], True)
        self.assertEqual(result.history["envelopes"], 1)
        # The retained history must reach the checkpoint's state.
        files[reader.segment_path(reader.segment_name(1))] = canonical_bytes(envelope(1, create[:1]))
        self.refuses("digest", files, "full", message="retained history")
        self.assertEqual(read(files, "tail").sequence, 2)


# --------------------------------------------------------------------------
# The published JSON Schema versus the reader's shape checks
# --------------------------------------------------------------------------


class SchemaSubset:
    """Test-only draft 2020-12 subset interpreter for the published schema."""

    def __init__(self, root):
        self.root = root

    def resolve(self, ref):
        node = self.root
        for part in ref.lstrip("#/").split("/"):
            node = node[part]
        return node

    @staticmethod
    def json_type(value):
        if value is None:
            return "null"
        if type(value) is bool:
            return "boolean"
        if type(value) in (int, float):
            return "number"
        if type(value) is str:
            return "string"
        if type(value) is list:
            return "array"
        return "object"

    def valid(self, value, node):
        if "$ref" in node and not self.valid(value, self.resolve(node["$ref"])):
            return False
        if "oneOf" in node and sum(self.valid(value, sub) for sub in node["oneOf"]) != 1:
            return False
        if "allOf" in node and not all(self.valid(value, sub) for sub in node["allOf"]):
            return False
        if "not" in node and self.valid(value, node["not"]):
            return False
        kind = self.json_type(value)
        if "type" in node:
            types = node["type"] if isinstance(node["type"], list) else [node["type"]]
            matches = kind in types or ("integer" in types and kind == "number" and float(value).is_integer())
            if not matches:
                return False
        if "const" in node and not (self.json_type(node["const"]) == kind and node["const"] == value):
            return False
        if "enum" in node and not any(self.json_type(e) == kind and e == value for e in node["enum"]):
            return False
        if kind == "string":
            if "pattern" in node and re.search(node["pattern"].replace("$", r"\Z"), value) is None:
                return False
            if len(value) < node.get("minLength", 0):
                return False
        if kind == "number":
            if "minimum" in node and value < node["minimum"]:
                return False
            if "maximum" in node and value > node["maximum"]:
                return False
        if kind == "array":
            if len(value) < node.get("minItems", 0):
                return False
            if "items" in node and not all(self.valid(item, node["items"]) for item in value):
                return False
        if kind == "object":
            if any(name not in value for name in node.get("required", [])):
                return False
            if len(value) < node.get("minProperties", 0):
                return False
            properties = node.get("properties", {})
            for name, item in value.items():
                if "propertyNames" in node and not self.valid(name, node["propertyNames"]):
                    return False
                if name in properties:
                    if not self.valid(item, properties[name]):
                        return False
                elif node.get("additionalProperties") is False:
                    return False
                elif isinstance(node.get("additionalProperties"), dict) and not self.valid(item, node["additionalProperties"]):
                    return False
        return True


def mutations(document):
    """Single-site mutations of a document: replaced scalars, added and removed members."""
    replacements = [None, True, False, 0, 1, -1, 1.5, 9007199254740992, "", "x", "a\n", "A" * 32, "0" * 32,
                    "00000000000000000001", [], ["x"], {}, {"$float": "NaN"}, {"$float": "nan"}]

    def walk(node, path):
        yield path, None
        if isinstance(node, dict):
            for name in list(node):
                yield from walk(node[name], path + (name,))
        elif isinstance(node, list):
            for index, item in enumerate(node):
                yield from walk(item, path + (index,))

    def at(doc, path):
        for part in path:
            doc = doc[part]
        return doc

    for path, _ in walk(document, ()):
        if path:
            for value in replacements:
                copy_doc = copy.deepcopy(document)
                at(copy_doc, path[:-1])[path[-1]] = value
                yield copy_doc
            parent = at(document, path[:-1])
            if isinstance(parent, dict):
                copy_doc = copy.deepcopy(document)
                del at(copy_doc, path[:-1])[path[-1]]
                yield copy_doc
        node = at(document, path)
        if isinstance(node, dict):
            copy_doc = copy.deepcopy(document)
            at(copy_doc, path)["extra"] = 1
            yield copy_doc
        if isinstance(node, list) and node:
            copy_doc = copy.deepcopy(document)
            at(copy_doc, path).append(copy.deepcopy(node[0]))
            yield copy_doc


class PublishedSchemaAgreement(unittest.TestCase):
    """The reader accepts a document's structure exactly when the published schema does."""

    DECODERS = {
        "manifest": lambda data: reader.decode_manifest(data),
        "transaction": lambda data: reader.decode_envelope(data, "envelope"),
        "checkpoint": lambda data: reader.decode_checkpoint(data),
        "checkpointPage": lambda data: reader.decode_page(data, "page"),
    }

    def documents(self):
        for name in EXAMPLES:
            database = load(os.path.join(SPEC, "examples", name))["database"]
            yield "manifest", database["manifest"]
            for document in database.get("segments", {}).values():
                yield "transaction", document
            if "checkpoint" in database:
                yield "checkpoint", database["checkpoint"]
            for document in database.get("pages", {}).values():
                yield "checkpointPage", document

    def test_reader_shapes_match_the_published_schema(self):
        validator = SchemaSubset(SCHEMA)
        checked = 0
        seen = set()
        for kind, document in self.documents():
            for candidate in [document, *mutations(document)]:
                try:
                    data = canonical_bytes(candidate)
                except ValueError:
                    continue
                if (kind, data) in seen:
                    continue
                seen.add((kind, data))
                expected = validator.valid(candidate, SCHEMA["$defs"][kind])
                try:
                    self.DECODERS[kind](data)
                    accepted = True
                except reader.ReaderError:
                    accepted = False
                self.assertEqual(accepted, expected, "%s: %s" % (kind, data[:400]))
                checked += 1
        self.assertGreater(checked, 5000)


# --------------------------------------------------------------------------
# Databases written by GitDB's own writer
# --------------------------------------------------------------------------


def node_available():
    if os.environ.get("GITDB_READER_SKIP_NATIVE") == "1":
        return False
    return shutil.which("node") is not None and os.path.exists(os.path.join(REPO, "dist", "src", "index.js"))


@unittest.skipUnless(node_available(), "needs `corepack pnpm build` and node (set GITDB_READER_SKIP_NATIVE=1 to skip)")
class NativeWriterArtifacts(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = tempfile.mkdtemp(prefix="gitdb-reader-native-")
        script = os.path.join(HERE, "write-native-fixtures.mjs")
        for argv in (["workloads", cls.root], ["plan", cls.root, "--rows", "100", "--segments", "10,100"]):
            subprocess.run(["node", script, *argv], cwd=REPO, check=True, capture_output=True, timeout=600)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.root)

    def test_writer_databases_replay_to_the_writer_digest(self):
        names = sorted(name[: -len(".expected.json")] for name in os.listdir(self.root) if name.endswith(".expected.json"))
        self.assertGreaterEqual(len(names), 12)
        for name in names:
            with self.subTest(database=name):
                expected = load(os.path.join(self.root, name + ".expected.json"))
                result = reader.read_database(reader.DirectorySource(os.path.join(self.root, name)), history="full")
                self.assertEqual(result.state_digest, expected["stateDigest"])
                self.assertEqual(result.sequence, expected["sequence"])
                self.assertEqual(result.state_digest, check_vectors.digest(result._replay.logical_state())[1])
                if result.manifest["journal"]["checkpoint"] is not None and "-never" not in name:
                    self.assertTrue(result.history["verified"], result.history)

    def test_plan_digests_match_the_published_baseline(self):
        # BASELINE.md publishes the engine-free digests of the #34 plan.
        published = {
            "100-10": "sha256:6a496b38fa97855aba736ed13bd69c30eecbfa49be031d8065d8e4e05404abcd",
            "100-100": "sha256:5c44d510863ac83cecaa1be8555f69868aa9f38db588400ee40de0640cb7dde2",
        }
        for policy in ("never", "checkpoint", "tail"):
            for plan, digest in published.items():
                with self.subTest(policy=policy, plan=plan):
                    result = reader.read_database(reader.DirectorySource(os.path.join(self.root, "plan-%s-%s" % (policy, plan))))
                    self.assertEqual(result.state_digest, digest)

    def test_tampered_writer_databases_are_refused(self):
        source = os.path.join(self.root, "native-values-everyMutation")
        target = os.path.join(self.root, "tampered")
        cases = []
        for path in sorted(reader.DirectorySource(source).list()):
            if path.startswith("log/checkpoint/"):
                cases.append((path, "digest"))
                break
        cases.append(("log/checkpoint.structured.json", "digest"))
        last = load(os.path.join(source, "manifest.json"))["logSegments"]
        if last:
            cases.append(("log/%s.structured.json" % last[-1], "nonCanonical"))
        for path, category in cases:
            with self.subTest(path=path):
                shutil.rmtree(target, ignore_errors=True)
                shutil.copytree(source, target)
                full = os.path.join(target, *path.split("/"))
                with open(full, "rb") as handle:
                    data = handle.read()
                with open(full, "wb") as handle:
                    handle.write(data + b" ")
                with self.assertRaises(reader.ReaderError) as caught:
                    reader.read_database(reader.DirectorySource(target))
                self.assertEqual(caught.exception.category, category)


if __name__ == "__main__":
    unittest.main()
