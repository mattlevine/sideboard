#!/usr/bin/env bash
# `docker build`, tried again when the registry fails the base image pull
# (ECR Public answers `429 toomanyrequests` to shared CI runners). Any other
# failure exits at once with docker's status. CI and the release workflow build
# through this; it takes `docker build`'s own arguments.
#   bash scripts/docker-build-retry.sh -f apps/cloud-host/Dockerfile -t <tag> .
# DOCKER_BUILD_ATTEMPTS (5) and DOCKER_BUILD_RETRY_DELAY (15 seconds, doubled
# after each try) bound the wait.
# DOCKER_BUILD_MIRROR (unset) is a second source for the Docker official images,
# by the same digest (mirror.gcr.io/library). Every second try takes each pinned
# `FROM public.ecr.aws/docker/library/...` from it, for when the quota is used up.
set -uo pipefail
attempts="${DOCKER_BUILD_ATTEMPTS:-5}"
delay="${DOCKER_BUILD_RETRY_DELAY:-15}"
# What BuildKit's final `ERROR:` line says when a registry request fails. Only
# that line counts: a build step can print any of these and then fail. The line
# for a failed step quotes its command, so it is dropped too.
pull_error='failed to resolve source metadata for |failed to copy: |toomanyrequests|https://public\.ecr\.aws/v2/'
log="$(mktemp)" || exit 1
trap 'rm -f "$log"' EXIT

mirrored=()
if [ -n "${DOCKER_BUILD_MIRROR:-}" ]; then
  file=Dockerfile
  for ((i = 1; i < $#; i++)); do
    next=$((i + 1))
    [ "${!i}" = -f ] && file="${!next}"
  done
  official=public.ecr.aws/docker/library/
  for ref in $(awk -v p="$official" '$1 == "FROM" && index($2, p) == 1 && $2 ~ /@sha256:/ { print $2 }' "$file" | sort -u); do
    mirrored+=(--build-context "$ref=docker-image://$DOCKER_BUILD_MIRROR/${ref#"$official"}")
  done
fi

for ((try = 1; ; try++)); do
  if ((try % 2 == 0 && ${#mirrored[@]} > 0)); then
    echo "docker-build-retry: taking the base image from $DOCKER_BUILD_MIRROR" >&2
    docker build "${mirrored[@]}" "$@" 2>&1 | tee "$log"
  else
    docker build "$@" 2>&1 | tee "$log"
  fi
  status="${PIPESTATUS[0]}"
  [ "$status" -eq 0 ] && exit 0
  grep '^ERROR: ' "$log" | grep -v 'did not complete successfully' | grep -E "$pull_error" >/dev/null ||
    exit "$status"
  if [ "$try" -ge "$attempts" ]; then
    echo "docker-build-retry: the image pull still failed after $try attempts" >&2
    exit "$status"
  fi
  echo "docker-build-retry: image pull failed (attempt $try of $attempts); retrying in ${delay}s" >&2
  sleep "$delay"
  delay=$((delay * 2))
done
