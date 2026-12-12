#!/bin/sh
# Pass check for replay task peer-note-line (PR #491, commit bdd780c9).
# Runs the component test that commit added against the agent's code.
exec sh "$(dirname "$0")/run-hidden-test.sh" bdd780c9 apps/desktop/src/renderer/src/components/PeerNoteLine.test.tsx \
  apps/desktop src/renderer/src/components/replay-check-peer-note-line.test.tsx
