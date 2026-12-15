#!/usr/bin/env bash
# The disposable, credential-free Fly fixture for the Fly halves of the cloud
# checks (docs/system/self-hosted-cloud.md §16, "Fly provider checks use a
# disposable, credential-free fixture").
#
#   bash scripts/cloud-sec/fly-fixture.sh up     # make the stack (prints the estimate first)
#   bash scripts/cloud-sec/fly-fixture.sh run    # run the checks (fly-fixture-checks.mjs)
#   bash scripts/cloud-sec/fly-fixture.sh down   # destroy it, print the cost, verify the org is empty
#   bash scripts/cloud-sec/fly-fixture.sh all    # up, run, and always down (trap)
#
# FLY_FIXTURE_STANDINS=1 turns on test-time stand-ins for the failures this fixture found
# (docs/system/self-hosted-cloud.md §16, "S2 on the Fly fixture"), so the other checks can be
# evaluated past them: an IPv6 neighbor-discovery allowance on each workspace (runner), machine
# events read 50 at a time, and one more running slot (fixture host). Never the product; results record it.
#
# The stack, in a dedicated org (FLY_FIXTURE_ORG, default sideboard-cloud-fixture). An org that
# holds other apps (`personal`) only with FLY_FIXTURE_SHARED_ORG=1: the fixture then touches
# only its own `sbfx-` apps, as it always does, and every token it holds is a per-app deploy token.
# - `<stack>-host` and `<stack>-workspaces` on their own custom network `<stack>-cloud`.
#   The host runs core's cloud host, pool and router (testing/fly-fixture-host.ts) with
#   the workspaces-app token as its only Fly secret. The pool makes the workspace
#   machines from the real workspace image (apps/workspace, harness CLIs included).
# - `<stack>-probe` on the org's default network: a plain node machine for check 5 and
#   check 3's control, and two canary-free volumes for the on-demand snapshot question.
# Canary secrets only (SBX_CANARY_…). No real API key, OAuth grant or GitHub credential
# enters it. Sizes: shared-cpu-1x, 256 MB to 1 GB, 1 GB volumes. No public IPs, no services.
#
# A person runs it, with flyctl signed in. State, tokens (0600) and results are kept
# under .context/cloud-sec/fly-fixture/ (gitignored). Tokens are deploy tokens for the
# fixture's own apps only (never an org token), so nothing the run holds can reach another
# app in the org. `down` is idempotent: it removes every `sbfx-` app in the org, whatever
# state says, revokes the run's tokens, and fails unless the org then lists no `sbfx-` app.
set -euo pipefail
cd "$(dirname "$0")/../.."
ROOT="$PWD"
ORG="${FLY_FIXTURE_ORG:-sideboard-cloud-fixture}"
REGION="${FLY_FIXTURE_REGION:-sjc}"
STATE="$ROOT/.context/cloud-sec/fly-fixture"
NODE_IMAGE="docker.io/library/node@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070"
mkdir -p "$STATE"
chmod 0700 "$STATE"

if [ "$ORG" = "personal" ] && [ "${FLY_FIXTURE_SHARED_ORG:-}" != "1" ]; then
  echo "fly-fixture: personal holds other apps; set FLY_FIXTURE_SHARED_ORG=1 to run there (only sbfx- apps are touched)" >&2
  exit 2
fi

say() { printf '[fly-fixture] %s\n' "$*"; }
flyq() { fly "$@" < /dev/null; }
state_get() { node -e 'const s=require(process.argv[1]);console.log(s[process.argv[2]]??"")' "$STATE/state.json" "$1" 2>/dev/null || true; }
state_set() {
  node -e 'const fs=require("fs");const f=process.argv[1];const s=fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):{};s[process.argv[2]]=process.argv[3];fs.writeFileSync(f,JSON.stringify(s,null,2)+"\n")' "$STATE/state.json" "$1" "$2"
}
secret_file() { umask 077; cat > "$STATE/$1"; }
fixture_apps() { flyq apps list -o "$ORG" --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const a of JSON.parse(s||"[]"))console.log(a.Name??a.name)})'; }

