#!/usr/bin/env bash
# Fork-only (Walkup HQ): Budget test coverage against the goals in
# specs/household-finance/4-test-plan.md, section 2. Not part of scripts/check.sh (an upstream file);
# run it before landing each Budget lane. Uses Node's built-in coverage, no new dependency.
#
# Thresholds are checked per group, so "pure modules >= 95%" isn't diluted by the rest:
#   pure    server/src/budget/{math,classify,apply,transfers,guard}.ts   lines 95, branches 90
#   server  other server/src/budget/** and server/src/routes/budget*.ts  lines 85, branches 75
#   web     web/src/{budget,budget-session,budget-api,budget-math,budget-bank}.ts lines 85, branches 75
#   overall all Budget code (server)                                     lines 80
# A group with no Budget tests or no Budget source files yet is skipped with a note (exit 0), so the
# script is safe to run from the first task (an empty coverage report would otherwise read as 100%).
# Usage: scripts/budget-coverage.sh [server|web]   (default: both)
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
which=${1:-all}
failed=0
ran=0

# run <dir> <label> <lines> <branches|""> <test glob> <include glob>...
run() {
  local dir=$1 label=$2 lines=$3 branches=$4 tests=$5; shift 5
  local files=() inc=() imp=()
  # shellcheck disable=SC2206
  files=($(cd "$dir" && ls $tests 2>/dev/null || true))
  if [ ${#files[@]} -eq 0 ]; then echo "== $label: no Budget tests yet, skipped"; return; fi
  local pattern found=0
  for pattern in "$@"; do
    inc+=(--test-coverage-include="$pattern")
    (cd "$dir" && compgen -G "${pattern//\*\*/*}" >/dev/null) && found=1
  done
  if [ $found -eq 0 ]; then echo "== $label: no Budget source files yet, skipped"; return; fi
  [ "$dir" = server ] && imp=(--import ./test/offline.ts)
  local args=(--test ${imp[@]+"${imp[@]}"} --experimental-test-coverage "${inc[@]}" --test-coverage-lines="$lines")
  [ -n "$branches" ] && args+=(--test-coverage-branches="$branches")
  echo "== $label: lines >= $lines%${branches:+, branches >= $branches%}"
  ran=1
  (cd "$dir" && node "${args[@]}" "${files[@]}") || failed=1
}

if [ "$which" = all ] || [ "$which" = server ]; then
  # Overall first (all Budget server code, lines only), then the two stricter groups.
  run server "server, overall" 80 "" 'test/budget-*.test.ts' 'src/budget/**' 'src/routes/budget*.ts'
  run server "server, pure modules" 95 90 'test/budget-*.test.ts' \
    'src/budget/math.ts' 'src/budget/classify.ts' 'src/budget/apply.ts' 'src/budget/transfers.ts' 'src/budget/guard.ts'
  run server "server, the rest" 85 75 'test/budget-*.test.ts' 'src/budget/**' 'src/routes/budget*.ts'
fi
if [ "$which" = all ] || [ "$which" = web ]; then
  run web "web logic" 85 75 'test/budget*.test.ts' \
    'src/budget.ts' 'src/budget-session.ts' 'src/budget-api.ts' 'src/budget-math.ts' 'src/budget-bank.ts'
fi

[ $failed -eq 0 ] || { echo "Budget coverage is below the goals (test plan, section 2)."; exit 1; }
[ $ran -eq 1 ] && echo "Budget coverage meets the goals." || echo "No Budget tests to measure yet."
