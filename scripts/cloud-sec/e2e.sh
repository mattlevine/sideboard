#!/usr/bin/env bash
# Self-hosted cloud local Docker e2e (docs/system/self-hosted-cloud.md §16).
# Builds the cloud host image (S1) and the workspace image (S2), runs the
# container checks against them, and prints the S1 and S2 checklist tables
# (in-process checks plus the container runs) from one test run.
# Canary secrets only; nothing is deployed anywhere.
#   bash scripts/cloud-sec/e2e.sh --slice s1c --s2 s2d
set -euo pipefail
cd "$(dirname "$0")/../.."
IMAGE="${CLOUD_SEC_IMAGE:-sideboard-cloud-host:dev}"
WS_IMAGE="${CLOUD_SEC_WS_IMAGE:-sideboard-workspace:dev}"
# Base images come from ECR Public, pinned by digest, never Docker Hub
# (docs/system/self-hosted-cloud.md §9.3, "Base image registry").
for f in apps/cloud-host/Dockerfile apps/workspace/Dockerfile scripts/cloud-sec/fly-fixture/*.Dockerfile; do
  if bad="$(grep -nE '^[[:space:]]*FROM[[:space:]]' "$f" | grep -vE 'FROM[[:space:]]+public\.ecr\.aws/[^[:space:]]+@sha256:[0-9a-f]{64}([[:space:]]|$)')"; then
    echo "$f: base image must be public.ecr.aws/...@sha256:<digest>:" >&2
    echo "$bad" >&2
    exit 1
  fi
done
bash scripts/docker-build-retry.sh --build-arg HARNESSES=0 -f apps/cloud-host/Dockerfile -t "$IMAGE" .
# The harness CLIs are left out of the test image: the checks run a recorder in their place.
# The Vercel and Supabase CLIs stay: they are run for real against fake vendors (§28).
bash scripts/docker-build-retry.sh --build-arg HARNESSES=0 --build-arg CONNECTION_CLIS=1 -f apps/workspace/Dockerfile -t "$WS_IMAGE" .
CLOUD_SEC_E2E=1 CLOUD_SEC_IMAGE="$IMAGE" CLOUD_SEC_WS_IMAGE="$WS_IMAGE" node scripts/cloud-sec/checks.mjs \
  --out .context/cloud-sec/s1-checks.md --s2-out .context/cloud-sec/s2-checks.md "$@"
