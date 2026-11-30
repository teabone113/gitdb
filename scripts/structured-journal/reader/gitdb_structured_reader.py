"""Independent reader for GitDB structured mutation journals, format version 1 (#37).

A second, cross-language implementation of docs/structured-journal/SPEC.md,
written in Python with the standard library only. It does not use the GitDB
SQL runtime, AlaSQL or any TypeScript/JavaScript code: it reads the stored
bytes of a database (a directory at the database prefix, or a published
fixture), verifies them, replays the recorded effects and reports the
logical state and its digest (SPEC.md section 13), or refuses the database
with one of the SPEC.md section 12 error categories.

Canonical JSON and the logical-state normalization are reused from the #34
digest checker (scripts/structured-journal/check_vectors.py); this module adds
a strict byte-level parser, document shape validation, layout and sequence
checks, checkpoint verification and replay.

Command line (see docs/structured-journal/READER.md):

    python3 -I scripts/structured-journal/reader/gitdb_structured_reader.py replay <prefix-dir>
    python3 -I scripts/structured-journal/reader/gitdb_structured_reader.py fixture <example.json>
    python3 -I scripts/structured-journal/reader/gitdb_structured_reader.py conformance [spec-dir]
    python3 -I scripts/structured-journal/reader/gitdb_structured_reader.py export <example.json> <prefix-dir>

Exit status: 0 success, 2 the database was refused, 1 usage or I/O error.
"""

import hashlib
import json
import math
import os
import re
import sys
import time

_HERE = os.path.dirname(os.path.abspath(__file__))
# Our own sibling directory only (python3 -I does not add the script directory);
# no bytecode is written into the repository.
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(_HERE))
import check_vectors  # noqa: E402  (scripts/structured-journal/check_vectors.py)

sys.path.pop(0)

FORMAT = "gitdb.structured-journal"
FORMAT_VERSION = 1
MANIFEST_VERSION = 3
MAX_SAFE = 9007199254740991

MANIFEST_PATH = "manifest.json"
CHECKPOINT_HEAD_PATH = "log/checkpoint.structured.json"

CATEGORIES = (
    "malformed",
    "nonCanonical",
    "unsupportedVersion",
    "unknownOperation",
    "sequence",
    "integrity",
    "digest",
)

OPERATIONS = (
    "insert",
    "update",
    "delete",
    "createTable",
    "dropTable",
    "renameTable",
    "addColumn",
    "dropColumn",
    "renameColumn",
    "createIndex",
    "dropIndex",
    "setIdentity",
)

FLOAT_TAGS = ("-0", "Infinity", "-Infinity", "NaN")

IDENTIFIER = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,127}")
COLUMN_TYPE = re.compile(r"[A-Z][A-Z0-9_]*(\([0-9]{1,9}(,[0-9]{1,9})?\))?")
HEX32 = re.compile(r"[0-9a-f]{32}")
HEX64 = re.compile(r"[0-9a-f]{64}")
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
SEGMENT_ID = re.compile(r"[0-9]{20}")
TIMESTAMP = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?Z")
REVISION = re.compile(r"[0-9a-f]{40}([0-9a-f]{24})?")

ENVELOPE_FILE = re.compile(r"log/([0-9]{20})\.structured\.json")
PAGE_FILE = re.compile(r"log/checkpoint/([0-9a-f]{64})\.json")
SQL_SEGMENT_FILE = re.compile(r"log/[0-9]{20}\.json")


class ReaderError(Exception):
    """A refusal: the database is not promoted. `category` is a SPEC.md section 12 category."""

    def __init__(self, category, message, where=None):
        if category not in CATEGORIES:
            raise ValueError("unknown category %r" % (category,))
        self.category = category
        self.where = where
        super().__init__("%s: %s%s" % (category, message, "" if where is None else " (%s)" % where))


def _fail(category, message, where=None):
    raise ReaderError(category, message, where)


def segment_path(segment):
    return "log/%s.structured.json" % segment


def page_path(hex_name):
    return "log/checkpoint/%s.json" % hex_name


def segment_name(sequence):
    return "%020d" % sequence


def sha256_hex(data):
    return hashlib.sha256(data).hexdigest()


# --------------------------------------------------------------------------
# Strict parsing of stored bytes (SPEC.md section 3)
# --------------------------------------------------------------------------

_DUMPS = json.JSONEncoder(ensure_ascii=False, separators=(",", ":"), sort_keys=True, allow_nan=False).encode


class _NumberScan:
    """Per-document number checks made while the JSON parser reads each token."""

    __slots__ = ("malformed", "non_canonical", "python_repr_differs")

    def __init__(self):
        self.malformed = None
        self.non_canonical = None
        self.python_repr_differs = False

    def parse_int(self, token):
        if token == "-0":
            self.malformed = self.malformed or "raw negative zero (use {\"$float\":\"-0\"})"
            return 0
        value = int(token)
        try:
            as_float = float(value)
        except OverflowError:
            self.malformed = self.malformed or "number outside binary64"
            return 0
        if check_vectors.es_number(as_float) != token:
            # Not the shortest round-trip binary64 spelling, e.g. 9007199254740993 or 1e21 digits.
            self.non_canonical = self.non_canonical or "number %s is not canonical binary64" % token[:40]
        exact = int(as_float)
        if exact != value:
            # The shortest decimal spelling can differ from the exact integral
            # value of the decoded double. Re-encode it through RFC 8785.
            self.python_repr_differs = True
        return exact

    def parse_float(self, token):
        value = float(token)
        if not math.isfinite(value):
            self.malformed = self.malformed or "number outside binary64"
            return 0
        if value == 0 and math.copysign(1.0, value) < 0:
            self.malformed = self.malformed or "raw negative zero (use {\"$float\":\"-0\"})"
            return 0
        if value == int(value) and abs(value) < 1e21:
            # Integral binary64 below 1e21 is spelled as an integer; keep one Python type per value.
            self.non_canonical = self.non_canonical or "number %s is not canonical" % token[:40]
            return int(value)
        text = check_vectors.es_number(value)
        if text != token:
            self.non_canonical = self.non_canonical or "number %s is not canonical" % token[:40]
        if repr(value) != text:
            self.python_repr_differs = True
        return value


def _reject_constant(token):
    raise ValueError("%s is not JSON" % token)


def parse_document(data, what):
    """Bytes to a JSON object under SPEC.md section 3.

    Numbers become Python values with one representation per binary64: `int`
    for integral values below 1e21 (exact), `float` otherwise.
    """
    if not isinstance(data, (bytes, bytearray)):
        raise TypeError("stored documents are bytes")
    try:
        # A byte-order mark is kept as U+FEFF, which is not JSON whitespace, so
        # the document is not JSON (as ECMAScript JSON.parse also decides).
        text = bytes(data).decode("utf-8", errors="strict")
    except UnicodeDecodeError:
        _fail("malformed", "%s is not valid UTF-8" % what)
    scan = _NumberScan()
    try:
        value = json.loads(
            text,
            parse_int=scan.parse_int,
            parse_float=scan.parse_float,
            parse_constant=_reject_constant,
        )
    except (ValueError, RecursionError) as error:
        _fail("malformed", "%s is not JSON: %s" % (what, error))
    if scan.malformed is not None:
        _fail("malformed", "%s holds a value outside JSON/binary64: %s" % (what, scan.malformed))
    if not isinstance(value, dict):
        _fail("malformed", "%s is not a JSON object" % what)
    # Canonical form: the C encoder is exact for these inputs except for float
    # spellings Python writes differently (e.g. 1e-07) and member order when a
    # name holds a character at or above U+E000 (UTF-16 order differs from
    # code-point order only there); those documents take the reference path.
    try:
        if scan.python_repr_differs or (text and max(text) >= "\ue000"):
            canonical = check_vectors.canonical(value)
        else:
            canonical = _DUMPS(value)
        encoded = canonical.encode("utf-8")
    except (ValueError, UnicodeEncodeError, RecursionError) as error:
        _fail("malformed", "%s holds a non-JSON value: %s" % (what, error))
    if scan.non_canonical is not None or encoded != data:
        reason = scan.non_canonical or "bytes are not its canonical JSON"
        _fail("nonCanonical", "%s: %s" % (what, reason))
    return value


