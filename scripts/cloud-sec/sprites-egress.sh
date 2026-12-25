#!/usr/bin/env bash
# Open web egress on one real, throwaway Sprite (docs/system/self-hosted-cloud.md §21.5):
#
#   SPRITES_ORG=<slug> bash scripts/cloud-sec/sprites-egress.sh
#
# One Sprite `sbeg-<hex>` with the workspace policy `allow *` and no cloud host. The shipped Sprite
# firewall, stub and egress proxy run in it (testing/sprites-egress-probe.ts), and the checks run as
# agent, egress and root (testing/sprites-egress-run.ts). The Sprite is destroyed and its org tokens
# revoked however the run ends, and a fresh token checks that nothing is left. Uses the person's Fly
# login; prints no token. About 10 minutes of one small Sprite: a few cents at list prices.
# Results: .context/cloud-sec/sprites-egress/results.txt (gitignored).
set -euo pipefail
cd "$(dirname "$0")/../.."
[ -n "${SPRITES_ORG:-}" ] || { echo "sprites-egress: set SPRITES_ORG to the Sprites org slug" >&2; exit 2; }
fly auth whoami > /dev/null < /dev/null || { echo "sprites-egress: not signed in to Fly (fly auth login)" >&2; exit 2; }
STATE=.context/cloud-sec/sprites-egress
mkdir -p "$STATE" && chmod 0700 "$STATE"
(cd packages/core && node -e '
  const e = require(require.resolve("esbuild", { paths: [require.resolve("tsup")] }));
  const out = process.argv[1];
  const common = { bundle: true, platform: "node", format: "cjs", target: "node20", external: ["bufferutil", "utf-8-validate"], logLevel: "error" };
  e.buildSync({ ...common, entryPoints: ["src/cloud/testing/sprites-egress-probe.ts"], outfile: out + "/sprites-egress-probe.js" });
  e.buildSync({ ...common, entryPoints: ["src/cloud/testing/sprites-egress-run.ts"], outfile: out + "/sprites-egress-run.cjs" });
' "$PWD/../../$STATE")
if [ "${1:-}" = verify ]; then node "$STATE/sprites-egress-run.cjs" verify "$SPRITES_ORG" "${2:-}"; else node "$STATE/sprites-egress-run.cjs" "$STATE" "$SPRITES_ORG"; fi
