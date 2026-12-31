import path from 'node:path';
import { homedir } from 'node:os';
import { challTestSrvDns, cloudflareDns, pemFromEnv, route53Dns, startRelayServer, type RelayEdgeConfig } from '@sideboard-ai/core';

/**
 * Hosted Sideboard relay.
 *
 * Env:
 *   SIDEBOARD_SLACK_APP_TOKEN      optional xapp-… — Slack Listen is off when this is unset
 *   SIDEBOARD_SLACK_CLIENT_SECRET  optional — only for the legacy Slack OAuth callback
 *   SIDEBOARD_SLACK_TOKEN_KEY      32-byte key (base64 or 64 hex) for company Slack secrets
 *   SIDEBOARD_SLACK_CLIENT_ID      optional; defaults to the public Sideboard Slack app id
 *   SIDEBOARD_RELAY_ACCOUNTS_PATH   SQLite file (Fly: /data/relay-accounts.sqlite on a volume)
 *   SIDEBOARD_RELAY_PUBLIC_ORIGIN   OAuth origin (https://relay.example.com). Required when NODE_ENV=production.
 *   SIDEBOARD_RELAY_TRUST_PROXY     1 behind a reverse proxy. Client address is the last X-Forwarded-For hop.
 *   SIDEBOARD_RELAY_STORE_EVENTS    1 keeps account events in the database for 30 days. Off: log lines only.
 *   SIDEBOARD_RELAY_EVENT_IPS       1 records client IP addresses on account events. Off by default.
 *   SIDEBOARD_RELAY_BUILD           commit the deploy was built from; `/health` reports it as `build`.
 *   SIDEBOARD_RELAY_GITHUB_CLIENT_ID / SIDEBOARD_RELAY_GITHUB_CLIENT_SECRET
 *   SIDEBOARD_RELAY_CURSOR_APP_ID     optional Origin app id (app_…). No client secret.
 *   SIDEBOARD_RELAY_ENTIRE_CLIENT_ID  optional Entire OIDC client. PKCE; secret optional.
 *   SIDEBOARD_RELAY_ENTIRE_CLIENT_SECRET  set only for a confidential Entire client.
 *   PORT                           listen port (default 8787)
 *   HOST                           bind address (default 0.0.0.0)
 *   SIDEBOARD_SITE_ROOT            optional. Set only to serve the marketing site
 *                                  (the hosted Fly app). A self-hosted relay leaves this unset.
 *   SIDEBOARD_SITE_HOSTS           hosts that may serve site files (default: the canonical host).
 *                                  Non-canonical names 301, except `/oauth/`.
 *   SIDEBOARD_SITE_REDIRECT_HOSTS  extra hosts that 301 to the canonical site
 *   SIDEBOARD_SITE_CANONICAL       canonical site host (default: www.sideboard.build)
 *   SIDEBOARD_RELAY_EDGE_ZONE      MCP edge zone (e.g. mcp.example.com). Unset = no public MCP addresses.
 *   SIDEBOARD_RELAY_EDGE_TUNNEL_URL  wss://<edge>/tunnel given to Macs
 *   SIDEBOARD_RELAY_EDGE_SIGNING_KEY Ed25519 private key, PEM or base64 PEM (the edge gets the public half)
 *   SIDEBOARD_RELAY_EDGE_ACME_DIRECTORY  default Let's Encrypt production
 *   SIDEBOARD_RELAY_DNS_ROUTE53_ZONE_ID / _ACCESS_KEY_ID / _SECRET_ACCESS_KEY  DNS-01 TXT writes in a delegated
 *                                  Route 53 zone (Sideboard's relay: mac.sideboard.build; IAM allows only _acme-challenge TXT)
 *   SIDEBOARD_RELAY_DNS_CLOUDFLARE_TOKEN / SIDEBOARD_RELAY_DNS_CLOUDFLARE_ZONE_ID  or Cloudflare (a zone-scoped token)
 *   SIDEBOARD_RELAY_DNS_CHALLTESTSRV  Pebble challtestsrv management URL (local testing only)
 *   SIDEBOARD_RELAY_EDGE_PUBLIC_PORT  public TLS port when not 443 (local testing only)
 *
 * Phone and Mac connect at wss://<host>/remote. A self-hosted process is that
 * relay only: no marketing site unless SIDEBOARD_SITE_ROOT is set.
 * Slack desktops use wss://relay.sideboard.build/slack/desktop when
 * SIDEBOARD_SLACK_APP_TOKEN is set. GET /slack/callback exchanges Slack OAuth.
 * GET / on www.sideboard.build serves the marketing site. GET
 * /oauth/abletime/callback bounces AbleTime OAuth to the desktop listener.
 * GET /health stays JSON for Fly checks.
 */
