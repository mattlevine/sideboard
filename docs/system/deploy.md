# Deploy (marketing site + relay)

The static site in `site/` is not a separate host. It ships inside Sideboard’s own relay (`apps/relay`): phone remote, public site, and Slack collaboration. One deploy updates all three. The Fly app id is `sideboard-relay`. It replaced `sideboard-slack-relay` on 2026-12-15. Fly cannot rename an app, so that was a migration: a new app on the same image, its secrets copied (digests compared), the accounts database copied and checked, the hostnames' certificates on both apps, then a DNS change and the old machine stopped. The old app is kept, stopped, for rollback until it is destroyed. Keep one app: the relay's volume and live phone sockets belong to one process.

**`sideboard.cloud` was retired on 2026-12-15.** Everything it served is on `sideboard.build`: the site, the relay, downloads, and Entire's client document (`SIDEBOARD_RELAY_ENTIRE_CLIENT_ID` moved with it). The relay no longer serves or redirects `.cloud` hosts. Clients keep rewriting a saved `relay.sideboard.cloud` to `relay.sideboard.build` (`remote/protocol.ts`, the phone's `relay-address.ts`), so old settings still connect.

Someone running their own phone relay uses [self-hosted-relay.md](../self-hosted-relay.md) and `apps/relay/Dockerfile.relay`. That image is the relay only. It does not contain `site/`, and the process serves the website only when `SIDEBOARD_SITE_ROOT` is set (this Fly app sets it).

| Host | Serves |
|------|--------|
| https://www.sideboard.build | Marketing site. Canonical host. |
| https://sideboard.build | 301 to www.sideboard.build, except `/oauth/` (Entire does not follow redirects). |
| https://relay.sideboard.build | Phone remote, Slack collaboration, and `/health`. |
| https://download.sideboard.build | Desktop artifacts and the auto-update feed. Tigris allows one custom domain, so this is the one with TLS. |
| https://sideboard-downloads.t3.tigrisfiles.io | Working public Tigris host (use this until custom-domain HTTPS works). |

Desktop and npm are a different path (`pnpm release` in the README). The `v*` Release workflow uploads the Mac dmg/zip/`latest-mac.yml` to GitHub Releases, then `publish-downloads` copies them to the Tigris bucket `sideboard-downloads` (`scripts/publish-tigris.sh`). The bucket keeps the new version’s files and the previous version’s: an edge can serve the old feed for minutes after a publish, and that feed names the old files. New builds check `https://download.sideboard.build/latest-mac.yml`. Copies already installed keep checking GitHub Releases. Stable alias: `https://sideboard-downloads.t3.tigrisfiles.io/Sideboard-latest-arm64.dmg`. GoDaddy CNAME `download` → `sideboard-downloads.t3.tigrisbucket.io` on both domains. Repo secrets: `TIGRIS_ACCESS_KEY_ID`, `TIGRIS_SECRET_ACCESS_KEY`.

The release workflow builds and tests the CLI on every version tag. The annotated tag subject `Sideboard vX.Y.Z [publish npm]` enables npm publication for that version.

## When

After changing `site/`, `apps/relay/`, or the relay’s own code in `packages/core/src/relay/`. A release whose cut changed those trees includes this deploy, and the release says so and gets the person’s yes before running it ([release skill](../../.claude/skills/release/SKILL.md)). Do not ship to Fly on a copy-edit-only turn unless they said so.

## Command

From the **monorepo root** (Docker build context is `.`):

```bash
fly deploy --config apps/relay/fly.toml --dockerfile apps/relay/Dockerfile \
  --env SIDEBOARD_RELAY_BUILD="$(git rev-parse HEAD)" .
```

`--env` passes the commit, which `/health` then reports as `build`. Without it the field is absent. The image is built from the working tree, so the id names the code only when the tree is clean.

Needs `flyctl` logged in (`fly auth whoami`). The image is built from the working tree — uncommitted `site/` edits go live. Commit them only if the human asked.

`apps/relay/Dockerfile` copies `site/` to `/app/site`. `fly.toml` sets `SIDEBOARD_SITE_ROOT=/app/site` and the host split above. `http_service.http_options.idle_timeout` is 900s (Fly’s max) so Fly’s proxy does not drop a quiet desktop WebSocket; the desktop still JSON-pings every 20s because home NAT can drop idle TCP without a close.

## Check

