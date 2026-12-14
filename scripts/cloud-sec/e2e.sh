#!/usr/bin/env bash
# S1 local Docker e2e (docs/system/self-hosted-cloud.md §16, S1b).
# Builds the cloud host image and runs the container checks against it, then
# prints the full S1 checklist table (in-process checks plus the container run).
# Canary secrets only; nothing is deployed anywhere.
set -euo pipefail
cd "$(dirname "$0")/../.."
IMAGE="${CLOUD_SEC_IMAGE:-sideboard-cloud-host:dev}"
docker build -f apps/cloud-host/Dockerfile -t "$IMAGE" .
CLOUD_SEC_E2E=1 CLOUD_SEC_IMAGE="$IMAGE" node scripts/cloud-sec/checks.mjs --out .context/cloud-sec/s1-checks.md "$@"