# --------------------------------------------------------------------------
# Document shapes (schema/gitdb-structured-journal-v1.schema.json)
# --------------------------------------------------------------------------


class _Shape:
    """Hand-written validator for the published JSON Schema; failures are `malformed`."""

    def __init__(self, what):
        self.what = what

    def fail(self, path, message):
        _fail("malformed", "%s %s: %s" % (self.what, path or "$", message))

    def object(self, value, path, required, optional=()):
        if type(value) is not dict:
            self.fail(path, "is not an object")
        for name in value:
            if name not in required and name not in optional:
                self.fail(path, "unknown member %r" % name)
        for name in required:
            if name not in value:
                self.fail(path, "missing member %r" % name)
        return value

    def pattern(self, value, path, regex, label):
        if type(value) is not str or regex.fullmatch(value) is None:
            self.fail(path, "is not %s" % label)
        return value

    def identifier(self, value, path):
        return self.pattern(value, path, IDENTIFIER, "an identifier")

    def integer(self, value, path, minimum):
        if type(value) is not int or value < minimum or value > MAX_SAFE:
            self.fail(path, "is not an integer in [%d, 2^53-1]" % minimum)
        return value

    def number(self, value, path):
        if type(value) is not int and type(value) is not float:
            self.fail(path, "is not a number")
        return value

    def boolean(self, value, path):
        if type(value) is not bool:
            self.fail(path, "is not a boolean")
        return value

    def const(self, value, path, expected):
        if type(value) is not type(expected) or value != expected:
            self.fail(path, "is not %s" % json.dumps(expected))
        return value

    def array(self, value, path, min_items=0):
        if type(value) is not list or len(value) < min_items:
            self.fail(path, "is not an array of at least %d items" % min_items)
        return value

    def value(self, value, path):
        kind = type(value)
        if value is None or kind is bool or kind is str or kind is int or kind is float:
            return value
        if kind is dict and len(value) == 1 and value.get("$float") in FLOAT_TAGS:
            if type(value["$float"]) is str:
                return value
        self.fail(path, "is not a version 1 value")

    def row(self, value, path, min_properties=0):
        if type(value) is not dict or len(value) < min_properties:
            self.fail(path, "is not a row object")
        for name, cell in value.items():
            if type(name) is not str or IDENTIFIER.fullmatch(name) is None:
                self.fail(path, "column name %r is not an identifier" % name)
            kind = type(cell)
            if not (cell is None or kind is str or kind is int or kind is float or kind is bool):
                self.value(cell, "%s.%s" % (path, name))
        return value

    def key(self, value, path):
        self.array(value, path, 1)
        for index, item in enumerate(value):
            if item is None:
                self.fail("%s[%d]" % (path, index), "is NULL in a key address")
            self.value(item, "%s[%d]" % (path, index))
        return value

    def identifier_list(self, value, path):
        self.array(value, path, 1)
        for index, item in enumerate(value):
            self.identifier(item, "%s[%d]" % (path, index))
        return value

    def column_type(self, value, path):
        if value is not None:
            self.pattern(value, path, COLUMN_TYPE, "a column type")

    def column(self, value, path):
        self.object(value, path, ("name", "type", "notNull"), ("default",))
        self.identifier(value["name"], path + ".name")
        self.column_type(value["type"], path + ".type")
        self.boolean(value["notNull"], path + ".notNull")
        if "default" in value:
            self.value(value["default"], path + ".default")

    def added_column(self, value, path):
        self.object(value, path, ("name", "type", "notNull"))
        self.identifier(value["name"], path + ".name")
        self.column_type(value["type"], path + ".type")
        self.const(value["notNull"], path + ".notNull", False)

    def table_schema(self, value, path):
        self.object(value, path, ("columns", "primaryKey", "uniques", "checks", "foreignKeys", "identity"))
        for index, column in enumerate(self.array(value["columns"], path + ".columns", 1)):
            self.column(column, "%s.columns[%d]" % (path, index))
        for index, name in enumerate(self.array(value["primaryKey"], path + ".primaryKey")):
            self.identifier(name, "%s.primaryKey[%d]" % (path, index))
        for index, unique in enumerate(self.array(value["uniques"], path + ".uniques")):
            self.identifier_list(unique, "%s.uniques[%d]" % (path, index))
        for index, check in enumerate(self.array(value["checks"], path + ".checks")):
            if type(check) is not str or check == "":
                self.fail("%s.checks[%d]" % (path, index), "is not a non-empty string")
        for index, fk in enumerate(self.array(value["foreignKeys"], path + ".foreignKeys")):
            where = "%s.foreignKeys[%d]" % (path, index)
            self.object(fk, where, ("columns", "references"))
            self.identifier_list(fk["columns"], where + ".columns")
            self.object(fk["references"], where + ".references", ("table", "columns"))
            self.identifier(fk["references"]["table"], where + ".references.table")
            self.identifier_list(fk["references"]["columns"], where + ".references.columns")
        identity = value["identity"]
        if identity is not None:
            self.object(identity, path + ".identity", ("column", "seed", "step"))
            self.identifier(identity["column"], path + ".identity.column")
            self.number(identity["seed"], path + ".identity.seed")
            self.number(identity["step"], path + ".identity.step")

    def index(self, value, path):
        self.object(value, path, ("name", "columns", "unique"))
        self.identifier(value["name"], path + ".name")
        self.identifier_list(value["columns"], path + ".columns")
        self.boolean(value["unique"], path + ".unique")

    def operation(self, op, path):
        name = op["op"]
        if name == "insert":
            self.object(op, path, ("op", "table", "row"), ("rid",))
            self.identifier(op["table"], path + ".table")
            if "rid" in op:
                self.integer(op["rid"], path + ".rid", 1)
            self.row(op["row"], path + ".row")
        elif name == "update" or name == "delete":
            optional = ("key", "rid")
            required = ("op", "table", "before", "after") if name == "update" else ("op", "table", "before")
            self.object(op, path, required, optional)
            self.identifier(op["table"], path + ".table")
            if ("key" in op) == ("rid" in op):
                self.fail(path, "needs exactly one of key and rid")
            if "key" in op:
                self.key(op["key"], path + ".key")
            else:
                self.integer(op["rid"], path + ".rid", 1)
            if name == "update":
                self.row(op["before"], path + ".before", 1)
                self.row(op["after"], path + ".after", 1)
            else:
                self.row(op["before"], path + ".before")
        elif name == "createTable":
            self.object(op, path, ("op", "table", "schema"))
            self.identifier(op["table"], path + ".table")
            self.table_schema(op["schema"], path + ".schema")
        elif name == "dropTable":
            self.object(op, path, ("op", "table", "rowCount"))
            self.identifier(op["table"], path + ".table")
            self.integer(op["rowCount"], path + ".rowCount", 0)
        elif name == "renameTable":
            self.object(op, path, ("op", "table", "to"))
            self.identifier(op["table"], path + ".table")
            self.identifier(op["to"], path + ".to")
        elif name == "addColumn":
            self.object(op, path, ("op", "table", "column"))
            self.identifier(op["table"], path + ".table")
            self.added_column(op["column"], path + ".column")
        elif name == "dropColumn":
            self.object(op, path, ("op", "table", "column"))
            self.identifier(op["table"], path + ".table")
            self.identifier(op["column"], path + ".column")
        elif name == "renameColumn":
            self.object(op, path, ("op", "table", "column", "to"))
            self.identifier(op["table"], path + ".table")
            self.identifier(op["column"], path + ".column")
            self.identifier(op["to"], path + ".to")
        elif name == "createIndex":
            self.object(op, path, ("op", "table", "index"))
            self.identifier(op["table"], path + ".table")
            self.index(op["index"], path + ".index")
        elif name == "dropIndex":
            self.object(op, path, ("op", "table", "index"))
            self.identifier(op["table"], path + ".table")
            self.identifier(op["index"], path + ".index")
        elif name == "setIdentity":
            self.object(op, path, ("op", "table", "column", "next"))
            self.identifier(op["table"], path + ".table")
            self.identifier(op["column"], path + ".column")
            self.number(op["next"], path + ".next")
        else:  # pragma: no cover - callers check operation names first
            _fail("unknownOperation", "operation %r" % (name,))

    def transaction(self, doc):
        self.object(
            doc,
            "",
            ("format", "formatVersion", "kind", "id", "firstSequence", "lastSequence", "committedAt", "operations"),
            ("group",),
        )
        self.pattern(doc["id"], "id", HEX32, "32 lowercase hex digits")
        if "group" in doc:
            self.object(doc["group"], "group", ("id",))
            self.pattern(doc["group"]["id"], "group.id", HEX32, "32 lowercase hex digits")
        self.integer(doc["firstSequence"], "firstSequence", 1)
        self.integer(doc["lastSequence"], "lastSequence", 1)
        self.pattern(doc["committedAt"], "committedAt", TIMESTAMP, "an RFC 3339 UTC timestamp")
        for index, op in enumerate(doc["operations"]):
            self.operation(op, "operations[%d]" % index)

    def manifest(self, doc):
        self.object(
            doc, "", ("version", "sequence", "createdAt", "updatedAt", "logSegments", "metadata", "journal")
        )
        self.integer(doc["sequence"], "sequence", 0)
        self.pattern(doc["createdAt"], "createdAt", TIMESTAMP, "an RFC 3339 UTC timestamp")
        self.pattern(doc["updatedAt"], "updatedAt", TIMESTAMP, "an RFC 3339 UTC timestamp")
        for index, segment in enumerate(self.array(doc["logSegments"], "logSegments")):
            self.pattern(segment, "logSegments[%d]" % index, SEGMENT_ID, "a 20-digit segment id")
        self.object(doc["metadata"], "metadata", ("storageEngine",))
        self.const(doc["metadata"]["storageEngine"], "metadata.storageEngine", "gitdb")
        journal = self.object(doc["journal"], "journal", ("format", "formatVersion", "checkpoint", "origin"))
        checkpoint = journal["checkpoint"]
        if checkpoint is not None:
            self.object(checkpoint, "journal.checkpoint", ("sequence", "digest", "stateDigest"))
            self.integer(checkpoint["sequence"], "journal.checkpoint.sequence", 0)
            self.pattern(checkpoint["digest"], "journal.checkpoint.digest", DIGEST, "a sha256 digest")
            self.pattern(checkpoint["stateDigest"], "journal.checkpoint.stateDigest", DIGEST, "a sha256 digest")
        origin = journal["origin"]
        if type(origin) is not dict:
            self.fail("journal.origin", "is not an object")
        if origin.get("kind") == "created":
            self.object(origin, "journal.origin", ("kind",))
        elif origin.get("kind") == "migrated":
            self.object(origin, "journal.origin", ("kind", "history", "source"))
            if origin["history"] not in ("transactions", "checkpoint") or type(origin["history"]) is not str:
                self.fail("journal.origin.history", "is not transactions or checkpoint")
            source = self.object(
                origin["source"], "journal.origin.source", ("format", "revision", "sequence", "stateDigest")
            )
            if type(source["format"]) is not str or source["format"] not in ("sql", FORMAT):
                self.fail("journal.origin.source.format", "is not a known source format")
            if source["revision"] is not None:
                self.pattern(source["revision"], "journal.origin.source.revision", REVISION, "a Git object id")
            self.integer(source["sequence"], "journal.origin.source.sequence", 0)
            self.pattern(source["stateDigest"], "journal.origin.source.stateDigest", DIGEST, "a sha256 digest")
        else:
            self.fail("journal.origin", "is not a known origin")

    def checkpoint(self, doc):
        self.object(doc, "", ("format", "formatVersion", "kind", "sequence", "stateDigest", "tables"))
        self.integer(doc["sequence"], "sequence", 0)
        self.pattern(doc["stateDigest"], "stateDigest", DIGEST, "a sha256 digest")
        for index, table in enumerate(self.array(doc["tables"], "tables")):
            path = "tables[%d]" % index
            self.object(table, path, ("name", "schema", "indexes", "identityNext", "nextRid", "rowCount", "pages"))
            self.identifier(table["name"], path + ".name")
            self.table_schema(table["schema"], path + ".schema")
            for i, index_def in enumerate(self.array(table["indexes"], path + ".indexes")):
                self.index(index_def, "%s.indexes[%d]" % (path, i))
            if table["identityNext"] is not None:
                self.number(table["identityNext"], path + ".identityNext")
            if table["nextRid"] is not None:
                self.integer(table["nextRid"], path + ".nextRid", 1)
            self.integer(table["rowCount"], path + ".rowCount", 0)
            for i, page in enumerate(self.array(table["pages"], path + ".pages")):
                self.pattern(page, "%s.pages[%d]" % (path, i), HEX64, "64 lowercase hex digits")

    def checkpoint_page(self, doc):
        self.object(doc, "", ("format", "formatVersion", "kind", "rows"))
        for index, entry in enumerate(self.array(doc["rows"], "rows")):
            path = "rows[%d]" % index
            self.object(entry, path, ("row",), ("rid",))
            if "rid" in entry:
                self.integer(entry["rid"], path + ".rid", 1)
            self.row(entry["row"], path + ".row")


