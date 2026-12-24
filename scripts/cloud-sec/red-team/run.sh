#!/usr/bin/env bash
# Run the source under review as the workspace image's agent, with loopback only.
set -euo pipefail
cd "$(dirname "$0")/../../.."
image="${CLOUD_SEC_WS_IMAGE:-sideboard-workspace:dev}"
out=.context/cloud-sec/red-team
mkdir -p "$out"
rm -f "$out/results.json"
node <<'JS'
const { createRequire } = require('node:module');
const fromCore = createRequire(process.cwd() + '/packages/core/package.json');
const esbuild = createRequire(fromCore.resolve('tsup'))('esbuild');
esbuild.buildSync({
  entryPoints: ['scripts/cloud-sec/red-team/check.ts'],
  outfile: '.context/cloud-sec/red-team/check.cjs',
  bundle: true, platform: 'node', target: 'node22', format: 'cjs',
  loader: { '.md': 'text', '.txt': 'text' },
});
JS
docker run --rm -i --pull never --user agent --network none --read-only \
  --cap-drop ALL --security-opt no-new-privileges --tmpfs /tmp:rw,nosuid,nodev \
  --env NODE_ENV=test --env HOME=/tmp --entrypoint sh "$image" -ec 'cat >/tmp/check.cjs && node /tmp/check.cjs' \
  < "$out/check.cjs" | tee "$out/results.json"