/** The MCP edge config from env, or undefined when the zone is unset. */
function edgeConfigFromEnv(): RelayEdgeConfig | undefined {
  const zone = process.env.SIDEBOARD_RELAY_EDGE_ZONE?.trim();
  if (!zone) return undefined;
  const need = (key: string) => {
    const v = process.env[key]?.trim();
    if (!v) throw new Error(`${key} is required when SIDEBOARD_RELAY_EDGE_ZONE is set`);
    return v;
  };
  const challtestsrv = process.env.SIDEBOARD_RELAY_DNS_CHALLTESTSRV?.trim();
  const dns = challtestsrv
    ? challTestSrvDns({ managementUrl: challtestsrv })
    : process.env.SIDEBOARD_RELAY_DNS_ROUTE53_ZONE_ID?.trim()
      ? route53Dns({
          hostedZoneId: need('SIDEBOARD_RELAY_DNS_ROUTE53_ZONE_ID'),
          credentials: {
            accessKeyId: need('SIDEBOARD_RELAY_DNS_ROUTE53_ACCESS_KEY_ID'),
            secretAccessKey: need('SIDEBOARD_RELAY_DNS_ROUTE53_SECRET_ACCESS_KEY'),
          },
        })
      : cloudflareDns({ apiToken: need('SIDEBOARD_RELAY_DNS_CLOUDFLARE_TOKEN'), zoneId: need('SIDEBOARD_RELAY_DNS_CLOUDFLARE_ZONE_ID') });
  const publicPort = Number(process.env.SIDEBOARD_RELAY_EDGE_PUBLIC_PORT || 0) || undefined;
  return {
    zone,
    tunnelUrl: need('SIDEBOARD_RELAY_EDGE_TUNNEL_URL'),
    signingKey: pemFromEnv(need('SIDEBOARD_RELAY_EDGE_SIGNING_KEY')),
    acmeDirectory: process.env.SIDEBOARD_RELAY_EDGE_ACME_DIRECTORY?.trim() || 'https://acme-v02.api.letsencrypt.org/directory',
    dns,
    ...(publicPort ? { publicPort } : {}),
  };
}

