#!/usr/bin/env bash
# Local end-to-end for the MCP edge: Pebble (ACME) + challtestsrv (DNS) in Docker,
# then relay + edge + a Mac connector in a throwaway store, driven by the MCP SDK
# client and the MCP Inspector. Nothing public: every name is *.mcp.localhost.
#   scripts/mcp-edge-local-e2e.sh            (needs Docker and a built core: pnpm --filter @sideboard-ai/core build)
#   scripts/mcp-edge-local-e2e.sh --cloud    S3b: a cloud host instead of a Mac (its connector child, consent on a
#                                            phone client, the Mac off); needs Docker only
# Exits non-zero when any check fails; the checks are in $OUT/result.json.
set -euo pipefail
CLOUD=0
[ "${1:-}" = "--cloud" ] && CLOUD=1
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${E2E_OUT:-$(mktemp -d /tmp/sb-edge-e2e.XXXX)}"
mkdir -p "$OUT"
# Per-run names and ports, published on loopback only: runs never collide, and cleanup removes only this run's things.
RUN="sb-edge-e2e-$$-$RANDOM"
NET="$RUN"
DNS="$RUN-dns"
PEBBLE="$RUN-pebble"
DIST="$ROOT/packages/core/.e2e-dist/$RUN"
cleanup() {
  docker rm -f "$PEBBLE" "$DNS" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  rm -rf "$DIST"
  rmdir "$ROOT/packages/core/.e2e-dist" 2>/dev/null || true
}
trap cleanup EXIT
docker network create "$NET" >/dev/null
docker run -d --name "$DNS" --network "$NET" -p 127.0.0.1::8055 ghcr.io/letsencrypt/pebble-challtestsrv:latest \
  -management :8055 -dnsserver :8053 -http01 "" -https01 "" -tlsalpn01 "" -doh "" >/dev/null
# Short-lived certificates, so the run sees the Mac renew on its own (due at two thirds of the lifetime).
# Every profile: Pebble picks one at random when the client asks for none.
CERT_SECONDS="${E2E_CERT_SECONDS:-90}"
docker create --name "$PEBBLE" --network "$NET" -p 127.0.0.1::14000 -p 127.0.0.1::15000 \
  -e PEBBLE_VA_NOSLEEP=1 -e PEBBLE_WFE_NONCEREJECT=0 ghcr.io/letsencrypt/pebble:latest -dnsserver "$DNS:8053" >/dev/null
docker cp "$PEBBLE:/test/config/pebble-config.json" "$OUT/pebble-config.json"
node -e 'const f=process.argv[1],c=JSON.parse(require("fs").readFileSync(f));for(const p of Object.values(c.pebble.profiles))p.validityPeriod=Number(process.argv[2]);require("fs").writeFileSync(f,JSON.stringify(c))' "$OUT/pebble-config.json" "$CERT_SECONDS"
docker cp "$OUT/pebble-config.json" "$PEBBLE:/test/config/pebble-config.json"
docker start "$PEBBLE" >/dev/null
port() { docker port "$1" "$2/tcp" | head -1 | sed 's/.*://'; }
ACME_PORT="$(port "$PEBBLE" 14000)"; PEBBLE_MGMT_PORT="$(port "$PEBBLE" 15000)"; DNS_MGMT_PORT="$(port "$DNS" 8055)"
docker cp "$PEBBLE:/test/certs/pebble.minica.pem" "$OUT/pebble-api.pem" 2>/dev/null || \
  curl -fsSL https://raw.githubusercontent.com/letsencrypt/pebble/main/test/certs/pebble.minica.pem -o "$OUT/pebble-api.pem"
for _ in $(seq 1 60); do curl -fs --cacert "$OUT/pebble-api.pem" "https://localhost:$ACME_PORT/dir" >/dev/null 2>&1 && break; sleep 1; done
curl -fsS --cacert "$OUT/pebble-api.pem" "https://localhost:$PEBBLE_MGMT_PORT/roots/0" > "$OUT/pebble-root.pem"
curl -fsS --cacert "$OUT/pebble-api.pem" "https://localhost:$PEBBLE_MGMT_PORT/intermediates/0" > "$OUT/pebble-intermediate.pem"
cat "$OUT/pebble-api.pem" "$OUT/pebble-root.pem" > "$OUT/trust.pem"

if [ "$CLOUD" = 1 ]; then
  ( cd "$ROOT/packages/core" && pnpm exec tsup scripts/cloud-edge-local-e2e.ts --format esm -d "$DIST" --target es2022 \
      --define.__SIDEBOARD_CORE_VERSION__='"e2e"' --silent \
    && pnpm exec tsup src/cloud/connector/child-main.ts --format cjs -d "$DIST/child" --target node22 --silent )
  mkdir -p "$OUT/home"
  env -i PATH="$PATH" HOME="$OUT/home" NODE_EXTRA_CA_CERTS="$OUT/trust.pem" E2E_OUT="$OUT/cloud" \
    E2E_ACME_DIRECTORY="https://localhost:$ACME_PORT/dir" E2E_DNS_MANAGEMENT="http://127.0.0.1:$DNS_MGMT_PORT" \
    E2E_CONNECTOR_CHILD="$DIST/child/child-main.cjs" \
    node "$DIST/cloud-edge-local-e2e.js"
  echo "result: $OUT/cloud/result.json"
  exit 0
fi
( cd "$ROOT/packages/core" && pnpm exec tsup scripts/edge-local-e2e.ts --format esm -d "$DIST" --target es2022 \
    --define.__SIDEBOARD_CORE_VERSION__='"e2e"' --silent )
mkdir -p "$OUT/home" "$OUT/appdata"
# Isolated store, no Sideboard chat env, plain vault: nothing touches this Mac's real Sideboard.
env -i PATH="$PATH" HOME="$OUT/home" SIDEBOARD_APP_DATA="$OUT/appdata" SIDEBOARD_SECRET_VAULT=plain \
  NODE_EXTRA_CA_CERTS="$OUT/trust.pem" E2E_OUT="$OUT" E2E_CERT_SECONDS="$CERT_SECONDS" \
  E2E_ACME_DIRECTORY="https://localhost:$ACME_PORT/dir" E2E_DNS_MANAGEMENT="http://127.0.0.1:$DNS_MGMT_PORT" \
  SIDEBOARD_MCP_HTTP_ENTRY="$ROOT/packages/core/dist/mcp/run-http.js" \
  node "$DIST/edge-local-e2e.js"
echo "result: $OUT/result.json"
