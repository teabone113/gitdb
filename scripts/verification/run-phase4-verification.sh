#!/bin/sh
# Phase 4 (#25) verification and benchmark runner (#33): every hermetic
# measurement of docs/multi-ref/VERIFICATION.md, one after another (never
# concurrently, so no benchmark disturbs another), into evidence/verification/.
# Local `file://` bare remotes only; no credential, no network.
#
#   corepack pnpm build && sh scripts/verification/run-phase4-verification.sh [step ...]
#
# Steps (default: all, in this order): repro full-ref matrix tasks factory
# publication recovery transport localfirst. Each step's console output goes
# to evidence/verification/<step>.log. A step that fails is recorded and the
# runner continues. The F1 reproducer returns nonzero if a healthy open fails.
#
# The live GitHub subset is separate and opt-in (read-only reuse of the #28
# probe refs in the private teabone113/gitdb_store; see VERIFICATION.md):
#   GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
#     node scripts/multi-ref/probe-github-multi-ref.mjs --run-id <id> \
#       --reuse-run 20261129T0330Z-multiref --refs 5 --samples 5 --out evidence/verification
set -u
OUT=evidence/verification
mkdir -p "$OUT"
STEPS=${*:-"repro full-ref matrix tasks factory publication recovery transport localfirst"}
status=0
for step in $STEPS; do
  echo "== $step $(date -u +%Y-%m-%dT%H:%M:%SZ) $(git rev-parse HEAD)" | tee -a "$OUT/runner.log"
  case "$step" in
    repro)
      node scripts/multi-ref/repro-batch-open-group-block-race.mjs --refs 10 --rounds 40 \
        > "$OUT/repro-batch-open-group-block-race-$(git rev-parse --short HEAD).json" 2> "$OUT/repro.log" ;;
    full-ref)
      node scripts/full-ref/bench-full-ref.mjs --samples 31 --warmup 3 --out "$OUT" > "$OUT/full-ref.log" 2>&1 ;;
    matrix)
      node --expose-gc scripts/multi-ref/bench-multi-ref.mjs --populations 100,1000,10000 \
        --selections 1,10,100 --samples 5 --warmup 1 --discovery-samples 21 --out "$OUT" \
        > "$OUT/matrix.log" 2>&1 ;;
    tasks)
      node scripts/revision-aware/run-revision-aware.mjs --target local --sections tasks \
        --task-refs custom --writers 1,4,16 --out "$OUT" > "$OUT/tasks.log" 2>&1 ;;
    factory)
      node scripts/multi-ref/bench-factory.mjs --workers 1,4,16 --tasks 16 --out "$OUT" \
        > "$OUT/factory.log" 2>&1 ;;
    publication)
      node scripts/multi-ref/bench-group-publication.mjs --samples 21 --warmup 3 --out "$OUT" \
        > "$OUT/publication.log" 2>&1 ;;
    recovery)
      node scripts/multi-ref/bench-group-recovery.mjs --samples 15 --warmup 2 --out "$OUT" \
        > "$OUT/recovery.log" 2>&1 ;;
    transport)
      node scripts/multi-ref/check-group-transport.mjs --out "$OUT" > "$OUT/transport.log" 2>&1 ;;
    localfirst)
      node scripts/local-first/run-local-first.mjs --target local --profiles p1-small \
        --sections factory --out "$OUT" > "$OUT/localfirst.log" 2>&1 ;;
    *) echo "unknown step $step" >&2; exit 2 ;;
  esac
  code=$?
  echo "== $step exit $code $(date -u +%Y-%m-%dT%H:%M:%SZ)" | tee -a "$OUT/runner.log"
  [ "$code" -ne 0 ] && status=1
done
exit $status
