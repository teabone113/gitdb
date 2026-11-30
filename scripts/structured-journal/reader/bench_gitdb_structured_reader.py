"""Benchmark of the independent Python reader (#37) on the #34/#36 replay fixtures.

    corepack pnpm build
    python3 -I scripts/structured-journal/reader/bench_gitdb_structured_reader.py \\
        --rev <sha> [--rows 100,10000,100000] [--segments 10,100,1000] \\
        [--policies never,checkpoint,tail] [--samples 7,7,5] \\
        [--fixtures <dir>] [--out evidence/structured-journal/independent-reader-<date>-local.json]

Fixtures are the #3/#34 commit plan (one keyless `items` table, multi-row
INSERTs then single-row UPDATEs) for every rows x segments x policy, written
by GitDB's own writer exactly as scripts/structured-journal/run-replay.mjs
writes its structured fixtures (write-native-fixtures.mjs `plan`), so the
stored bytes are those #36's isolated replay benchmark read. Policies:
`never` (full journal), `checkpoint` (one checkpoint at the last sequence,
no tail) and `tail` (a checkpoint at 90 % plus a 10 % tail).

Each sample is a fresh `python3 -I` process that reads the database prefix
from disk, verifies it and replays it (SPEC.md section 12), after one
discarded warm-up process per fixture. Recorded per sample: in-process wall
time of `read_database` and its phases, the process's wall time including
interpreter start-up, peak RSS (getrusage), RSS before reading, bytes and
files read. Every sample's state digest must equal (a) the plan's digest
computed here from the plan alone, without the reader or any SQL engine,
(b) the writer's `logicalStateDigest()` and (c) the digest BASELINE.md
publishes for the plan, or the run aborts. Local only: no network, no Git.
"""

import hashlib
import json
import os
import platform
import resource
import subprocess
import sys
import time

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.normpath(os.path.join(HERE, "..", "..", ".."))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.dirname(HERE))
import check_vectors  # noqa: E402
import gitdb_structured_reader as reader  # noqa: E402

sys.path[:2] = []

# BASELINE.md "Full digests" (engine-free digests of the #34 plan).
PUBLISHED = {
    (100, 10): "sha256:6a496b38fa97855aba736ed13bd69c30eecbfa49be031d8065d8e4e05404abcd",
    (100, 100): "sha256:5c44d510863ac83cecaa1be8555f69868aa9f38db588400ee40de0640cb7dde2",
    (100, 1000): "sha256:aaffdcdf74fba455fe960cc0ca88ffee1c152fa3ab0ab9cc90e599309b604f36",
    (10000, 10): "sha256:0dc6a905b8a104ae11c9ff7b9784d7587bc7f5eb9560a66ba2c259e3329e1e61",
    (10000, 100): "sha256:0dc6a905b8a104ae11c9ff7b9784d7587bc7f5eb9560a66ba2c259e3329e1e61",
    (10000, 1000): "sha256:0325877ce34a17a665e3681a70acb1a4202d54456d2dbb84cfc19aab87e4fb88",
    (100000, 10): "sha256:0a69f0700d53a910b38cc899e463d4efc6d47b70e4a34a6728bc29b622987ad7",
    (100000, 100): "sha256:0a69f0700d53a910b38cc899e463d4efc6d47b70e4a34a6728bc29b622987ad7",
    (100000, 1000): "sha256:2e306cb455abfc1063de18e2de078c922af9f0cedb08adf8066813ac3f43ec8d",
}

TEAM_COUNT = 10
FIXTURE_COLUMNS = [
    {"name": "id", "notNull": False, "type": "STRING"},
    {"name": "name", "notNull": False, "type": "STRING"},
    {"name": "team_id", "notNull": False, "type": "STRING"},
    {"name": "revision", "notNull": False, "type": "INT"},
]


