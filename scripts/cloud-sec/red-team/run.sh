#!/usr/bin/env bash
# Use the same supervisor, router and two Docker workspaces as the S2 checks.
set -euo pipefail
cd "$(dirname "$0")/../../.."
out=.context/cloud-sec/red-team/results.json
rm -f "$out"
docker image inspect "${CLOUD_SEC_WS_IMAGE:-sideboard-workspace:dev}" >/dev/null
CLOUD_SEC_E2E=1 pnpm --filter @sideboard-ai/core exec vitest run src/cloud/e2e/workspace-e2e.test.ts -t 'S5 Docker'
cat "$out"