estimate() {
  cat <<'EOF'
[fly-fixture] Estimate for one run (about 60 minutes from up to down), Fly list prices:
  fixture host     shared-cpu-1x 512 MB   ~1 h      $0.005
  probe            shared-cpu-1x 256 MB   ~1 h      $0.003
  workspaces       shared-cpu-1x 1 GB     4 machines, ~40 min each   $0.03
  volumes          1 GB each, 6 volumes   ~1 h      < $0.002
  snapshots        2 on-demand, of empty 1 GB volumes  (within Fly's free 10 GB)  $0
  images           pushed to registry.fly.io; pulls are inbound   $0
  total            about $0.05, at most $0.50 if a step hangs to its timeout
EOF
}

up() {
  flyq auth whoami > /dev/null
  flyq orgs show "$ORG" > /dev/null || { echo "fly-fixture: org $ORG not found; create it with: fly orgs create $ORG" >&2; exit 2; }
  if [ -n "$(fixture_apps | grep '^sbfx-' || true)" ]; then
    echo "fly-fixture: $ORG already has sbfx- apps; run down first" >&2
    exit 2
  fi
  estimate
  rm -f "$STATE/state.json" "$STATE/results.json" "$STATE/results.md" "$STATE/cost.json"
  local stack="sbfx-$(openssl rand -hex 3)"
  local host="$stack-host" ws="$stack-workspaces" probe="$stack-probe"
  state_set org "$ORG"; state_set region "$REGION"; state_set stack "$stack"
  state_set hostApp "$host"; state_set wsApp "$ws"; state_set probeApp "$probe"
  state_set startedAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)"

  say "apps: $host and $ws on network $stack-cloud; $probe on the default network"
  flyq apps create "$host" -o "$ORG" --network "$stack-cloud" -y > /dev/null
  flyq apps create "$ws" -o "$ORG" --network "$stack-cloud" -y > /dev/null
  flyq apps create "$probe" -o "$ORG" -y > /dev/null

  # A deploy token per app: the workspaces-app token is the one the host holds (and check 6 tests);
  # the runner reads and execs each app with that app's own token.
  flyq tokens create deploy -a "$ws" -x 4h | tail -n 1 | secret_file ws-token
  flyq tokens create deploy -a "$host" -x 4h | tail -n 1 | secret_file host-token
  flyq tokens create deploy -a "$probe" -x 4h | tail -n 1 | secret_file probe-token

  if [ "${FLY_FIXTURE_SKIP_BUILD:-}" != "1" ]; then
    say "building linux/amd64 images (the workspace image with its harness CLIs, and the fixture host)"
    docker buildx build --platform linux/amd64 --load --build-arg HARNESSES=1 -f apps/workspace/Dockerfile -t sideboard-workspace:fly-fixture .
    docker buildx build --platform linux/amd64 --load -f scripts/cloud-sec/fly-fixture/host.Dockerfile -t sideboard-fixture-host:fly-fixture .
  fi
  # Each image is pushed with its own app's deploy token; down logs out again.
  push() {
    node -e 'process.stdout.write(require("fs").readFileSync(process.argv[1],"utf8").trim())' "$STATE/$2" | docker login registry.fly.io -u x --password-stdin > /dev/null
    docker tag "$3" "registry.fly.io/$1:fixture"
    docker push -q "registry.fly.io/$1:fixture" > /dev/null
  }
  push "$ws" ws-token sideboard-workspace:fly-fixture
  push "$host" host-token sideboard-fixture-host:fly-fixture
  local ws_image host_image
  ws_image="$(docker inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "registry.fly.io/$ws:fixture" | grep "^registry.fly.io/$ws@" | head -n 1)"
  host_image="$(docker inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "registry.fly.io/$host:fixture" | grep "^registry.fly.io/$host@" | head -n 1)"
  state_set wsImage "$ws_image"; state_set hostImage "$host_image"
  say "workspace image $ws_image"

  # The host's only Fly secret: the workspaces-app token, from stdin (never argv).
  node -e 'process.stdout.write("SIDEBOARD_CLOUD_FLY_TOKEN="+require("fs").readFileSync(process.argv[1],"utf8").trim()+"\n")' "$STATE/ws-token" | fly secrets import -a "$host" --stage > /dev/null

  say "fixture host (shared-cpu-1x, 512 MB, no IPs, no services)"
  flyq machine run "$host_image" -a "$host" --name fixture-host --region "$REGION" --vm-size shared-cpu-1x --vm-memory 512 --restart no \
    --env "FIXTURE_STACK=$stack" --env "FIXTURE_WS_IMAGE=$ws_image" --env "FIXTURE_REGION=$REGION" \
    --env "FIXTURE_STANDINS=${FLY_FIXTURE_STANDINS:-0}" --detach > /dev/null
  say "probe (shared-cpu-1x, 256 MB, default network)"
  flyq machine run "$NODE_IMAGE" sleep 10800 -a "$probe" --name probe --region "$REGION" --vm-size shared-cpu-1x --vm-memory 256 --restart no --detach > /dev/null
  state_set hostMachine "$(flyq machines list -a "$host" --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s)[0].id))')"
  state_set probeMachine "$(flyq machines list -a "$probe" --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s)[0].id))')"
  say "up: $stack"
}

