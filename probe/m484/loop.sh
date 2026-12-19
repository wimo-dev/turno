#!/bin/bash
# Throwaway probe: A's own-change test, 10 rounds per block, blocks alternating main and B.
# usage: loop.sh <blocks> (each side runs 10 x blocks rounds). Checkouts: ../main and ../b.
set -u
blocks=${1:-3}
mkdir -p p484-logs
for blk in $(seq 1 "$blocks"); do
  for side in main b; do
    log="$PWD/p484-logs/$side-$blk.log"
    (cd "../$side/packages/browser" && P484_SIDE=$side P484_ROUNDS=10 pnpm exec vitest run test/page-api.test.ts \
      -t "whose checks counted every change had changed it" --retry=0 --silent=false) > "$log" 2>&1
    echo "== $side block $blk exit $?"
    grep -a "^P484 \|Tests  " "$log" | cut -c1-400
    grep -a "^P484TRACE" "$log" | cut -c1-20000
    grep -aE "AssertionError|Error:" "$log" | head -5
  done
done
for side in main b; do
  ok=$(cat p484-logs/$side-*.log | grep -ac "^P484 A $side .* ok |")
  bad=$(cat p484-logs/$side-*.log | grep -ac "^P484 A $side .* FAIL |")
  failed=$(cat p484-logs/$side-*.log | grep -aE "Tests  " | sed -E 's/.* ([0-9]+) failed.*/\1/;t;s/.*/0/' | paste -sd+ | bc)
  echo "COUNT $side: rounds ok $ok, FAIL $bad, vitest failed tests $failed"
done