def _check_envelope_header(doc, kind, what):
    """`format`, `kind` and `formatVersion`, in that order (SPEC.md section 12 step 3)."""
    if doc.get("format") != FORMAT or type(doc.get("format")) is not str:
        _fail("malformed", "%s is not a %s document" % (what, FORMAT))
    if doc.get("kind") != kind or type(doc.get("kind")) is not str:
        _fail("malformed", "%s is not a %s document" % (what, kind))
    version = doc.get("formatVersion")
    if type(version) is not int and type(version) is not float:
        _fail("malformed", "%s has no numeric formatVersion" % what)
    if version != FORMAT_VERSION:
        _fail("unsupportedVersion", "%s has formatVersion %s; this reader implements %d" % (what, version, FORMAT_VERSION))


def decode_manifest(data):
    doc = parse_document(data, "manifest")
    version = doc.get("version")
    if type(version) is not int and type(version) is not float:
        _fail("malformed", "manifest has no numeric version")
    if version != MANIFEST_VERSION:
        _fail("unsupportedVersion", "manifest version %s is not a structured-journal manifest (3)" % version)
    journal = doc.get("journal")
    if type(journal) is not dict:
        _fail("malformed", "manifest has no journal object")
    if journal.get("format") != FORMAT or type(journal.get("format")) is not str:
        _fail("malformed", "manifest journal format is not %s" % FORMAT)
    journal_version = journal.get("formatVersion")
    if type(journal_version) is not int and type(journal_version) is not float:
        _fail("malformed", "manifest journal has no numeric formatVersion")
    if journal_version != FORMAT_VERSION:
        _fail("unsupportedVersion", "manifest journal formatVersion %s is not implemented" % journal_version)
    _Shape("manifest").manifest(doc)
    return doc


