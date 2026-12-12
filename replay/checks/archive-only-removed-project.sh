#!/bin/sh
# Pass check for replay task archive-only-removed-project (PR #273).
# Runs the test that PR added, taken from the merge commit, against the
# agent's code.
exec sh "$(dirname "$0")/run-hidden-test.sh" e5f38bc4 packages/core/src/store/workspaces.test.ts \
  packages/core src/store/replay-check-archive.test.ts -t 'archives only the project being removed'