async function main(): Promise<void> {
  const appToken = process.env.SIDEBOARD_SLACK_APP_TOKEN?.trim() ?? '';
  const clientSecret = process.env.SIDEBOARD_SLACK_CLIENT_SECRET?.trim() ?? '';
  const port = Number(process.env.PORT || process.env.SIDEBOARD_SLACK_RELAY_PORT || 8787);
  const host = process.env.HOST || '0.0.0.0';
  const csv = (value: string | undefined, fallback: string[]): string[] => {
    const raw = value?.trim();
    if (!raw) return fallback;
    return raw.split(',').map((part) => part.trim().toLowerCase()).filter(Boolean);
  };
  const staticRoot = process.env.SIDEBOARD_SITE_ROOT?.trim() || '';
  const canonicalSiteHost =
    process.env.SIDEBOARD_SITE_CANONICAL?.trim().toLowerCase() || 'www.sideboard.build';
  const staticHosts = csv(process.env.SIDEBOARD_SITE_HOSTS, [canonicalSiteHost]);
  const redirectHosts = csv(process.env.SIDEBOARD_SITE_REDIRECT_HOSTS, ['sideboard.build']);
  const accountsPath =
    process.env.SIDEBOARD_RELAY_ACCOUNTS_PATH?.trim() ||
    (process.env.NODE_ENV === 'production'
      ? '/data/relay-accounts.sqlite'
      : path.join(homedir(), '.sideboard', 'relay-accounts.sqlite'));
  const client = (idKey: string, secretKey: string) => {
    const clientId = process.env[idKey]?.trim() ?? '';
    const clientSecret = process.env[secretKey]?.trim() ?? '';
    return clientId && clientSecret ? { clientId, clientSecret } : undefined;
  };
  const github = client('SIDEBOARD_RELAY_GITHUB_CLIENT_ID', 'SIDEBOARD_RELAY_GITHUB_CLIENT_SECRET');
  const cursorAppId = process.env.SIDEBOARD_RELAY_CURSOR_APP_ID?.trim() ?? '';
  const entireClientId = process.env.SIDEBOARD_RELAY_ENTIRE_CLIENT_ID?.trim() ?? '';
  const entireClientSecret = process.env.SIDEBOARD_RELAY_ENTIRE_CLIENT_SECRET?.trim() ?? '';
  if (!github) {
    console.log('warning: GitHub OAuth client is unset; GitHub sign-in is off on this relay');
  }
  if (!cursorAppId) {
    console.log('warning: Cursor Origin app id is unset; Cursor sign-in is off on this relay');
  }
  if (!entireClientId) {
    console.log('warning: Entire OAuth client id is unset; Entire sign-in is off on this relay');
  }
  if (!process.env.SIDEBOARD_SLACK_TOKEN_KEY?.trim()) {
    console.log('warning: SIDEBOARD_SLACK_TOKEN_KEY is unset; per-company Slack apps are off');
  }
  if (
    process.env.NODE_ENV !== 'production' &&
    !process.env.SIDEBOARD_RELAY_PUBLIC_ORIGIN?.trim()
  ) {
    console.log('warning: SIDEBOARD_RELAY_PUBLIC_ORIGIN is unset; sign-in redirects use the listen address');
  }
  // The public Slack app delivers DMs through Socket Mode. Skip that only
  // when this process has no xapp- token (a phone-only self-hosted relay).
  const skipSocketMode = !appToken.startsWith('xapp-');
  if (skipSocketMode) {
    console.log('warning: SIDEBOARD_SLACK_APP_TOKEN is unset; Slack Listen is off');
  }

  const ac = new AbortController();
  const shutdown = () => ac.abort();
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  const edge = edgeConfigFromEnv();
  if (!edge) console.log('note: SIDEBOARD_RELAY_EDGE_ZONE is unset; public MCP addresses are off');
  const handle = await startRelayServer({
    ...(edge ? { edge } : {}),
    appToken,
    clientSecret,
    skipSocketMode,
    port,
    host,
    accountsPath,
    ...(staticRoot
      ? {
          staticRoot,
          staticHosts,
          redirectHosts,
          canonicalSiteHost,
        }
      : {}),
    relayOAuth: {
      github,
      ...(cursorAppId ? { cursor: { clientId: cursorAppId } } : {}),
      ...(entireClientId
        ? {
            entire: {
              clientId: entireClientId,
              ...(entireClientSecret ? { clientSecret: entireClientSecret } : {}),
            },
          }
        : {}),
    },
    signal: ac.signal,
    onLog: (line) => console.log(line),
  });

  const listenHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  console.log(`sideboard relay ready · ${handle.url}`);
  console.log('phone remote · /remote');
  if (staticRoot) console.log(`site · https://${canonicalSiteHost}/`);
  console.log(`accounts · ${accountsPath}`);
  console.log(`health · http://${listenHost}:${handle.port}/health`);

  await new Promise<void>((resolve) => {
    ac.signal.addEventListener('abort', () => resolve(), { once: true });
  });
  await handle.close();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