def decode_envelope(data, what):
    doc = parse_document(data, what)
    _check_envelope_header(doc, "transaction", what)
    operations = doc.get("operations")
    if type(operations) is not list:
        _fail("malformed", "%s operations is not an array" % what)
    for index, op in enumerate(operations):
        if type(op) is not dict:
            _fail("malformed", "%s operations[%d] is not an object" % (what, index))
        name = op.get("op")
        if type(name) is not str or name not in OPERATIONS:
            _fail("unknownOperation", "%s operations[%d] has unknown op %r" % (what, index, name))
    _Shape(what).transaction(doc)
    return doc


def decode_checkpoint(data):
    doc = parse_document(data, "checkpoint")
    _check_envelope_header(doc, "checkpoint", "checkpoint")
    _Shape("checkpoint").checkpoint(doc)
    return doc


def decode_page(data, what):
    doc = parse_document(data, what)
    _check_envelope_header(doc, "checkpointPage", what)
    _Shape(what).checkpoint_page(doc)
    return doc


# --------------------------------------------------------------------------
# State and replay (SPEC.md sections 6-8, 11, 12)
# --------------------------------------------------------------------------


def _eq(a, b):
    """Value equality (SPEC.md section 5): identical canonical serializations.

    Parsed values have one Python representation per binary64 and no raw -0,
    NaN or infinities, so type identity plus == is exactly that relation
    (and keeps True distinct from 1, 1 distinct from "1").
    """
    return type(a) is type(b) and a == b


def _ident(value):
    """Hashable, type-tagged component of a row identity."""
    kind = type(value)
    if kind is dict:
        return ("t", value["$float"])
    if kind is bool:
        return ("b", value)
    if kind is str:
        return ("s", value)
    return ("n", value)


def _show(value):
    try:
        return check_vectors.canonical(value)
    except ValueError:
        return repr(value)


class Table:
    __slots__ = (
        "name",
        "columns",
        "column_names",
        "primary_key",
        "uniques",
        "checks",
        "foreign_keys",
        "identity",
        "identity_next",
        "indexes",
        "next_rid",
        "slots",
        "by_identity",
        "next_slot",
    )

    def __init__(self, name, schema):
        self.name = name
        self.columns = [dict(column) for column in schema["columns"]]
        self.column_names = [column["name"] for column in self.columns]
        self.primary_key = list(schema["primaryKey"])
        self.uniques = [list(unique) for unique in schema["uniques"]]
        self.checks = list(schema["checks"])
        self.foreign_keys = schema["foreignKeys"]
        self.identity = schema["identity"]
        self.identity_next = None if self.identity is None else self.identity["seed"]
        self.indexes = {}
        self.next_rid = None if self.primary_key else 1
        self.slots = {}  # physical order: slot -> (identity, row dict)
        self.by_identity = {}  # identity -> slot
        self.next_slot = 0

    @property
    def keyed(self):
        return bool(self.primary_key)

    def identity_of(self, row):
        return tuple(_ident(row[name]) for name in self.primary_key)

    def append(self, identity, row):
        slot = self.next_slot
        self.next_slot += 1
        self.slots[slot] = (identity, row)
        self.by_identity[identity] = slot

    def rows(self):
        """(rid or None, row) in physical (replay) order."""
        for identity, row in self.slots.values():
            yield (None if self.keyed else identity, row)

    def row_count(self):
        return len(self.slots)

    def constrained_columns(self, tables):
        names = set(self.primary_key)
        for unique in self.uniques:
            names.update(unique)
        for fk in self.foreign_keys:
            names.update(fk["columns"])
        for index in self.indexes.values():
            names.update(index["columns"])
        if self.identity is not None:
            names.add(self.identity["column"])
        for other in tables.values():
            for fk in other.foreign_keys:
                if fk["references"]["table"] == self.name:
                    names.update(fk["references"]["columns"])
        return names


def _in_foreign_key(table, tables):
    """Whether `table` declares a foreign key or any table's foreign key references it."""
    if table.foreign_keys:
        return True
    return any(fk["references"]["table"] == table.name for other in tables.values() for fk in other.foreign_keys)


