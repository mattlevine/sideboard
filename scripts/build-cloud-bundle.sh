#!/usr/bin/env bash
# The Sprites bundle of one cloud image: its `build` stage's /out, as a .tgz. The
# release workflow attaches both to the GitHub Release, where
# `sideboard cloud deploy` and `upgrade` fetch them.
#   bash scripts/build-cloud-bundle.sh <workspace|cloud-host> <out.tgz>
set -euo pipefail

app=${1:-}
out=${2:-}
case "$app" in
  workspace | cloud-host) ;;
  *) app= ;;
esac
if [ -z "$app" ] || [ -z "$out" ]; then
  echo "usage: scripts/build-cloud-bundle.sh <workspace|cloud-host> <out.tgz>" >&2
  exit 2
fi

root=$(cd "$(dirname "$0")/.." && pwd)
tag="sideboard-$app-bundle-build"
# Sprites are amd64, whatever builds it.
bash "$root/scripts/docker-build-retry.sh" --platform linux/amd64 --target build \
  -f "$root/apps/$app/Dockerfile" -t "$tag" "$root"
docker run --rm --platform linux/amd64 "$tag" tar -czf - -C /out . > "$out"
