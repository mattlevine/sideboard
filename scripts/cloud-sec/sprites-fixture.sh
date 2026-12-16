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
# - In the Fly org (FLY_FIXTURE_ORG, default personal, which holds other apps: only with
#   FLY_FIXTURE_SHARED_ORG=1, and only `sbsp-` apps are touched): `<stack>-host`, running core's cloud host,
#   Sprites pool, router and public route (testing/sprites-fixture-host.ts) behind Fly's TLS edge on 443,
#   with the three Sprites tokens as its only secrets.
# No real API key, OAuth grant or GitHub credential enters any of it.
#
# State, tokens (0600) and results are kept under .context/cloud-sec/sprites-fixture/ (gitignored).
# `down` removes only this run's resources (review blocker 3): the Sprites under its random stack
# prefix, its recorded connector, the tokens that name its stack (verifying with a fresh one, revoked
# last), and its host app and that app's deploy token; it fails unless none of them is left. Another
# `sbsp-` stack in the same org is never touched. `all` arms its trap only after the preflight.
set -euo pipefail
cd "$(dirname "$0")/../.."
ROOT="$PWD"
ORG="${FLY_FIXTURE_ORG:-personal}"
REGION="${FLY_FIXTURE_REGION:-iad}"
STATE="${SPRITES_FIXTURE_STATE:-$ROOT/.context/cloud-sec/sprites-fixture}"
BIN="$STATE/bin"
SPRITES_ORG="${SPRITES_ORG:-}"
mkdir -p "$STATE" "$BIN"
chmod 0700 "$STATE"

[ -n "$SPRITES_ORG" ] || { echo "sprites-fixture: set SPRITES_ORG to the Sprites org slug" >&2; exit 2; }
if [ "$ORG" = "personal" ] && [ "${FLY_FIXTURE_SHARED_ORG:-}" != "1" ]; then
  echo "sprites-fixture: personal holds other apps; set FLY_FIXTURE_SHARED_ORG=1 to run there (only sbsp- apps are touched)" >&2
  exit 2
fi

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
  fixture host     Fly shared-cpu-1x 512 MB, ~1 h                          $0.005
  template         one Sprite, ~10 min of setup, then a checkpoint          $0.02
  workspaces       2-3 Sprites, ~45 min running each (CPU, memory, disk)    $0.30
  probes, forks    3 short-lived Sprites                                    $0.02
  connector calls  a dozen requests to postman-echo.com                     $0
  total            about $0.35; the run stops itself (fixture cap $2) if usage passes $1.50
EOF
}