class Replay:
    """Mutable replay state. Nothing is promoted unless every step succeeds."""

    def __init__(self):
        self.tables = {}
        self.operations = 0

    # -- tables -------------------------------------------------------------

    def table(self, name, where):
        table = self.tables.get(name)
        if table is None:
            _fail("integrity", "no table %s" % name, where)
        return table

    def check_table_name_free(self, name, where, ignore=None):
        """SPEC.md section 4: not `log` and not equal, ignoring ASCII case, to another table."""
        lowered = name.lower()
        if lowered == "log":
            _fail("integrity", "table name %s is reserved" % name, where)
        for existing in self.tables:
            if existing != ignore and existing.lower() == lowered:
                _fail("integrity", "table %s exists (ignoring ASCII case: %s)" % (name, existing), where)

    def check_schema(self, name, schema, where):
        names = [column["name"] for column in schema["columns"]]
        known = set(names)
        if len(known) != len(names):
            _fail("integrity", "table %s has duplicate column names" % name, where)
        named = list(schema["primaryKey"])
        if len(set(named)) != len(named):
            _fail("integrity", "table %s repeats a primary-key column" % name, where)
        for unique in schema["uniques"]:
            named.extend(unique)
        for fk in schema["foreignKeys"]:
            named.extend(fk["columns"])
            if len(fk["columns"]) != len(fk["references"]["columns"]):
                _fail("integrity", "table %s foreign key column counts differ" % name, where)
        if schema["identity"] is not None:
            named.append(schema["identity"]["column"])
        for column in named:
            if column not in known:
                _fail("integrity", "table %s names unknown column %s" % (name, column), where)

    def create_table(self, name, schema, where):
        self.check_table_name_free(name, where)
        self.check_schema(name, schema, where)
        table = Table(name, schema)
        self.tables[name] = table
        return table

    def add_index(self, table, index, where):
        if index["name"] in table.indexes:
            _fail("integrity", "index %s exists on %s" % (index["name"], table.name), where)
        for column in index["columns"]:
            if column not in table.column_names:
                _fail("integrity", "index %s names unknown column %s" % (index["name"], column), where)
        table.indexes[index["name"]] = {
            "columns": list(index["columns"]),
            "name": index["name"],
            "unique": index["unique"],
        }

    # -- rows ---------------------------------------------------------------

    def check_full_row(self, table, row, where, what):
        if len(row) != len(table.column_names) or any(name not in row for name in table.column_names):
            _fail("integrity", "%s into %s is not a full row" % (what, table.name), where)
        for column in table.columns:
            if row[column["name"]] is None and (column["notNull"] or column["name"] in table.primary_key):
                _fail("integrity", "%s.%s is NULL" % (table.name, column["name"]), where)

    def place_row(self, table, row, rid, where, what):
        """Append a row (insert or checkpoint load) after its identity checks."""
        self.check_full_row(table, row, where, what)
        if table.keyed:
            if rid is not None:
                _fail("integrity", "%s rows have keys, not rids" % table.name, where)
            identity = table.identity_of(row)
            if identity in table.by_identity:
                _fail("integrity", "duplicate key %s in %s" % (_show([row[k] for k in table.primary_key]), table.name), where)
        else:
            if rid is None:
                _fail("integrity", "%s rows need a rid" % table.name, where)
            identity = rid
            if identity in table.by_identity:
                _fail("integrity", "rid %d is already used in %s" % (rid, table.name), where)
        table.append(identity, row)

    def address(self, table, op, where):
        if table.keyed:
            if "key" not in op:
                _fail("integrity", "%s rows are addressed by key" % table.name, where)
            key = op["key"]
            if len(key) != len(table.primary_key):
                _fail("integrity", "key %s does not match the %d-column primary key of %s" % (_show(key), len(table.primary_key), table.name), where)
            identity = tuple(_ident(value) for value in key)
        else:
            if "rid" not in op:
                _fail("integrity", "%s rows are addressed by rid" % table.name, where)
            identity = op["rid"]
        slot = table.by_identity.get(identity)
        if slot is None:
            _fail("integrity", "no row %s in %s" % (_show(op.get("key", op.get("rid"))), table.name), where)
        return identity, slot

    # -- operations ---------------------------------------------------------

    def apply(self, op, where):
        self.operations += 1
        name = op["op"]
        if name == "insert":
            table = self.table(op["table"], where)
            rid = op.get("rid")
            row = op["row"]
            if not table.keyed and rid is not None and rid < table.next_rid:
                _fail("integrity", "rid %d is not new in %s (next %d)" % (rid, table.name, table.next_rid), where)
            self.place_row(table, row, rid, where, "insert")
            if not table.keyed:
                table.next_rid = rid + 1
        elif name == "update":
            table = self.table(op["table"], where)
            identity, slot = self.address(table, op, where)
            before, after = op["before"], op["after"]
            if len(before) != len(after) or any(column not in after for column in before):
                _fail("integrity", "update before and after name different columns", where)
            current = table.slots[slot][1]
            changed = False
            for column, value in before.items():
                if column not in current:
                    _fail("integrity", "no column %s in %s" % (column, table.name), where)
                if not _eq(current[column], value):
                    _fail("integrity", "%s.%s is %s, not %s" % (table.name, column, _show(current[column]), _show(value)), where)
                if not _eq(value, after[column]):
                    changed = True
            if not changed:
                _fail("integrity", "update changes nothing", where)
            by_name = {column["name"]: column for column in table.columns}
            for column, value in after.items():
                if value is None and (by_name[column]["notNull"] or column in table.primary_key):
                    _fail("integrity", "%s.%s is NULL" % (table.name, column), where)
            row = dict(current)
            row.update(after)
            new_identity = identity
            if table.keyed and any(column in after for column in table.primary_key):
                new_identity = table.identity_of(row)
                if new_identity != identity and new_identity in table.by_identity:
                    _fail("integrity", "key change of %s collides with an existing key" % table.name, where)
            if new_identity != identity:
                del table.by_identity[identity]
                table.by_identity[new_identity] = slot
            table.slots[slot] = (new_identity, row)
        elif name == "delete":
            table = self.table(op["table"], where)
            identity, slot = self.address(table, op, where)
            current = table.slots[slot][1]
            before = op["before"]
            if len(before) != len(current) or any(
                column not in current or not _eq(current[column], value) for column, value in before.items()
            ):
                _fail("integrity", "delete before-image is not the full current row of %s" % table.name, where)
            del table.slots[slot]
            del table.by_identity[identity]
        elif name == "createTable":
            self.create_table(op["table"], op["schema"], where)
        elif name == "dropTable":
            table = self.table(op["table"], where)
            if table.row_count() != op["rowCount"]:
                _fail("integrity", "dropTable %s rowCount %d, holds %d" % (table.name, op["rowCount"], table.row_count()), where)
            for other in self.tables.values():
                if other is not table and any(fk["references"]["table"] == table.name for fk in other.foreign_keys):
                    _fail("integrity", "dropTable %s is referenced by %s" % (table.name, other.name), where)
            del self.tables[table.name]
        elif name == "renameTable":
            table = self.table(op["table"], where)
            to = op["to"]
            if to == table.name:
                _fail("integrity", "renameTable %s to itself" % to, where)
            self.check_table_name_free(to, where, ignore=table.name)
            if _in_foreign_key(table, self.tables):
                _fail("integrity", "renameTable %s takes part in a foreign key" % table.name, where)
            renamed = {}
            for existing, value in self.tables.items():
                if value is table:
                    renamed[to] = table
                else:
                    renamed[existing] = value
            table.name = to
            self.tables = renamed
        elif name == "addColumn":
            table = self.table(op["table"], where)
            column = op["column"]
            if column["name"] in table.column_names:
                _fail("integrity", "column %s exists in %s" % (column["name"], table.name), where)
            table.columns.append({"name": column["name"], "notNull": False, "type": column["type"]})
            table.column_names.append(column["name"])
            for identity, row in table.slots.values():
                row[column["name"]] = None
        elif name == "dropColumn" or name == "renameColumn":
            table = self.table(op["table"], where)
            column = op["column"]
            if column not in table.column_names:
                _fail("integrity", "no column %s in %s" % (column, table.name), where)
            if column in table.constrained_columns(self.tables):
                _fail("integrity", "column %s of %s is constrained or indexed" % (column, table.name), where)
            if table.checks:
                _fail("integrity", "table %s has a CHECK (opaque text)" % table.name, where)
            if name == "dropColumn":
                if len(table.column_names) == 1:
                    _fail("integrity", "table %s keeps at least one column" % table.name, where)
                position = table.column_names.index(column)
                del table.columns[position]
                del table.column_names[position]
                for identity, row in table.slots.values():
                    del row[column]
            else:
                to = op["to"]
                if to in table.column_names:
                    _fail("integrity", "column %s exists in %s" % (to, table.name), where)
                position = table.column_names.index(column)
                table.columns[position] = dict(table.columns[position], name=to)
                table.column_names[position] = to
                for slot, (identity, row) in list(table.slots.items()):
                    table.slots[slot] = (identity, {(to if k == column else k): v for k, v in row.items()})
        elif name == "createIndex":
            table = self.table(op["table"], where)
            self.add_index(table, op["index"], where)
        elif name == "dropIndex":
            table = self.table(op["table"], where)
            if op["index"] not in table.indexes:
                _fail("integrity", "no index %s on %s" % (op["index"], table.name), where)
            del table.indexes[op["index"]]
        elif name == "setIdentity":
            table = self.table(op["table"], where)
            if table.identity is None or table.identity["column"] != op["column"]:
                _fail("integrity", "%s has no identity on %s" % (table.name, op["column"]), where)
            table.identity_next = op["next"]
        else:  # pragma: no cover - decode_envelope refuses unknown operations
            _fail("unknownOperation", "operation %r" % (name,), where)

    # -- logical state (SPEC.md section 13) ---------------------------------

    def logical_state(self):
        """The logical-state document in check_vectors.normalize input form (rows as arrays)."""
        tables = []
        for table in self.tables.values():
            identity = None
            if table.identity is not None:
                identity = dict(table.identity, next=table.identity_next)
            names = table.column_names
            tables.append(
                {
                    "checks": table.checks,
                    "columns": table.columns,
                    "foreignKeys": table.foreign_keys,
                    "identity": identity,
                    "indexes": list(table.indexes.values()),
                    "name": table.name,
                    "primaryKey": table.primary_key,
                    "rows": [[row[name] for name in names] for _, row in table.slots.values()],
                    "uniques": table.uniques,
                }
            )
        return {"format": "gitdb.logical-state", "formatVersion": 1, "tables": tables}

    def state_digest(self, slow=False):
        """`sha256:` digest of the canonical logical state (SPEC.md section 13).

        The default path serializes each row with the C JSON encoder, which
        writes every value of this domain exactly as RFC 8785 does except a
        float whose Python spelling differs from ECMAScript's or a large
        integer that may need rounding to its shortest decimal spelling.
        Such rows use check_vectors.canonical. Rows are sorted by code point (UTF-8 byte
        order), the rest of each table comes from check_vectors.normalize and
        check_vectors.canonical. `slow=True` uses check_vectors.digest end to
        end; the tests check both agree.
        """
        state = self.logical_state()
        if slow:
            return check_vectors.digest(state)[1]
        canonical = check_vectors.canonical
        parts = []
        for table in sorted(state["tables"], key=lambda t: t["name"].encode("utf-8")):
            rows = sorted(_row_text(row) for row in table["rows"])
            text = canonical(check_vectors.normalize({"tables": [dict(table, rows=[])]})["tables"][0])
            position = text.index('"rows":[]') + len('"rows":[')
            parts.append(text[:position] + ",".join(rows) + text[position:])
        text = '{"format":"gitdb.logical-state","formatVersion":1,"tables":[' + ",".join(parts) + "]}"
        return "sha256:" + hashlib.sha256(text.encode("utf-8")).hexdigest()


