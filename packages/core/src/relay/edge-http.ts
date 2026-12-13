import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { EDGE_CREDENTIAL_TTL_MS, signEdgeCredential, verifyEdgeCredential } from '../edge/protocol.js';
import type { RelayAccountStore } from './accounts.js';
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
  /** e.g. `mcp.sideboard.build`. */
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
  credential: string;
  expiresAt: number;
};

const SESSION_PATH = '/mcp-edge/session';
const TXT_PATH = '/mcp-edge/acme-txt';
const TXT_PER_HOUR = 20;

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 16 * 1024) return null;
  }
  try {
    const parsed = JSON.parse(raw || '{}') as unknown;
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

type EdgeHttpHandler = (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
const handlers = new WeakMap<RelayEdgeConfig, EdgeHttpHandler>();

/** The `/mcp-edge/*` handler for this config (one per config, so its rate limits persist). */
export function relayEdgeHttp(
  cfg: RelayEdgeConfig,
  store: RelayAccountStore | null,
  log: (line: string) => void = () => {},
): EdgeHttpHandler {
  let handler = handlers.get(cfg);
  if (!handler) handlers.set(cfg, (handler = createRelayEdgeHttp(cfg, store, log)));
  return handler;
}

function createRelayEdgeHttp(
  cfg: RelayEdgeConfig,
  store: RelayAccountStore | null,
  log: (line: string) => void,
): EdgeHttpHandler {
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
      const auth = store.authorizeHost({
        accountToken: str(body?.accountToken),
        deviceId,
        deviceLabel: str(body?.deviceLabel),
        hostSecret: str(body?.hostSecret),
      });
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
        credential: signEdgeCredential(privateKey, { host, deviceId, exp: expiresAt }),
        expiresAt,
      };
      send(res, 200, out);
      return true;
    }
    if (path === TXT_PATH && (req.method === 'PUT' || req.method === 'DELETE')) {
      const raw = req.headers.authorization ?? '';
      const claims = verifyEdgeCredential(publicKey, raw.toLowerCase().startsWith('bearer ') ? raw.slice(7) : '');
      if (!claims || !claims.host.endsWith(`.${zone}`)) {
        send(res, 401, { error: 'credential rejected' });
        return true;
      }
      const name = `_acme-challenge.${claims.host}`;
      try {
        if (req.method === 'DELETE') {
          await cfg.dns.clearTxt(name);
          send(res, 204);
          return true;
        }
        const now = Date.now();
        const recent = (txtWrites.get(claims.host) ?? []).filter((t) => t > now - 60 * 60 * 1000);
        if (recent.length >= TXT_PER_HOUR) {
          send(res, 429, { error: 'Too many certificate requests for this Mac. Try again in an hour.' });
          return true;
        }
        const value = str((await readJson(req))?.value);
        if (!/^[A-Za-z0-9_-]{20,100}$/.test(value)) {
          send(res, 400, { error: 'value must be an ACME DNS-01 digest' });
          return true;
        }
        recent.push(now);
        txtWrites.set(claims.host, recent);
        await cfg.dns.setTxt(name, value);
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