build() {
  say "bundling the fixture's Mac side and the in-Sprite probe"
  (cd packages/core && node -e '
    const e = require(require.resolve("esbuild", { paths: [require.resolve("tsup")] }));
    const out = process.argv[1];
    const common = { bundle: true, platform: "node", format: "cjs", target: "node20", external: ["bufferutil", "utf-8-validate"], logLevel: "error" };
    e.buildSync({ ...common, entryPoints: ["src/cloud/testing/sprites-fixture-ops.ts"], outfile: out + "/sprites-fixture-ops.cjs" });
    e.buildSync({ ...common, entryPoints: ["src/cloud/testing/sprites-fixture-probe.ts"], outfile: out + "/sprites-fixture-probe.js" });
  ' "$BIN")
  cp "$BIN/sprites-fixture-probe.js" "$STATE/sprites-fixture-probe.js"
  if [ "${SPRITES_FIXTURE_SKIP_BUILD:-}" != "1" ] || [ ! -f "$STATE/workspace-bundle.tgz" ]; then
    say "building the workspace bundle (linux/amd64, apps/workspace's build stage) and the fixture host image"
    docker buildx build --platform linux/amd64 --load --target build -f apps/workspace/Dockerfile -t sideboard-workspace-build:sprites-fixture . > /dev/null
    docker run --rm --platform linux/amd64 sideboard-workspace-build:sprites-fixture tar -czf - -C /out . > "$STATE/workspace-bundle.tgz"
    docker buildx build --platform linux/amd64 --load -f scripts/cloud-sec/fly-fixture/sprites-host.Dockerfile -t sideboard-sprites-fixture-host:latest . > /dev/null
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
  local stack host
  stack="sbsp-$(openssl rand -hex 3)"
  host="$stack-host"
  state_set stack "$stack"; state_set org "$SPRITES_ORG"; state_set release r1; state_set hostApp "$host"
  state_set routeHost "$host.fly.dev"; state_set startedAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  build

  say "Sprites: stack root, template, tokens and the canary connector for $stack"
  ops up

  say "Fly: $host in $ORG, one shared IPv4 and IPv6, 443 → 8080 behind the TLS edge"
  flyq apps create "$host" -o "$ORG" -y > /dev/null
  flyq tokens create deploy -a "$host" -x 4h | tail -n 1 | (umask 077; cat > "$STATE/host-token")
  node -e 'process.stdout.write(require("fs").readFileSync(process.argv[1],"utf8").trim())' "$STATE/host-token" | docker login registry.fly.io -u x --password-stdin > /dev/null
  docker tag sideboard-sprites-fixture-host:latest "registry.fly.io/$host:fixture"
  docker push -q "registry.fly.io/$host:fixture" > /dev/null
  local image
  image="$(docker inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "registry.fly.io/$host:fixture" | grep "^registry.fly.io/$host@" | head -n 1)"
  flyq ips allocate-v4 --shared -a "$host" > /dev/null
  flyq ips allocate-v6 -a "$host" > /dev/null
  # The three Sprites tokens and the (secret-free) stack config, from stdin (never argv).
  node -e '
    const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const cfg = { stack: s.stack, release: s.release, templateCheckpoint: s.checkpoint, projectTemplates: s.projectTemplates, hostUrl: `wss://${s.routeHost}/v1/ws`, routePort: 8080,
      connectors: { "/a": [{ kind: "anthropic", id: s.connector.id }] }, limits: { maxRunning: 3, maxMachines: 6, maxMonthlyCents: 250 } };
    const line = (k, v) => `${k}=${v}\n`;
    process.stdout.write(line("SIDEBOARD_CLOUD_SPRITES_HOST_TOKEN", s.tokens.host) + line("SIDEBOARD_CLOUD_SPRITES_FORK_TOKEN", s.tokens.fork)
      + line("SIDEBOARD_CLOUD_SPRITES_USAGE_TOKEN", s.tokens.usage) + line("SIDEBOARD_CLOUD_SPRITES", JSON.stringify(cfg)));
  ' "$STATE/sprites-state.json" | fly secrets import -a "$host" --stage > /dev/null
  flyq machine run "$image" -a "$host" --name fixture-host --region "$REGION" --vm-size shared-cpu-1x --vm-memory 512 --restart no \
    -p 443:8080/tcp:tls:http --detach > /dev/null
  state_set hostMachine "$(flyq machines list -a "$host" --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s)[0].id))')"
  local i
  for i in $(seq 1 60); do
    if flyq machine exec "$(state_get hostMachine)" -a "$host" 'cat /tmp/host.pid' > /dev/null 2>&1; then say "up: $stack (host $(state_get hostMachine))"; return 0; fi
    sleep 5
  done
  echo "sprites-fixture: the fixture host never started" >&2
  flyq logs -a "$host" --no-tail 2>&1 | tail -n 40 >&2 || true
  exit 1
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
  # Only what this run recorded (review blocker 3): its stack, its host app. Another sbsp- stack is never touched.
  local stack hostApp
  stack="$(state_get stack)"
  hostApp="$(state_get hostApp)"
  if [ -z "$stack" ]; then say "nothing recorded here; nothing to tear down"; return 0; fi
  case "$hostApp" in "$stack"-host) ;; *) echo "sprites-fixture: recorded host app '$hostApp' is not $stack's; not touching it" >&2; exit 1 ;; esac
  if [ -n "$(state_get hostMachine)" ]; then
    flyq logs -a "$hostApp" --no-tail > "$STATE/host.log" 2>&1 || true
  fi
  if flyq apps destroy "$hostApp" -y > /dev/null 2>&1; then say "destroyed $hostApp"; else say "$hostApp: already gone"; fi
  if [ -f "$STATE/host-token" ]; then
    FLY_API_TOKEN="$(cat "$STATE/host-token")" fly tokens revoke supplied < /dev/null > /dev/null 2>&1 || true
    rm -f "$STATE/host-token"
  fi
  docker logout registry.fly.io > /dev/null 2>&1 || true
  [ -n "$hostApp" ] && docker rmi "registry.fly.io/$hostApp:fixture" > /dev/null 2>&1 || true
  # Sprites: destroy, delete, revoke, verify (testing/sprites-fixture-ops.ts). The state file keeps no token after this.
  if [ -f "$STATE/sprites-state.json" ]; then
    [ -f "$BIN/sprites-fixture-ops.cjs" ] || build
    ops down
    node -e 'const fs=require("fs");const f=process.argv[1];const s=JSON.parse(fs.readFileSync(f,"utf8"));delete s.tokens;fs.writeFileSync(f,JSON.stringify(s,null,2)+"\n")' "$STATE/sprites-state.json"
  fi
  local listing left
  if ! listing="$(flyq apps list -o "$ORG" --json)"; then
    echo "sprites-fixture: could not list $ORG's apps; run down again" >&2
    exit 1
  fi
  left="$(printf '%s' "$listing" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const a of JSON.parse(s||"[]"))console.log(a.Name??a.name)})' | grep -x "$hostApp" || true)"
  if [ -n "$left" ]; then
    echo "sprites-fixture: $hostApp is still in $ORG; run down again" >&2
    exit 1
  fi
  say "verified: $hostApp is gone; $(node -e 'const d=require(process.argv[1]);console.log(`${d.leftSprites.length} of this run’s Sprites, ${d.leftConns.length} connectors and ${d.leftTokens.length} tokens left`)' "$STATE/sprites-down.json" 2>/dev/null || echo 'Sprites org not checked')"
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