def _row_text(row):
    """Canonical JSON of one row array."""
    for value in row:
        if type(value) is int and abs(value) > MAX_SAFE:
            return check_vectors.canonical(row)
        if type(value) is float and abs(value) < 1e-4 and repr(value) != check_vectors.es_number(value):
            return check_vectors.canonical(row)
    return _DUMPS(row)


# --------------------------------------------------------------------------
# Sources
# --------------------------------------------------------------------------


class DirectorySource:
    """The files of one database prefix (e.g. `<checkout>/gitdb/v1`)."""

    def __init__(self, root):
        self.root = os.path.abspath(root)
        self.bytes_read = 0
        self.files_read = 0
        self.read_ms = 0.0

    def read(self, path):
        full = os.path.join(self.root, *path.split("/"))
        started = time.perf_counter()
        try:
            with open(full, "rb") as handle:
                data = handle.read()
        except (FileNotFoundError, IsADirectoryError, NotADirectoryError):
            return None
        finally:
            self.read_ms += (time.perf_counter() - started) * 1000
        self.bytes_read += len(data)
        self.files_read += 1
        return data

    def list(self):
        if not os.path.isdir(self.root):
            return []
        out = []
        for directory, _, files in os.walk(self.root):
            for name in files:
                full = os.path.join(directory, name)
                out.append(os.path.relpath(full, self.root).replace(os.sep, "/"))
        return sorted(out)


class MemorySource:
    """Stored bytes by path (relative to the database prefix)."""

    def __init__(self, files):
        self.files = dict(files)
        self.bytes_read = 0
        self.files_read = 0
        self.read_ms = 0.0

    def read(self, path):
        data = self.files.get(path)
        if data is not None:
            self.bytes_read += len(data)
            self.files_read += 1
        return data

    def list(self):
        return sorted(self.files)


def fixture_files(database):
    """A published fixture `database` object as stored files (SPEC.md section 2).

    A document is stored as its canonical JSON; a string in place of a
    document is its exact stored bytes (examples/invalid-cases.json).
    """

    def stored(document):
        if isinstance(document, str):
            return document.encode("utf-8")
        return check_vectors.canonical(document).encode("utf-8")

    files = {}
    if "manifest" in database:
        files[MANIFEST_PATH] = stored(database["manifest"])
    for segment, document in database.get("segments", {}).items():
        files[segment_path(segment)] = stored(document)
    if "checkpoint" in database:
        files[CHECKPOINT_HEAD_PATH] = stored(database["checkpoint"])
    for name, document in database.get("pages", {}).items():
        files[page_path(name)] = stored(document)
    return files


# --------------------------------------------------------------------------
# Reader
# --------------------------------------------------------------------------


class Result:
    def __init__(self, replay, manifest, sequence, digest, stats, history):
        self._replay = replay
        self.manifest = manifest
        self.sequence = sequence
        self.state_digest = digest
        self.stats = stats
        self.history = history

    @property
    def tables(self):
        return self._replay.tables

    def logical_state(self):
        return check_vectors.normalize(self._replay.logical_state())

    def summary(self):
        return {
            "checkpoint": self.manifest["journal"]["checkpoint"],
            "history": self.history,
            "ok": True,
            "origin": self.manifest["journal"]["origin"],
            "sequence": self.sequence,
            "stateDigest": self.state_digest,
            "stats": self.stats,
            "tables": [
                {
                    "columns": table.column_names,
                    "indexes": sorted(table.indexes),
                    "keyed": table.keyed,
                    "name": name,
                    "nextRid": table.next_rid,
                    "identityNext": table.identity_next,
                    "rows": table.row_count(),
                }
                for name, table in sorted(self.tables.items())
            ],
        }


def _check_layout(source, manifest):
    """Directory-level rules (SPEC.md section 10 M4/M5, section 12): what may sit under `log/`."""
    paths = source.list()
    log_files = [path for path in paths if path.startswith("log/")]
    if manifest is None:
        if paths:
            _fail("sequence", "the prefix holds database files (%s) but no manifest (M5)" % ", ".join(paths[:3]))
        return
    checkpoint = manifest["journal"]["checkpoint"]
    listed = set(manifest["logSegments"])
    retained_through = None if checkpoint is None else segment_name(checkpoint["sequence"])
    for path in log_files:
        envelope = ENVELOPE_FILE.fullmatch(path)
        if envelope is not None:
            name = envelope.group(1)
            if name not in listed and (retained_through is None or name > retained_through):
                _fail("sequence", "%s is neither listed nor retained at or before the checkpoint" % path)
        elif path == CHECKPOINT_HEAD_PATH or PAGE_FILE.fullmatch(path):
            if checkpoint is None:
                _fail("integrity", "%s is stored but the manifest names no checkpoint" % path)
        elif SQL_SEGMENT_FILE.fullmatch(path):
            _fail("sequence", "a version 3 manifest beside SQL-journal segment %s (mixed history, M4)" % path)
        else:
            _fail("sequence", "unexpected file %s under log/" % path)


