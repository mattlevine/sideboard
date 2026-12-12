#!/bin/sh
# Pass check for replay task peer-note-line (PR #491, commit bdd780c9).
# Runs the component test that commit added, taken from the fix commit,
# against the agent's code. The copy is hidden from the agent and removed
# afterwards.
set -u
root=$(pwd)
copy="$root/apps/desktop/src/renderer/src/components/replay-check-peer-note-line.test.tsx"
report=$(mktemp)
git show bdd780c9:apps/desktop/src/renderer/src/components/PeerNoteLine.test.tsx > "$copy" || exit 2
trap 'rm -f "$copy" "$report"' EXIT
(cd "$root/apps/desktop" && pnpm exec vitest run src/renderer/src/components/replay-check-peer-note-line.test.tsx \
  --reporter=default --reporter=json --outputFile.json="$report") 2>&1 | tail -n 30
# Exactly that one test ran and passed (a file that failed to import has no passing test).
node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.exit(r.numPassedTests === 1 && r.numFailedTests === 0 ? 0 : 1)' "$report"
