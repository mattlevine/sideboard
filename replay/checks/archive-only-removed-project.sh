#!/bin/sh
# Pass check for replay task archive-only-removed-project (PR #273).
# Runs the test that PR added, taken from the merge commit, against the
# agent's code. The copy is hidden from the agent and removed afterwards.
set -u
root=$(pwd)
copy="$root/packages/core/src/store/replay-check-archive.test.ts"
git show e5f38bc4:packages/core/src/store/workspaces.test.ts > "$copy" || exit 2
trap 'rm -f "$copy"' EXIT
raw=$(cd "$root/packages/core" && NO_COLOR=1 pnpm exec vitest run src/store/replay-check-archive.test.ts \
  -t 'archives only the project being removed' 2>&1)
status=$?
# Strip color codes in case the runner colors anyway (BSD sed has no \x1b).
esc=$(printf '\033')
out=$(printf '%s' "$raw" | sed "s/${esc}\[[0-9;]*m//g")
printf '%s\n' "$out" | tail -n 30
# A filter that matched nothing would also exit 0.
[ "$status" -eq 0 ] && printf '%s' "$out" | grep -Eq 'Tests +1 passed'
