#!/usr/bin/env bash
# Open web egress on one real, throwaway Sprite (docs/system/self-hosted-cloud.md §21.5):
#
#   SPRITES_ORG=<slug> bash scripts/cloud-sec/sprites-egress.sh            # one run
#   SPRITES_ORG=<slug> bash scripts/cloud-sec/sprites-egress.sh cleanup    # finish an interrupted run's cleanup
#   SPRITES_ORG=<slug> bash scripts/cloud-sec/sprites-egress.sh verify [<since ISO>]   # no sbeg- Sprite or probe token left; usage (default: last 24 h)
#
# One Sprite `sbeg-<hex>` (1 CPU, 1 GB, a 100-cent spend limit) with the workspace policy `allow *` and
# no cloud host. The shipped Sprite firewall, stub and egress proxy run in it (testing/sprites-egress-probe.ts),
# and the checks run as agent, egress and root (testing/sprites-egress-run.ts), within a 30-minute deadline.
# The Sprite's name is recorded before it is created. However the run ends (an error, the deadline, or
# INT/TERM/HUP to this script or the run), the cleanup destroys it with retries and revokes each probe
# token; this script's trap runs the cleanup again and exits non-zero if it is incomplete. Uses the
# person's Fly login; prints no token. A few cents at list prices.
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
RUN="$STATE/sprites-egress-run.cjs"
case "${1:-run}" in
  verify) exec node "$RUN" verify - "$SPRITES_ORG" "${2:-}" ;;
  cleanup) exec node "$RUN" cleanup "$STATE" "$SPRITES_ORG" ;;
  run) ;;
  *) echo "usage: SPRITES_ORG=<slug> sprites-egress.sh [run|cleanup|verify [<since ISO>]]" >&2; exit 2 ;;
esac

# The run goes in the background so a signal to this script is handled at once (bash defers a trap
# until a foreground child exits). On any end, stop the run, let its own cleanup finish, then run the
# cleanup again: it is a no-op when the first one succeeded, and the exit is non-zero when it fails.
rc=0
child=
finish() {
  trap - EXIT INT TERM HUP
  if [ -n "$child" ]; then
    kill -TERM "$child" 2>/dev/null || true
    wait "$child" 2>/dev/null || true
  fi
  node "$RUN" cleanup "$STATE" "$SPRITES_ORG" || rc=1
  exit "$rc"
}
trap finish EXIT
trap 'rc=130; exit 130' INT
trap 'rc=143; exit 143' TERM
trap 'rc=129; exit 129' HUP
node "$RUN" run "$STATE" "$SPRITES_ORG" &
child=$!
wait "$child" || rc=$?
child=
exit "$rc"