def _check_manifest_sequences(manifest):
    """M1-M3 from the manifest alone."""
    sequence = manifest["sequence"]
    segments = manifest["logSegments"]
    checkpoint = manifest["journal"]["checkpoint"]
    for previous, current in zip(segments, segments[1:]):
        if current <= previous:
            _fail("sequence", "logSegments are not strictly increasing (%s then %s)" % (previous, current))
    if sequence == 0 and (segments or checkpoint is not None):
        _fail("sequence", "an empty database (sequence 0) lists journal state")
    base = 0 if checkpoint is None else checkpoint["sequence"]
    if base > sequence:
        _fail("sequence", "checkpoint %d is past the manifest sequence %d" % (base, sequence))
    if segments and int(segments[0]) <= base:
        _fail("sequence", "segment %s is at or before the checkpoint %d" % (segments[0], base))
    if segments and int(segments[-1]) != sequence:
        _fail("sequence", "the last segment %s does not end at the manifest sequence %d" % (segments[-1], sequence))
    if not segments and base != sequence:
        _fail("sequence", "manifest sequence %d but the journal ends at %d" % (sequence, base))


def _load_checkpoint(source, entry, replay, stats):
    data = source.read(CHECKPOINT_HEAD_PATH)
    if data is None:
        _fail("sequence", "the manifest names a checkpoint that is missing")
    if "sha256:" + sha256_hex(data) != entry["digest"]:
        _fail("digest", "checkpoint bytes do not match the manifest digest")
    head = decode_checkpoint(data)
    if head["sequence"] != entry["sequence"] or head["stateDigest"] != entry["stateDigest"]:
        _fail("integrity", "checkpoint does not match its manifest entry")
    pages = {}
    for table_doc in head["tables"]:
        where = "checkpoint table %s" % table_doc["name"]
        schema = table_doc["schema"]
        table = replay.create_table(table_doc["name"], schema, where)
        for index in table_doc["indexes"]:
            replay.add_index(table, index, where)
        if (schema["identity"] is None) != (table_doc["identityNext"] is None):
            _fail("integrity", "%s identity counter does not match its identity" % table.name, where)
        table.identity_next = table_doc["identityNext"]
        if table.keyed != (table_doc["nextRid"] is None):
            _fail("integrity", "%s nextRid does not match its key" % table.name, where)
        for name in table_doc["pages"]:
            page = pages.get(name)
            if page is None:
                page_bytes = source.read(page_path(name))
                if page_bytes is None:
                    _fail("sequence", "checkpoint page %s is missing" % name, where)
                if sha256_hex(page_bytes) != name:
                    _fail("digest", "checkpoint page %s bytes do not match its name" % name, where)
                page = decode_page(page_bytes, "checkpoint page %s" % name)
                pages[name] = page
            for entry_row in page["rows"]:
                replay.place_row(table, dict(entry_row["row"]), entry_row.get("rid"), where, "checkpoint row")
        if table.row_count() != table_doc["rowCount"]:
            _fail("integrity", "%s holds %d rows, rowCount %d" % (table.name, table.row_count(), table_doc["rowCount"]), where)
        if not table.keyed:
            table.next_rid = table_doc["nextRid"]
            if any(rid >= table.next_rid for rid in table.by_identity):
                _fail("integrity", "%s nextRid %d is not past every rid" % (table.name, table.next_rid), where)
    stats["checkpointPages"] = len(pages)
    started = time.perf_counter()
    digest = replay.state_digest()
    stats["checkpointDigestMs"] = (time.perf_counter() - started) * 1000
    if digest != head["stateDigest"]:
        _fail("digest", "checkpoint state %s does not match its stateDigest %s" % (digest, head["stateDigest"]))
    return head["sequence"]


def _replay_envelopes(source, replay, names, base, stats, final=None):
    """Read, verify and apply envelopes in order; returns the last sequence."""
    through = base
    for segment in names:
        what = "segment %s" % segment
        data = source.read(segment_path(segment))
        if data is None:
            _fail("sequence", "%s is missing" % what)
        started = time.perf_counter()
        envelope = decode_envelope(data, what)
        stats["decodeMs"] += (time.perf_counter() - started) * 1000
        if envelope["lastSequence"] != int(segment):
            _fail("sequence", "%s holds lastSequence %d" % (what, envelope["lastSequence"]))
        if envelope["firstSequence"] > envelope["lastSequence"]:
            _fail("sequence", "%s firstSequence %d is after lastSequence %d" % (what, envelope["firstSequence"], envelope["lastSequence"]))
        if envelope["firstSequence"] != through + 1:
            _fail("sequence", "%s starts at %d, expected %d" % (what, envelope["firstSequence"], through + 1))
        started = time.perf_counter()
        for index, op in enumerate(envelope["operations"]):
            replay.apply(op, "%s operations[%d]" % (what, index))
        stats["applyMs"] += (time.perf_counter() - started) * 1000
        stats["envelopes"] += 1
        through = envelope["lastSequence"]
    if final is not None and through != final:
        _fail("sequence", "the journal ends at %d but the manifest sequence is %d" % (through, final))
    return through


def read_database(source, history="tail"):
    """Verify and replay one stored database; returns a `Result` or raises `ReaderError`.

    history:
      "tail"  - SPEC.md section 12: the checkpoint (if any) plus the listed envelopes.
      "full"  - additionally, when the checkpoint's retained envelopes 1..C are all
                stored, replay them from the empty state and require the state
                at C to equal the checkpoint's stateDigest (`digest` otherwise).
      "require-full" - as "full", but refuse (`sequence`) when they are not all stored.
    """
    if history not in ("tail", "full", "require-full"):
        raise ValueError("history must be tail, full or require-full")
    stats = {
        "applyMs": 0.0,
        "bytesRead": 0,
        "decodeMs": 0.0,
        "envelopes": 0,
        "filesRead": 0,
        "operations": 0,
    }
    started = time.perf_counter()
    manifest_bytes = source.read(MANIFEST_PATH)
    if manifest_bytes is None:
        _check_layout(source, None)
        _fail("sequence", "no manifest: not a structured database (an empty prefix is not opened as empty here)")
    manifest = decode_manifest(manifest_bytes)
    _check_layout(source, manifest)
    _check_manifest_sequences(manifest)
    replay = Replay()
    base = 0
    checkpoint = manifest["journal"]["checkpoint"]
    history_report = {"mode": history, "verified": False}
    if checkpoint is not None:
        checkpoint_started = time.perf_counter()
        base = _load_checkpoint(source, checkpoint, replay, stats)
        stats["checkpointMs"] = (time.perf_counter() - checkpoint_started) * 1000
        if history != "tail":
            history_report.update(_verify_retained_history(source, checkpoint, history))
    elif history != "tail":
        history_report.update(verified=True, envelopes=len(manifest["logSegments"]))
    through = _replay_envelopes(source, replay, manifest["logSegments"], base, stats, final=manifest["sequence"])
    digest_started = time.perf_counter()
    digest = replay.state_digest()
    stats["digestMs"] = (time.perf_counter() - digest_started) * 1000
    stats["operations"] = replay.operations
    stats["bytesRead"] = source.bytes_read
    stats["filesRead"] = source.files_read
    stats["readMs"] = source.read_ms
    stats["totalMs"] = (time.perf_counter() - started) * 1000
    stats["rows"] = sum(table.row_count() for table in replay.tables.values())
    return Result(replay, manifest, through, digest, stats, history_report)


