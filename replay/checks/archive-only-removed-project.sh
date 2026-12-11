#!/bin/sh
# Pass check for replay task archive-only-removed-project (PR #273).
# Runs the test that PR added, taken from the merge commit, against the
# agent's code. The copy is hidden from the agent and removed afterwards.
set -u
root=$(pwd)
copy="$root/packages/core/src/store/replay-check-archive.test.ts"
report=$(mktemp)
git show e5f38bc4:packages/core/src/store/workspaces.test.ts > "$copy" || exit 2
trap 'rm -f "$copy" "$report"' EXIT
(cd "$root/packages/core" && pnpm exec vitest run src/store/replay-check-archive.test.ts \
  -t 'archives only the project being removed' \
  --reporter=default --reporter=json --outputFile.json="$report") 2>&1 | tail -n 30
# Exactly that one test ran and passed (a filter that matched nothing would also exit 0).
node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.exit(r.numPassedTests === 1 && r.numFailedTests === 0 ? 0 : 1)' "$report"
