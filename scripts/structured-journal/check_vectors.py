"""Independent check of the structured journal logical-state digests (#34).

Implements the normalization of docs/structured-journal/SPEC.md ("Logical
state and digests") and RFC 8785 canonical JSON with the Python standard
library only, without reading the TypeScript or JavaScript implementation,
then verifies every published digest vector and every example's documented
state digest.

    python3 -I scripts/structured-journal/check_vectors.py docs/structured-journal
"""

import decimal
import hashlib
import json
import math
import os
import sys


def es_number(value):
    """ECMAScript Number::toString for a finite binary64 (RFC 8785 section 3.2.2.3)."""
    number = float(value)
    if not math.isfinite(number):
        raise ValueError("non-finite number")
    if number == 0:
        if math.copysign(1.0, number) < 0:
            raise ValueError("negative zero must be tagged")
        return "0"
    sign = "-" if number < 0 else ""
    digits_tuple = decimal.Decimal(repr(abs(number))).as_tuple()
    digits = "".join(str(d) for d in digits_tuple.digits).rstrip("0")
    exponent = digits_tuple.exponent + (len(digits_tuple.digits) - len(digits))
    k = len(digits)
    n = exponent + k
    if k <= n <= 21:
        text = digits + "0" * (n - k)
    elif 0 < n <= 21:
        text = digits[:n] + "." + digits[n:]
    elif -6 < n <= 0:
        text = "0." + "0" * (-n) + digits
    else:
        e = n - 1
        mantissa = digits if k == 1 else digits[0] + "." + digits[1:]
        text = mantissa + "e" + ("+" if e >= 0 else "-") + str(abs(e))
    return sign + text


def es_string(text):
    for char in text:
        if 0xD800 <= ord(char) <= 0xDFFF:
            raise ValueError("lone surrogate")
    return json.dumps(text, ensure_ascii=False)


def canonical(value):
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, (int, float)):
        return es_number(value)
    if isinstance(value, str):
        return es_string(value)
    if isinstance(value, list):
        return "[" + ",".join(canonical(item) for item in value) + "]"
    if isinstance(value, dict):
        names = sorted(value.keys(), key=lambda name: name.encode("utf-16-be"))
        return "{" + ",".join(es_string(name) + ":" + canonical(value[name]) for name in names) + "}"
    raise ValueError("not JSON: %r" % (value,))


def utf8(text):
    return text.encode("utf-8")


def sort_canonical(values):
    return sorted(values, key=lambda value: utf8(canonical(value)))


def normalize(state):
    tables = []
    for table in state["tables"]:
        columns = []
        for column in table["columns"]:
            normalized = {
                "name": column["name"],
                "notNull": column.get("notNull") is True,
                "type": column.get("type"),
            }
            if "default" in column:
                normalized["default"] = column["default"]
            columns.append(normalized)
        names = [column["name"] for column in columns]
        rows = []
        for row in table["rows"]:
            if isinstance(row, list):
                values = row
            else:
                values = [row.get(name) for name in names]
            if len(values) != len(names):
                raise ValueError("row width")
            rows.append(values)
        tables.append(
            {
                "checks": sort_canonical(table.get("checks", [])),
                "columns": columns,
                "foreignKeys": sort_canonical(table.get("foreignKeys", [])),
                "identity": table.get("identity"),
                "indexes": sorted(table.get("indexes", []), key=lambda index: utf8(index["name"])),
                "name": table["name"],
                "primaryKey": table.get("primaryKey", []),
                "rows": sort_canonical(rows),
                "uniques": sort_canonical(table.get("uniques", [])),
            }
        )
    tables.sort(key=lambda table: utf8(table["name"]))
    return {"format": "gitdb.logical-state", "formatVersion": 1, "tables": tables}


def digest(state):
    text = canonical(normalize(state))
    return text, "sha256:" + hashlib.sha256(utf8(text)).hexdigest()


def main(spec_dir):
    failures = []
    with open(os.path.join(spec_dir, "vectors", "state-digests.json"), encoding="utf-8") as handle:
        vectors = json.load(handle)["vectors"]
    for vector in vectors:
        text, value = digest(vector["state"])
        if text != vector["canonical"]:
            failures.append("%s: canonical bytes differ" % vector["name"])
        if value != vector["digest"]:
            failures.append("%s: digest differs" % vector["name"])
    examples_dir = os.path.join(spec_dir, "examples")
    examples = sorted(name for name in os.listdir(examples_dir) if name[:2].isdigit())
    for name in examples:
        with open(os.path.join(examples_dir, name), encoding="utf-8") as handle:
            expected = json.load(handle)["expected"]
        if digest(expected["state"])[1] != expected["stateDigest"]:
            failures.append("%s: documented stateDigest differs" % name)
    if failures:
        for failure in failures:
            print("FAIL " + failure)
        return 1
    print("ok: %d vectors, %d example digests" % (len(vectors), len(examples)))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1] if len(sys.argv) > 1 else os.path.join("docs", "structured-journal")))