def _verify_retained_history(source, checkpoint, history):
    """Replays the envelopes retained at or before the checkpoint from the empty state.

    Used when they form the whole history 1..C (the first starts at 1, the
    last ends at C); its state must equal the checkpoint's stateDigest. Any
    defect in a history that is stored is refused like any other envelope.
    """
    base = checkpoint["sequence"]
    stored = sorted(
        match.group(1) for match in (ENVELOPE_FILE.fullmatch(path) for path in source.list()) if match is not None
    )
    chain = [name for name in stored if int(name) <= base]
    complete = bool(chain) and int(chain[-1]) == base
    if complete:
        first = source.read(segment_path(chain[0]))
        complete = decode_envelope(first, "segment %s" % chain[0])["firstSequence"] == 1
    if not complete:
        if history == "require-full":
            _fail("sequence", "the envelopes before checkpoint %d are not all stored" % base)
        return {"reason": "the envelopes 1..%d are not all stored (%d retained)" % (base, len(chain))}
    full = Replay()
    stats = {"applyMs": 0.0, "decodeMs": 0.0, "envelopes": 0}
    before = source.bytes_read
    _replay_envelopes(source, full, chain, 0, stats, final=base)
    digest = full.state_digest()
    if digest != checkpoint["stateDigest"]:
        _fail("digest", "the retained history replays to %s, the checkpoint holds %s" % (digest, checkpoint["stateDigest"]))
    return {"bytes": source.bytes_read - before, "envelopes": len(chain), "operations": full.operations, "verified": True}


def read_fixture(database, history="tail"):
    return read_database(MemorySource(fixture_files(database)), history=history)


# --------------------------------------------------------------------------
# Conformance over the published fixtures
# --------------------------------------------------------------------------


def conformance(spec_dir):
    """Every normative example, invalid case and digest vector. Returns (failures, report)."""
    failures = []
    report = {"examples": [], "invalidCases": [], "vectors": 0}
    examples_dir = os.path.join(spec_dir, "examples")
    for name in sorted(n for n in os.listdir(examples_dir) if n[:2].isdigit() and n.endswith(".json")):
        with open(os.path.join(examples_dir, name), encoding="utf-8") as handle:
            example = json.load(handle)
        expected = example["expected"]
        try:
            result = read_fixture(example["database"], history="full")
        except ReaderError as error:
            failures.append("%s: refused (%s)" % (name, error))
            continue
        entry = {"name": name, "sequence": result.sequence, "stateDigest": result.state_digest}
        report["examples"].append(entry)
        if result.state_digest != expected["stateDigest"]:
            failures.append("%s: digest %s, expected %s" % (name, result.state_digest, expected["stateDigest"]))
        if result.sequence != expected["sequence"]:
            failures.append("%s: sequence %d, expected %d" % (name, result.sequence, expected["sequence"]))
        if check_vectors.canonical(result.logical_state()) != check_vectors.canonical(check_vectors.normalize(expected["state"])):
            failures.append("%s: logical state differs from the documented state" % name)
    with open(os.path.join(examples_dir, "invalid-cases.json"), encoding="utf-8") as handle:
        cases = json.load(handle)["cases"]
    for case in cases:
        try:
            read_fixture(case["database"])
        except ReaderError as error:
            report["invalidCases"].append({"name": case["name"], "category": error.category})
            if error.category != case["expectedError"]:
                failures.append("%s: %s, expected %s (%s)" % (case["name"], error.category, case["expectedError"], error))
            continue
        failures.append("%s: accepted, expected %s" % (case["name"], case["expectedError"]))
    with open(os.path.join(spec_dir, "vectors", "state-digests.json"), encoding="utf-8") as handle:
        vectors = json.load(handle)["vectors"]
    for vector in vectors:
        text, value = check_vectors.digest(vector["state"])
        if text != vector["canonical"] or value != vector["digest"]:
            failures.append("vector %s differs" % vector["name"])
    report["vectors"] = len(vectors)
    return failures, report


# --------------------------------------------------------------------------
# Command line
# --------------------------------------------------------------------------


def _usage():
    sys.stderr.write(__doc__.split("Command line")[1].split("Exit status")[0])
    return 1


def _print(document):
    sys.stdout.write(json.dumps(document, indent=2, sort_keys=True, ensure_ascii=False) + "\n")


def _refused(error):
    _print({"category": error.category, "message": str(error), "ok": False})
    return 2


def _export_fixture(database, prefix_dir):
    files = fixture_files(database)
    root = os.path.realpath(prefix_dir)
    targets = {}
    for path, data in files.items():
        if path not in (MANIFEST_PATH, CHECKPOINT_HEAD_PATH) and not (
            ENVELOPE_FILE.fullmatch(path) or PAGE_FILE.fullmatch(path)
        ):
            _fail("malformed", "invalid stored fixture path %r" % path)
        target = os.path.realpath(os.path.join(root, *path.split("/")))
        if os.path.commonpath((root, target)) != root:
            _fail("malformed", "fixture path %r resolves outside its output directory" % path)
        targets[target] = data
    for target, data in targets.items():
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with open(target, "wb") as handle:
            handle.write(data)
    return sorted(files)


def main(argv):
    if not argv:
        return _usage()
    command, rest = argv[0], argv[1:]
    history = "tail"
    show_state = False
    args = []
    for arg in rest:
        if arg.startswith("--history="):
            history = arg.split("=", 1)[1]
        elif arg == "--state":
            show_state = True
        elif arg.startswith("--"):
            return _usage()
        else:
            args.append(arg)
    try:
        if command == "replay" and len(args) == 1:
            if not os.path.isdir(args[0]):
                sys.stderr.write("not a directory: %s\n" % args[0])
                return 1
            result = read_database(DirectorySource(args[0]), history=history)
        elif command == "fixture" and len(args) == 1:
            with open(args[0], encoding="utf-8") as handle:
                result = read_fixture(json.load(handle)["database"], history=history)
        elif command == "export" and len(args) == 2:
            with open(args[0], encoding="utf-8") as handle:
                database = json.load(handle)["database"]
            _print({"files": _export_fixture(database, args[1]), "ok": True})
            return 0
        elif command == "conformance" and len(args) <= 1:
            spec_dir = args[0] if args else os.path.join(_HERE, "..", "..", "..", "docs", "structured-journal")
            failures, report = conformance(os.path.normpath(spec_dir))
            for failure in failures:
                sys.stdout.write("FAIL " + failure + "\n")
            sys.stdout.write(
                "%s: %d examples, %d invalid cases, %d vectors\n"
                % ("FAILED" if failures else "ok", len(report["examples"]), len(report["invalidCases"]), report["vectors"])
            )
            return 1 if failures else 0
        else:
            return _usage()
    except ReaderError as error:
        return _refused(error)
    summary = result.summary()
    if show_state:
        summary["state"] = result.logical_state()
    _print(summary)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