- https://www.sideboard.build/ — marketing (apex and the .cloud names 301 here)
- https://www.sideboard.build/docs/ — docs page
- https://www.sideboard.build/robots.txt and https://www.sideboard.build/sitemap.xml
- https://www.sideboard.build/slack/ — Slack collaboration (Settings → Collaboration)
- https://www.sideboard.build/privacy/ — privacy policy
- https://www.sideboard.build/support/ — support
- https://www.sideboard.build/open/ — opens `sideboard://chat/<id>` from `#chat/<id>` for card hosts that open only https links. No analytics on this page.
- https://www.sideboard.build/oauth/abletime-client.json — AbleTime CIMD (`redirect_uris` is the HTTPS site callback)
- https://www.sideboard.build/oauth/posthog-client.json — PostHog CIMD (`redirect_uris` is portless `http://127.0.0.1/callback`). Kept for installed versions before the PostHog connector was removed (2026-12-13); remove it once those versions are gone.
- https://www.sideboard.build/oauth/entire-client.json — Entire CIMD. `SIDEBOARD_RELAY_ENTIRE_CLIENT_ID` is that URL. No client secret.
- https://www.sideboard.build/oauth/abletime/callback — AbleTime OAuth return (opens the desktop listener)
- https://relay.sideboard.build/health — JSON; Fly checks this

A brief “not listening on 8080” warning during machine start is normal if Node is still booting; wait for the health check.

## First-time / domains

Comments in `apps/relay/fly.toml`: create the app, set `SIDEBOARD_SLACK_APP_TOKEN` and `SIDEBOARD_SLACK_CLIENT_SECRET`, add certs for sideboard.build, www.sideboard.build and relay.sideboard.build. Phone accounts and pairings are SQLite on the `relay_accounts` volume at `/data` (`initial_size` creates it on deploy; or `fly volumes create relay_accounts -a sideboard-relay -r sjc -s 1`). Set `SIDEBOARD_RELAY_GITHUB_CLIENT_ID` and `SIDEBOARD_RELAY_GITHUB_CLIENT_SECRET`. Cursor sign-in also needs `SIDEBOARD_RELAY_CURSOR_APP_ID` (the Origin app id). Entire sign-in needs `SIDEBOARD_RELAY_ENTIRE_CLIENT_ID` set to `https://www.sideboard.build/oauth/entire-client.json` (the client id is that metadata document; leave the secret unset). The redirect for all three is `https://relay.sideboard.build/remote/oauth/callback`. Register that callback on the GitHub OAuth app and the Cursor Origin app. Do not put those secrets in git or the image ([safety.md](safety.md)). Keep a single machine: the volume and the live phone sockets belong to that process. Cloud hosts ([self-hosted-cloud.md](self-hosted-cloud.md) §5.1) use the same file and sockets: their enrollments, revocation-log and ledger copies are tables in that SQLite file, and a relay deploy that adds them is the person's step, like any relay deploy.

## Don’t

- Don’t `cd apps/relay` and deploy from there — `COPY site` and workspace packages need the repo root as context.
- Don’t treat `relay.sideboard.build` as a place to browse the marketing site.

## MCP edge

The public address for outside assistants (Settings → Remote → Assistants → Public address) is `https://m-<12 base32>.mac.sideboard.build/mcp`. `mac.sideboard.build` is a separate Route 53 zone delegated from GoDaddy, so the relay's DNS credential reaches nothing else in `sideboard.build` (site, relay, email). Cloud workspaces will get their own sibling zone later (`ws.sideboard.build`), and its wildcard certificate cannot cover Mac names. The edge is deployed (`sideboard-mcp-edge`), and `mac.sideboard.build` answers for it. Check it with `curl https://sideboard-mcp-edge.fly.dev:8443/health`.

The steps below are how it was brought up, and how to bring it up again. Order matters: the relay must not hand out hostnames before the edge and DNS answer for them.

1. **Merge** #566, then #578, and deploy the relay as usual. Nothing turns on until `SIDEBOARD_RELAY_EDGE_ZONE` is set.
2. **Route 53 zone:** create a public hosted zone `mac.sideboard.build` ($0.50/month) and note its zone ID and four name servers.
3. **GoDaddy, sideboard.build:** add four NS records, host `mac`, one per Route 53 name server. No other record changes.
4. **Records in `mac.sideboard.build`:** CAA `0 issue "letsencrypt.org"` and `0 issuewild ";"` (no wildcard certificate can ever cover a Mac); MX `0 .` and TXT `"v=spf1 -all"` (nothing sends mail as it).
5. **IAM user** `sideboard-relay-acme` with only this policy, then create its access key:
   ```json
   {"Version":"2012-10-17","Statement":[
     {"Effect":"Allow","Action":"route53:ChangeResourceRecordSets","Resource":"arn:aws:route53:::hostedzone/<ZONE_ID>",
      "Condition":{"ForAllValues:StringEquals":{"route53:ChangeResourceRecordSetsRecordTypes":["TXT"]},
                   "ForAllValues:StringLike":{"route53:ChangeResourceRecordSetsNormalizedRecordNames":["_acme-challenge.m-*.mac.sideboard.build"]}}},
     {"Effect":"Allow","Action":"route53:ListResourceRecordSets","Resource":"arn:aws:route53:::hostedzone/<ZONE_ID>"},
     {"Effect":"Allow","Action":"route53:GetChange","Resource":"arn:aws:route53:::change/*"}]}
   ```
