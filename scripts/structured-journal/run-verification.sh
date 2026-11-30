#!/bin/sh
# Phase 5 final verification runner (#38): every hermetic measurement and gate
# of docs/structured-journal/VERIFICATION.md, one after another (never
# concurrently, so no benchmark disturbs another), into
# evidence/structured-journal/verification/. Local `file://` bare remotes only;
# no credential, no network remote, no live GitHub.
#
#   corepack pnpm build && sh scripts/structured-journal/run-verification.sh [step ...]
#
# Steps (default: all, in this order): python replay capture-path
# capture-execpath capture-execpath-every capture-path-every gate pack. Each
# step's console output goes to <out>/<step>.log; runner.log records the
# revision and UTC time of every step. A failing step is recorded and the
# runner continues.
set -u
OUT=evidence/structured-journal/verification
mkdir -p "$OUT"
REV=$(git rev-parse HEAD)
STEPS=${*:-"python replay capture-path capture-execpath capture-execpath-every capture-path-every gate pack"}
status=0
for step in $STEPS; do
  echo "== $step $(date -u +%Y-%m-%dT%H:%M:%SZ) $REV load:$(sysctl -n vm.loadavg)" | tee -a "$OUT/runner.log"
  case "$step" in
    python)
      { python3 -I -m unittest discover -s scripts/structured-journal/reader -p 'test_*.py' -v &&
        python3 -I scripts/structured-journal/reader/gitdb_structured_reader.py conformance docs/structured-journal; } \
        > "$OUT/python.log" 2>&1 ;;
    replay)
      node scripts/structured-journal/run-replay.mjs --rev "$REV" --rows 100,10000,100000 \
        --segments 10,100,1000 --open-samples 7,7,5 --isolated-iterations 9,7,3 \
        --out "$OUT/replay-local.json" > "$OUT/replay.log" 2>&1 ;;
    capture-path)
      node scripts/structured-journal/run-capture.mjs --rev "$REV" --rows 100,10000,100000 \
        --mutations 1,10,100 --write-samples 9 --capture-samples 9 \
        --out "$OUT/capture-path-never-local.json" > "$OUT/capture-path.log" 2>&1 ;;
    capture-execpath)
      node scripts/structured-journal/run-capture.mjs --rev "$REV" --rows 100 \
        --mutations 1,10,100 --write-samples 15 --capture-samples 9 --git-binary exec-path \
        --out "$OUT/capture-execpath-never-100-local.json" > "$OUT/capture-execpath.log" 2>&1 ;;
    capture-execpath-every)
      node scripts/structured-journal/run-capture.mjs --rev "$REV" --rows 100 \
        --mutations 1,10,100 --write-samples 15 --capture-samples 9 --git-binary exec-path \
        --policy everyMutation \
        --out "$OUT/capture-execpath-everymutation-100-local.json" \
        > "$OUT/capture-execpath-every.log" 2>&1 ;;
    capture-path-every)
      node scripts/structured-journal/run-capture.mjs --rev "$REV" --rows 100,10000 \
        --mutations 1,10,100 --write-samples 9 --capture-samples 9 --policy everyMutation \
        --out "$OUT/capture-path-everymutation-local.json" > "$OUT/capture-path-every.log" 2>&1 ;;
    gate)
      GITDB_BENCH_ROWS=250 corepack pnpm benchmark:gate > "$OUT/gate.log" 2>&1 ;;
    pack)
      corepack pnpm pack:dry-run > "$OUT/pack.log" 2>&1 ;;
    *) echo "unknown step $step" >&2; exit 2 ;;
  esac
  code=$?
  echo "== $step exit $code $(date -u +%Y-%m-%dT%H:%M:%SZ) load:$(sysctl -n vm.loadavg)" | tee -a "$OUT/runner.log"
  [ "$code" -ne 0 ] && status=1
done
exit $status