run() {
  [ -f "$STATE/state.json" ] || { echo "fly-fixture: no stack; run up first" >&2; exit 2; }
  node scripts/cloud-sec/fly-fixture-checks.mjs "$STATE"
}

down() {
  # Also to a file: a trap's output can outlive the job's log.
  exec > >(tee -a "$STATE/down.log") 2>&1
  say "down: $ORG ($(date -u +%Y-%m-%dT%H:%M:%SZ))"
  node scripts/cloud-sec/fly-fixture/cost.mjs "$STATE" || say "cost: could not read Fly's records (see above)"
  local apps
  apps="$( { fixture_apps | grep '^sbfx-' || true; state_get hostApp; state_get wsApp; state_get probeApp; } | grep . | sort -u || true)"
  for app in $apps; do
    if flyq apps destroy "$app" -y > /dev/null 2>&1; then say "destroyed $app"; else say "$app: already gone"; fi
  done
  for t in ws-token host-token probe-token; do
    if [ -f "$STATE/$t" ]; then
      FLY_API_TOKEN="$(cat "$STATE/$t")" fly tokens revoke supplied < /dev/null > /dev/null 2>&1 || true
      rm -f "$STATE/$t"
    fi
  done
  docker logout registry.fly.io > /dev/null 2>&1 || true
  for img in "$(state_get wsApp)" "$(state_get hostApp)"; do
    [ -n "$img" ] && docker rmi "registry.fly.io/$img:fixture" > /dev/null 2>&1 || true
  done
  # Verify: no sbfx- app left means no fixture machine and no fixture volume either (they belong to apps).
  # A listing that fails is not an empty org.
  local listing left
  if ! listing="$(flyq apps list -o "$ORG" --json)"; then
    echo "fly-fixture: could not list $ORG's apps; run down again" >&2
    exit 1
  fi
  left="$(printf '%s' "$listing" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const a of JSON.parse(s||"[]"))console.log(a.Name??a.name)})' | grep '^sbfx-' || true)"
  if [ -n "$left" ]; then
    echo "fly-fixture: fixture apps still in $ORG:" >&2
    echo "$left" >&2
    exit 1
  fi
  say "verified: $ORG has no sbfx- apps, so no fixture machines and no fixture volumes"
  if [ -f "$STATE/cost.json" ]; then
    say "cost of the last run: $(node -e 'console.log(require(process.argv[1]).cents+" cents (Fly list prices; the org invoice is authoritative)")' "$STATE/cost.json")"
  fi
}

case "${1:-}" in
  up) up ;;
  run) run ;;
  down) down ;;
  all)
    # down runs however this ends: success, failure, or TERM/INT to this shell (exit through the EXIT trap).
    # A stop of the whole process group (a job runner's stop) can kill down's own children: end a hold
    # with the release file instead, and run down by hand after any such stop.
    trap down EXIT
    trap 'exit 143' TERM INT
    up
    run || say "run failed; tearing down"
    # FLY_FIXTURE_HOLD_S: keep the stack up to that long after the checks (to read Fly's answers), then down.
    # `touch <state>/release` ends the hold early; never stop the job instead (a stop can cut down short).
    if [ -n "${FLY_FIXTURE_HOLD_S:-}" ]; then
      say "holding up to ${FLY_FIXTURE_HOLD_S}s before down (touch $STATE/release to end it)"
      rm -f "$STATE/release"
      local_end=$(( $(date +%s) + FLY_FIXTURE_HOLD_S ))
      while [ "$(date +%s)" -lt "$local_end" ] && [ ! -f "$STATE/release" ]; do sleep 5; done
    fi
    ;;
  estimate) estimate ;;
  *)
    echo "usage: fly-fixture.sh up|run|down|all|estimate" >&2
    exit 2
    ;;
esac
