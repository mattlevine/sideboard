#!/usr/bin/env bash
# The disposable, credential-free Sprites fixture: S2's and S4's checks remapped to Sprites,
# on a real Sprites org (docs/system/self-hosted-cloud.md §21.13, phase 3).
#
#   SPRITES_ORG=<slug> bash scripts/cloud-sec/sprites-fixture.sh up     # the stack (prints the estimate first)
#   SPRITES_ORG=<slug> bash scripts/cloud-sec/sprites-fixture.sh run    # the checks (testing/sprites-fixture-checks.ts)
#   SPRITES_ORG=<slug> bash scripts/cloud-sec/sprites-fixture.sh down   # destroy, revoke, verify the org is clean
#   SPRITES_ORG=<slug> bash scripts/cloud-sec/sprites-fixture.sh all    # up, run, and always down (trap)
#
# The stack, all named `sbsp-<hex>`:
# - In the Sprites org: a stack root org token minted with the person's Fly login (description
#   `sbsp fixture <stack> …`), the release template `<stack>-ws-tpl-r1` from this commit's workspace
#   bundle, the host, fork and usage tokens minted under the root, and one `custom_api` connector for
#   project /a holding a canary (SBX_CANARY_…) and pointed at postman-echo.com, so the checks can read
#   what the gateway sent. Workspaces and probe Sprites are forks or creates under the stack's names.
# - The host Sprite `<stack>-host` (§21.24), deployed by the production adapter (sprites/host-fly.ts):
#   never idle, private, this commit's fixture-host bundle (testing/sprites-fixture-host.ts: core's cloud
#   host, Sprites pool and router on the `link` service) checked and installed by the real setup, run
#   as `sbhost` behind its firewall, with the three Sprites tokens in its root-only env file; and the one
#   grant `<stack>-link` from the stack's workspaces to it. Nothing runs on Fly Machines.
# No real API key, OAuth grant or GitHub credential enters any of it.
#
# State, tokens (0600) and results are kept under .context/cloud-sec/sprites-fixture/ (gitignored).
# `down` removes only this run's resources (review blocker 3): the Sprites under its random stack
# prefix (the host Sprite included), its grant, its recorded connector, and the tokens that name its
# stack (verifying with a fresh one, revoked last); it fails unless none of them is left. Another
# `sbsp-` stack in the same org is never touched. `all` arms its trap only after the preflight.
set -euo pipefail
cd "$(dirname "$0")/../.."
ROOT="$PWD"
STATE="${SPRITES_FIXTURE_STATE:-$ROOT/.context/cloud-sec/sprites-fixture}"
BIN="$STATE/bin"
SPRITES_ORG="${SPRITES_ORG:-}"
mkdir -p "$STATE" "$BIN"
chmod 0700 "$STATE"

[ -n "$SPRITES_ORG" ] || { echo "sprites-fixture: set SPRITES_ORG to the Sprites org slug" >&2; exit 2; }