def planned_digest(rows, commits):
    """The plan's logical state (scripts/baseline/profiles.mjs commitPlan), from the plan alone."""
    data_commits = commits - 1
    insert_commits = min(data_commits, rows)
    revisions = [0] * rows
    revision = 1
    statements = 1 + sum(1 for c in range(insert_commits) if c * -(-rows // insert_commits) < rows)
    while statements < commits:
        revisions[(revision - 1) % rows] = revision
        revision += 1
        statements += 1
    table_rows = [["p%d" % i, "Item %d" % i, "t%d" % (i % TEAM_COUNT), revisions[i]] for i in range(rows)]
    state = {"tables": [{"name": "items", "columns": FIXTURE_COLUMNS, "rows": table_rows}]}
    return check_vectors.digest(state)[1]


def summarize(values):
    """scripts/baseline/stats.mjs `summarize`: median, nearest-rank p95."""
    ordered = sorted(values)
    n = len(ordered)
    middle = n // 2
    median = (ordered[middle - 1] + ordered[middle]) / 2 if n % 2 == 0 else ordered[middle]
    rank = max(1, -(-95 * n // 100))
    return {"max": ordered[-1], "mean": sum(ordered) / n, "median": median, "min": ordered[0], "n": n, "p95": ordered[rank - 1]}


def rss_bytes(value):
    return value if sys.platform == "darwin" else value * 1024


def child(directory):
    before = rss_bytes(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
    started = time.perf_counter()
    result = reader.read_database(reader.DirectorySource(directory))
    wall = (time.perf_counter() - started) * 1000
    peak = rss_bytes(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
    print(json.dumps({
        "peakRssBytes": peak,
        "rssBeforeBytes": before,
        "sequence": result.sequence,
        "stateDigest": result.state_digest,
        "stats": result.stats,
        "wallMs": wall,
    }))
    return 0


def stored_bytes(directory):
    groups = {}
    for path in reader.DirectorySource(directory).list():
        size = os.path.getsize(os.path.join(directory, *path.split("/")))
        group = "manifest" if path == "manifest.json" else "checkpoint" if path.startswith("log/checkpoint") else "journal" if path.startswith("log/") else "other"
        groups[group] = groups.get(group, 0) + size
    return groups


def measure(directory):
    started = time.perf_counter()
    done = subprocess.run([sys.executable, "-I", os.path.abspath(__file__), "child", directory],
                          capture_output=True, text=True, check=True)
    sample = json.loads(done.stdout.strip().splitlines()[-1])
    sample["processMs"] = (time.perf_counter() - started) * 1000
    return sample


def typescript_isolated(rows, segments, policy):
    """#36's isolated structured replay (TypeScript, from memory) for the same fixture, if recorded."""
    path = os.path.join(REPO, "evidence", "structured-journal", "replay-20261130-local.json")
    if not os.path.exists(path):
        return None
    with open(path, encoding="utf-8") as handle:
        evidence = json.load(handle)
    for fixture in evidence["fixtures"]:
        if (fixture["journal"], fixture["rows"], fixture["segments"], fixture["policy"]) == ("structured", rows, segments, policy):
            return {"revision": evidence["revision"], "totalMs": fixture["isolated"]["summary"]["totalMs"]}
    return None


def parse_args(argv):
    args = {}
    for index in range(0, len(argv), 2):
        if not argv[index].startswith("--") or index + 1 >= len(argv):
            raise SystemExit(__doc__)
        args[argv[index][2:]] = argv[index + 1]
    return args


def main(argv):
    if argv[:1] == ["child"]:
        return child(argv[1])
    args = parse_args(argv)
    if "rev" not in args:
        raise SystemExit("--rev is required\n" + __doc__)
    rows_list = [int(v) for v in args.get("rows", "100,10000,100000").split(",")]
    segments_list = [int(v) for v in args.get("segments", "10,100,1000").split(",")]
    policies = args.get("policies", "never,checkpoint,tail").split(",")
    samples_list = [int(v) for v in args.get("samples", "7,7,5").split(",")]
    if len(samples_list) != len(rows_list):
        raise SystemExit("--samples needs one count per --rows entry")
    fixtures = os.path.abspath(args.get("fixtures", os.path.join(REPO, ".gitdb", "reader-bench-fixtures")))
    os.makedirs(fixtures, exist_ok=True)
    missing = [(r, s) for r in rows_list for s in segments_list for p in policies
               if not os.path.exists(os.path.join(fixtures, "plan-%s-%d-%d.expected.json" % (p, r, s)))]
    if missing:
        rows_needed = sorted({r for r, _ in missing})
        segments_needed = sorted({s for _, s in missing})
        subprocess.run(["node", os.path.join(HERE, "write-native-fixtures.mjs"), "plan", fixtures,
                        "--rows", ",".join(map(str, rows_needed)), "--segments", ",".join(map(str, segments_needed)),
                        "--policies", ",".join(policies)], cwd=REPO, check=True)
    node = subprocess.run(["node", "--version"], capture_output=True, text=True).stdout.strip()
    evidence = {
        "command": ["python3", "-I", "scripts/structured-journal/reader/bench_gitdb_structured_reader.py",
                    *[a if not a.startswith("/") else "<path>" for a in argv]],
        "environment": {
            "cpu": platform.processor() or platform.machine(),
            "machine": platform.machine(),
            "os": "%s %s" % (platform.system(), platform.release()),
            "python": platform.python_version(),
            "fixtureWriterNode": node,
        },
        "fixtures": [],
        "method": {
            "sample": "fresh python3 -I process per sample, reading the database prefix from local disk; one discarded warm-up per fixture",
            "digests": "every sample must equal the plan digest computed from the plan alone, the writer's logicalStateDigest() and BASELINE.md",
            "fixtures": "write-native-fixtures.mjs plan: GitDb structured mode on the run-replay.mjs in-memory structured store",
        },
        "revision": args["rev"],
    }
    for rows, samples_n in zip(rows_list, samples_list):
        for segments in segments_list:
            expected = planned_digest(rows, segments)
            if PUBLISHED.get((rows, segments), expected) != expected:
                raise SystemExit("plan digest %s differs from BASELINE.md for %dx%d" % (expected, rows, segments))
            for policy in policies:
                name = "plan-%s-%d-%d" % (policy, rows, segments)
                directory = os.path.join(fixtures, name)
                with open(directory + ".expected.json", encoding="utf-8") as handle:
                    writer = json.load(handle)
                if writer["stateDigest"] != expected:
                    raise SystemExit("%s: writer digest %s, plan %s" % (name, writer["stateDigest"], expected))
                measure(directory)  # warm-up
                samples = []
                for _ in range(samples_n):
                    sample = measure(directory)
                    if sample["stateDigest"] != expected or sample["sequence"] != segments:
                        raise SystemExit("%s: replayed %s at %d" % (name, sample["stateDigest"], sample["sequence"]))
                    samples.append(sample)
                pick = lambda read: summarize([read(s) for s in samples])  # noqa: E731
                stat = lambda field: pick(lambda s: s["stats"].get(field, 0.0))  # noqa: E731
                with open(os.path.join(directory, "manifest.json"), "rb") as handle:
                    manifest = json.loads(handle.read())
                entry = {
                    "bytesRead": sorted({s["stats"]["bytesRead"] for s in samples}),
                    "checkpoint": manifest["journal"]["checkpoint"],
                    "filesRead": sorted({s["stats"]["filesRead"] for s in samples}),
                    "listedSegments": len(manifest["logSegments"]),
                    "name": name,
                    "operations": samples[0]["stats"]["operations"],
                    "policy": policy,
                    "rows": rows,
                    "samples": samples,
                    "segments": segments,
                    "stateDigest": expected,
                    "storedBytes": stored_bytes(directory),
                    "summary": {
                        "applyMs": stat("applyMs"),
                        "checkpointMs": stat("checkpointMs"),
                        "decodeMs": stat("decodeMs"),
                        "digestMs": stat("digestMs"),
                        "peakRssMiB": pick(lambda s: s["peakRssBytes"] / 1024 ** 2),
                        "processMs": pick(lambda s: s["processMs"]),
                        "readMs": stat("readMs"),
                        "rssBeforeMiB": pick(lambda s: s["rssBeforeBytes"] / 1024 ** 2),
                        "wallMs": pick(lambda s: s["wallMs"]),
                        "wallExcludingReadMs": pick(lambda s: s["wallMs"] - s["stats"]["readMs"]),
                    },
                    "typescriptIsolated": typescript_isolated(rows, segments, policy),
                    "writerStateDigest": writer["stateDigest"],
                }
                evidence["fixtures"].append(entry)
                m = entry["summary"]
                print("%s: wall %.1f/%.1f ms (read %.1f, decode %.1f, apply %.1f, checkpoint %.1f, digest %.1f), process %.1f ms, peak RSS %.1f MiB, %s bytes read, n=%d"
                      % (name, m["wallMs"]["median"], m["wallMs"]["p95"], m["readMs"]["median"], m["decodeMs"]["median"],
                         m["applyMs"]["median"], m["checkpointMs"]["median"], m["digestMs"]["median"],
                         m["processMs"]["median"], m["peakRssMiB"]["median"], entry["bytesRead"], len(samples)), flush=True)
    out = args.get("out", os.path.join(REPO, "evidence", "structured-journal", "independent-reader-%s.json" % args["rev"]))
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, "w", encoding="utf-8") as handle:
        handle.write(json.dumps(evidence, indent=2, sort_keys=True) + "\n")
    print("wrote", os.path.relpath(out, REPO))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
