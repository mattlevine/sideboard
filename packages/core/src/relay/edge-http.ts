import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { bearerToken, EDGE_CREDENTIAL_TTL_MS, hostInZone, signEdgeCredential, verifyEdgeCredential } from '../edge/protocol.js';
import type { RelayAccountStore } from './accounts.js';
import { CLOUD_DEVICE_PREFIX, type RelayCloudStore } from './cloud-store.js';
import type { EdgeExpiry } from './edge-expiry.js';
import type { DnsProvider } from './dns-provider.js';

/**
 * Relay side of the MCP edge. A signed-in Mac trades its host secret for a
 * hostname (`m-<12 base32>.<zone>`) and a short-lived credential, signed by
 * the relay, that the edge accepts for that Mac's tunnel. The same credential
 * lets the Mac publish its own `_acme-challenge` TXT record, so the Mac can
 * get a certificate whose key never leaves it. Only the relay holds the DNS
 * credential, and a Mac can only touch its own name.
 */
export type RelayEdgeConfig = {
  /** e.g. `mac.sideboard.build`. */
  zone: string;
  /** `wss://<edge>/tunnel`, given to Macs. */
  tunnelUrl: string;
  /** Ed25519 private key (PEM). The edge gets the public half. */
  signingKey: string;
  /** ACME directory Macs use (Let's Encrypt, its staging, or a local Pebble). */
  acmeDirectory: string;
  dns: DnsProvider;
  /** Public port when it is not 443 (local testing). */
  publicPort?: number;
};

export type EdgeSessionResponse = {
  host: string;
  mcpUrl: string;
  tunnelUrl: string;
  acmeDirectory: string;
  /** For the edge (tunnel auth). */
  credential: string;
  /** For this relay's ACME TXT route only; never sent to the edge. */
  dnsCredential: string;
  expiresAt: number;
};

const SESSION_PATH = '/mcp-edge/session';
const TXT_PATH = '/mcp-edge/acme-txt';
/** DNS writes per Mac per hour: 20 certificates, each one PUT and one DELETE. */
export const TXT_PER_HOUR = 40;

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 16 * 1024) return null;
    chunks.push(chunk as Buffer);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function send(res: ServerResponse, status: number, body?: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(body === undefined ? '' : JSON.stringify(body));
}

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/**
 * A cloud host asking for its assistant address (S3b, §17.1): its device id and
 * host secret, as at `host_register`. Verify only; never enroll. The relay
 * vouches for a registered cloud device whatever its hold state.
 */
function cloudHostAuth(cloud: RelayCloudStore | null, deviceId: string, hostSecret: string): { ok: true; accountId: string } | { ok: false; message: string } {
  if (!cloud) return { ok: false, message: 'This relay does not offer assistant addresses to cloud hosts.' };
  const accountId = cloud.hostSecretAccount(deviceId, hostSecret);
  if (!accountId) return { ok: false, message: 'cloud host not recognized' };
  // A valid Lock ends the assistant address at once, even if `cloud_forget` never finished. Hold does not.
  if (cloud.lockApplies(deviceId)) return { ok: false, message: 'this cloud host is locked' };
  return { ok: true, accountId };
}

/** The `/mcp-edge/*` handler. Build it once per relay: it holds the per-Mac TXT rate limits. */
export function relayEdgeHttp(
  cfg: RelayEdgeConfig,
  store: RelayAccountStore | null,
  log: (line: string) => void = () => {},
  /** S3b: cloud hosts get their own `m-…` name, keyed by the cloud device (§17.1). */
  cloud: RelayCloudStore | null = null,
  /** S3b: the last credential's expiry per cloud host, which Lock reports (§17.5). */
  edgeExpiry: EdgeExpiry | null = null,
): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
  const privateKey: KeyObject = createPrivateKey(cfg.signingKey);
  const publicKey: KeyObject = createPublicKey(privateKey);
  const zone = cfg.zone.toLowerCase().replace(/^\.|\.$/g, '');
  const txtWrites = new Map<string, number[]>();

  return async (req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path !== SESSION_PATH && path !== TXT_PATH) return false;
    if (!store) {
      send(res, 503, { error: 'This relay has no account store.' });
      return true;
    }
    if (path === SESSION_PATH && req.method === 'POST') {
      const body = await readJson(req);
      const deviceId = str(body?.deviceId);
      // Verify, never enroll: enrolling is the phone/desktop sign-in (host_register), so a forgotten Mac stays forgotten.
      // A cloud host (S3b) presents its device id and host secret, with no account token; it holds none.
      const auth = deviceId.startsWith(CLOUD_DEVICE_PREFIX)
        ? cloudHostAuth(cloud, deviceId, str(body?.hostSecret))
        : store.verifyHost({ accountToken: str(body?.accountToken), deviceId, hostSecret: str(body?.hostSecret) });
      if (!auth.ok) {
        send(res, 401, { error: auth.message });
        return true;
      }
      const host = `${store.mcpHostLabel(deviceId)}.${zone}`;
      const expiresAt = Date.now() + EDGE_CREDENTIAL_TTL_MS;
      const out: EdgeSessionResponse = {
        host,
        mcpUrl: `https://${host}${cfg.publicPort && cfg.publicPort !== 443 ? `:${cfg.publicPort}` : ''}/mcp`,
        tunnelUrl: cfg.tunnelUrl,
        acmeDirectory: cfg.acmeDirectory,
        credential: signEdgeCredential(privateKey, { host, deviceId, exp: expiresAt }, 'tunnel'),
        dnsCredential: signEdgeCredential(privateKey, { host, deviceId, exp: expiresAt }, 'dns'),
        expiresAt,
      };
      if (deviceId.startsWith(CLOUD_DEVICE_PREFIX)) edgeExpiry?.note(deviceId, expiresAt);
      send(res, 200, out);
      return true;
    }
    if (path === TXT_PATH && (req.method === 'PUT' || req.method === 'DELETE')) {
      // DNS credentials only: the edge holds tunnel credentials and must never be able to get a certificate.
      const claims = verifyEdgeCredential(publicKey, bearerToken(req.headers.authorization), 'dns');
      if (!claims || !hostInZone(claims.host, zone)) {
        send(res, 401, { error: 'credential rejected' });
        return true;
      }
      const name = `_acme-challenge.${claims.host}`;
      try {
        const value = req.method === 'PUT' ? str((await readJson(req))?.value) : '';
        if (req.method === 'PUT' && !/^[A-Za-z0-9_-]{20,100}$/.test(value)) {
          send(res, 400, { error: 'value must be an ACME DNS-01 digest' });
          return true;
        }
        // Reserve before any await on the provider, so concurrent requests cannot all pass the check. Both writes count.
        const now = Date.now();
        const recent = (txtWrites.get(claims.host) ?? []).filter((t) => t > now - 60 * 60 * 1000);
        if (recent.length >= TXT_PER_HOUR) {
          send(res, 429, { error: 'Too many certificate requests for this Mac. Try again in an hour.' });
          return true;
        }
        recent.push(now);
        txtWrites.set(claims.host, recent);
        if (req.method === 'DELETE') await cfg.dns.clearTxt(name);
        else await cfg.dns.setTxt(name, value);
        send(res, 204);
      } catch (err) {
        log(`mcp-edge TXT ${req.method} ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
        send(res, 502, { error: 'DNS update failed' });
      }
      return true;
    }
    send(res, 405, { error: 'method not allowed' });
    return true;
  };
}