say() { printf '[sprites-fixture] %s\n' "$*"; }
flyq() { fly "$@" < /dev/null; }
json_get() { node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const v=process.argv[2].split(".").reduce((o,k)=>o==null?o:o[k],s);console.log(v??"")' "$1" "$2" 2>/dev/null || true; }
state_get() { json_get "$STATE/sprites-state.json" "$1"; }
state_set() {
  node -e 'const fs=require("fs");const f=process.argv[1];const s=fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):{};s[process.argv[2]]=process.argv[3];fs.writeFileSync(f,JSON.stringify(s,null,2)+"\n",{mode:0o600})' "$STATE/sprites-state.json" "$1" "$2"
}
ops() { node "$BIN/sprites-fixture-ops.cjs" "$1" "$STATE"; }

estimate() {
  cat <<'EOF'
[sprites-fixture] Estimate for one run (about 60 minutes from up to down), list prices:
  host Sprite      never idle, ~0.6 GiB in use, ~1 h (§21.24: ~$0.017/h)  $0.02
  template         one Sprite, ~10 min of setup, then a checkpoint          $0.02
  workspaces       2-3 Sprites, ~45 min running each (CPU, memory, disk)    $0.30
  probes, forks    3 short-lived Sprites                                    $0.02
  connector calls  a dozen requests to postman-echo.com                     $0
  total            about $0.37; the run stops itself if this stack's usage passes SPRITES_FIXTURE_GUARD_CENTS (default 150, a $2 cap)
EOF
}

build() {
  say "bundling the fixture's Mac side, the in-Sprite probe and the host Sprite's harness"
  (cd packages/core && node -e '
    const e = require(require.resolve("esbuild", { paths: [require.resolve("tsup")] }));
    const out = process.argv[1];
    const common = { bundle: true, platform: "node", format: "cjs", target: "node20", external: ["bufferutil", "utf-8-validate"], logLevel: "error" };
    e.buildSync({ ...common, entryPoints: ["src/cloud/testing/sprites-fixture-ops.ts"], outfile: out + "/sprites-fixture-ops.cjs" });
    e.buildSync({ ...common, entryPoints: ["src/cloud/testing/sprites-fixture-probe.ts"], outfile: out + "/sprites-fixture-probe.js" });
    e.buildSync({ ...common, external: [...common.external, "better-sqlite3"], entryPoints: ["src/cloud/testing/sprites-fixture-host.ts"], outfile: out + "/host/dist/index.js" });
    // S3b check 5 (H-7, H-8): the shipped connector child, bundled alone as apps/cloud-host/tsup.config.ts does.
    e.buildSync({ ...common, target: "node22", entryPoints: ["src/cloud/connector/child-main.ts"], outfile: out + "/host/dist/connector-child.cjs" });
  ' "$BIN")
  # And the shipped launcher, unpatched: the host's real setup installs it and its one sudoers rule from the bundle.
  cp apps/cloud-host/connector-launch.sh "$BIN/host/connector-launch.sh"
  cp "$BIN/sprites-fixture-probe.js" "$STATE/sprites-fixture-probe.js"
  # The host bundle as deploy installs one: a .tgz with dist/index.js, whose SHA-256 the setup checks (T10).
  tar -czf "$STATE/host-bundle.tgz" -C "$BIN/host" dist connector-launch.sh
  if [ "${SPRITES_FIXTURE_SKIP_BUILD:-}" != "1" ] || [ ! -f "$STATE/workspace-bundle.tgz" ]; then
    say "building the workspace bundle (linux/amd64, apps/workspace's build stage)"
    docker buildx build --platform linux/amd64 --load --target build -f apps/workspace/Dockerfile -t sideboard-workspace-build:sprites-fixture . > /dev/null
    docker run --rm --platform linux/amd64 sideboard-workspace-build:sprites-fixture tar -czf - -C /out . > "$STATE/workspace-bundle.tgz"
  fi
  say "workspace bundle $(du -h "$STATE/workspace-bundle.tgz" | cut -f1), sha256 $(shasum -a 256 "$STATE/workspace-bundle.tgz" | cut -c1-16)…"
}

# Before anything is made, and before `all` arms its trap (review blocker 3): a failure here tears nothing down.
preflight() {
  flyq auth whoami > /dev/null || { echo "sprites-fixture: not signed in to Fly (fly auth login)" >&2; exit 2; }
  if [ -n "$(state_get stack)" ]; then
    echo "sprites-fixture: $(state_get stack) is still recorded here; run down first (it removes only that run's resources)" >&2
    exit 2
  fi
}

up() {
  estimate
  rm -f "$STATE/sprites-state.json" "$STATE/sprites-results.json" "$STATE/sprites-down.json"
  local stack
  stack="sbsp-$(openssl rand -hex 3)"
  state_set stack "$stack"; state_set org "$SPRITES_ORG"; state_set release r1
  state_set startedAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  build
  say "Sprites: stack root, template, tokens, the canary connector, the host Sprite and its link grant for $stack"
  ops up
  say "up: $stack (host Sprite $(state_get host))"
}

run() {
  [ -f "$STATE/sprites-state.json" ] || { echo "sprites-fixture: no stack; run up first" >&2; exit 2; }
  ops run
  node -e '
    const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const rows = Object.entries(r.results);
    console.log(`[sprites-fixture] ${rows.filter(([, v]) => v.sprites === "pass").length}/${rows.length} pass in ${r.minutes} min`);
    for (const [id, v] of rows) if (v.sprites !== "pass") console.log(`[sprites-fixture] FAIL ${id}: ${v.note}`);
  ' "$STATE/sprites-results.json"
}

down() {
  # Also to a file: a trap's output can outlive the job's log.
  exec > >(tee -a "$STATE/down.log") 2>&1
  say "down: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  # Only what this run recorded (review blocker 3): its stack. Another sbsp- stack is never touched.
  local stack
  stack="$(state_get stack)"
  if [ -z "$stack" ]; then say "nothing recorded here; nothing to tear down"; return 0; fi
  # Sprites: the host's log first, then destroy, delete, revoke, verify (testing/sprites-fixture-ops.ts). The state file keeps no token after this.
  if [ -f "$STATE/sprites-state.json" ]; then
    [ -f "$BIN/sprites-fixture-ops.cjs" ] || build
    ops down
    node -e 'const fs=require("fs");const f=process.argv[1];const s=JSON.parse(fs.readFileSync(f,"utf8"));delete s.tokens;fs.writeFileSync(f,JSON.stringify(s,null,2)+"\n")' "$STATE/sprites-state.json"
  fi
  say "verified: $(node -e 'const d=require(process.argv[1]);console.log(`${d.leftSprites.length} of this run’s Sprites, ${d.leftGrants.length} grants, ${d.leftConns.length} connectors and ${d.leftTokens.length} tokens left`)' "$STATE/sprites-down.json" 2>/dev/null || echo 'Sprites org not checked')"
  # Done: the run is no longer recorded, so the next preflight passes. Its results stay.
  mv "$STATE/sprites-state.json" "$STATE/sprites-state.$stack.done.json"
}

case "${1:-}" in
  up) preflight; up ;;
  run) run ;;
  down) down ;;
  all)
    # The trap is armed only after preflight: a stale state or a missing login stops here, tearing nothing down.
    # down then runs however this ends: success, failure, or TERM/INT to this shell (exit through the EXIT trap).
    preflight
    trap down EXIT
    trap 'exit 143' TERM INT
    up
    run || say "run failed; tearing down"
    ;;
  estimate) estimate ;;
  *)
    echo "usage: SPRITES_ORG=<slug> sprites-fixture.sh up|run|down|all|estimate" >&2
    exit 2
    ;;
esac
