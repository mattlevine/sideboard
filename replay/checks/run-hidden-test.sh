#!/bin/sh
# Shared by the replay checks that run a test the real fix added. Copies that
# test from the fix commit into the agent's workspace under a name the agent
# never saw, runs it with vitest in its package, and passes only when exactly
# one test ran and passed (a filter that matched nothing, or a file that failed
# to import, also exits 0). The copy is removed afterwards.
#
# Usage: run-hidden-test.sh <fix commit> <test path at that commit> <package dir> <copy path in the package> [vitest args...]
set -u
commit=$1 src=$2 pkg=$3 copy=$4
shift 4
dir="$(pwd)/$pkg"
report=$(mktemp)
trap 'rm -f "$dir/$copy" "$report"' EXIT
git show "$commit:$src" > "$dir/$copy" || exit 2
(cd "$dir" && pnpm exec vitest run "$copy" "$@" \
  --reporter=default --reporter=json --outputFile.json="$report") 2>&1 | tail -n 30
node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.exit(r.numPassedTests === 1 && r.numFailedTests === 0 ? 0 : 1)' "$report"