6. **Signing key**, once: `openssl genpkey -algorithm ed25519 -out edge.pem` and `openssl pkey -in edge.pem -pubout -out edge.pub.pem`. The private half goes to the relay only, the public half to the edge only.
7. **Edge app:** `fly apps create sideboard-mcp-edge`, `fly ips allocate-v4 -a sideboard-mcp-edge` (raw TCP needs a dedicated IPv4, $2/month), `fly ips allocate-v6 -a sideboard-mcp-edge`, `fly secrets set SIDEBOARD_EDGE_RELAY_PUBLIC_KEY="$(base64 < edge.pub.pem)" -a sideboard-mcp-edge`, `fly deploy --config apps/edge/fly.toml --dockerfile apps/edge/Dockerfile . --ha=false` (the first deploy otherwise creates two machines). One machine only: tunnels live in that process's memory, so a second machine would accept assistants for Macs whose tunnel is on the other one. Public 443 uses `handlers = ['proxy_proto']` (PROXY v1, which only prepends the client's address; the edge parses it with `SIDEBOARD_EDGE_PROXY_PROTOCOL=1`). Check `curl https://sideboard-mcp-edge.fly.dev:8443/health`; Fly's docs do not state that their TLS handler covers `*.fly.dev` on 8443, so confirm it here.
8. **Check the machine count** before any name points at the edge: `fly machines list -a sideboard-mcp-edge` shows exactly one machine (if two, `fly scale count 1 -a sideboard-mcp-edge`). Then the **wildcard records** in the Route 53 zone: `*.mac.sideboard.build` A → the edge's IPv4, AAAA → its IPv6.
9. **Relay secrets**, staging certificates first: `fly secrets set -a sideboard-relay SIDEBOARD_RELAY_EDGE_ZONE=mac.sideboard.build SIDEBOARD_RELAY_EDGE_TUNNEL_URL=wss://sideboard-mcp-edge.fly.dev:8443/tunnel SIDEBOARD_RELAY_EDGE_SIGNING_KEY="$(base64 < edge.pem)" SIDEBOARD_RELAY_DNS_ROUTE53_ZONE_ID=<ZONE_ID> SIDEBOARD_RELAY_DNS_ROUTE53_ACCESS_KEY_ID=… SIDEBOARD_RELAY_DNS_ROUTE53_SECRET_ACCESS_KEY=… SIDEBOARD_RELAY_EDGE_ACME_DIRECTORY=https://acme-staging-v02.api.letsencrypt.org/directory`.
10. **Dry run:** a dev build with Public address on reaches "Reachable at this address", and `openssl s_client -connect m-….mac.sideboard.build:443 -servername m-….mac.sideboard.build` shows a staging certificate served by the Mac. Then `fly secrets unset SIDEBOARD_RELAY_EDGE_ACME_DIRECTORY -a sideboard-relay` for real certificates. No toggle needed: certificates are cached per ACME directory, so the Mac's next credential refresh (within about 7 minutes) names the production directory and it issues and serves a production certificate on its own. Confirm with the same `openssl s_client` (issuer no longer `(STAGING)`).
11. **Public Suffix List:** list `mac.sideboard.build` (private section, with a `_psl.mac.sideboard.build` TXT pointing at the pull request). Browsers, Safe Browsing, and Let's Encrypt then treat each Mac name as its own site: no shared cookies with `sideboard.build`, no shared reputation, and no 50-certificates-per-week cap across Macs. The list asks for two or more years of registration left on `sideboard.build`, so renew it first. Land this before cloud workspaces, which serve user content.

Rollback: Revoke in Settings, `fly secrets unset SIDEBOARD_RELAY_EDGE_ZONE -a sideboard-relay`, `fly apps destroy sideboard-mcp-edge` (releases the IP), delete the GoDaddy NS records and the Route 53 zone.
