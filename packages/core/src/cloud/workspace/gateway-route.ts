import http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * The mediated route to the Sprites Connector gateway (docs/system/self-hosted-cloud.md
 * §21.5, T3f). `http://sprite.internal` serves the gateway the harness needs
 * **and** the Sprite's control API (`/v1/self/stop`, `/checkpoint`,
 * keep-awake, automations, mailbox) on one address, which nftables cannot
 * tell apart. So uid `sbgw` runs only this forwarder, and nftables lets no
 * other uid but root reach `sprite.internal` (sprites-firewall.ts).
 *
 * It forwards only `/v1/gateway/<provider>/<connection id>/<path>` for the
 * connections this launch may use, and refuses everything else: any `%`
 * (no encoded traversal), a backslash, `//`, a `.` or `..` segment, and
 * `/v1/gateway/list`. Measured on a real Sprite (§21.5): through this route
 * agent, sideboard and egress reached the gateway, and every control path,
 * traversal and other connection id was refused.
 *
 * `sprite.internal` is a fake-IP name: the platform's dialer behind
 * 198.18.0.0/15 resets any connection to an address its resolver has not just
 * handed out for that name (measured in phase 3: by IP, reset; after a lookup,
 * served). So the route resolves it through the platform resolver
 * (`resolve`) and forwards only to an answer inside 198.18.0.0/15.
 */

export const GATEWAY_ROUTE = { host: '127.10.0.2', port: 80 } as const;
export const SPRITE_INTERNAL = { host: '198.18.0.1', port: 80, name: 'sprite.internal' } as const;

const SEGMENT = /^[A-Za-z0-9._~!$&'()*+,;=:@-]+$/;

/** The path to forward, or null. `allowed` holds `<provider>/<connection id>` pairs. */
export function gatewayPath(rawUrl: string, allowed: ReadonlySet<string>): string | null {
  if (!rawUrl.startsWith('/') || rawUrl.length > 4096) return null;
  const q = rawUrl.indexOf('?');
  const path = q < 0 ? rawUrl : rawUrl.slice(0, q);
  if (/[%\\]/.test(path) || path.includes('//')) return null;
  const parts = path.split('/').slice(1);
  if (parts.some((p) => p === '.' || p === '..')) return null;
  const [v1, gateway, provider, id, ...rest] = parts;
  if (v1 !== 'v1' || gateway !== 'gateway' || !provider || !id) return null;
  if (!/^[a-z0-9_]{1,40}$/.test(provider) || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
  if (!allowed.has(`${provider}/${id}`)) return null;
  if (rest.some((p) => p !== '' && !SEGMENT.test(p))) return null;
  return rawUrl;
}

/** 198.18.0.0/15, the platform's fake-IP range for `sprite.internal`. */
export function inFakeRange(addr: string): boolean {
  const m = /^198\.(18|19)\.(\d{1,3})\.(\d{1,3})$/.exec(addr);
  return Boolean(m && Number(m[2]) < 256 && Number(m[3]) < 256);
}

/** A resolver for `sprite.internal` that asks again after `ttlMs` (the dialer's mapping outlives a lookup by at least 20 s, measured). */
export function cachedResolve(lookup: () => Promise<string>, now: () => number = Date.now, ttlMs = 10_000): () => Promise<string> {
  let last: { addr: string; at: number } | null = null;
  return async () => {
    if (last && now() - last.at < ttlMs) return last.addr;
    const addr = await lookup();
    last = { addr, at: now() };
    return addr;
  };
}

const HOP = ['connection', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'upgrade', 'keep-alive', 'transfer-encoding'];

export type GatewayRouteOptions = {
  allowed: () => ReadonlySet<string>;
  upstream?: { host: string; port: number };
  /** The address of `sprite.internal` from the platform resolver; one outside 198.18.0.0/15 is refused. */
  resolve?: () => Promise<string>;
  onRefuse?: (method: string, path: string) => void;
};

export function startGatewayRoute(o: GatewayRouteOptions, listen: { host: string; port: number } = GATEWAY_ROUTE): Promise<{ port: number; close(): Promise<void> }> {
  const up = o.upstream ?? SPRITE_INTERNAL;
  const server = http.createServer((req, res) => {
    const path = gatewayPath(req.url ?? '', o.allowed());
    if (!path) {
      o.onRefuse?.(req.method ?? '', (req.url ?? '').slice(0, 200));
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('refused by the sideboard gateway route\n');
      req.resume();
      return;
    }
    const headers: http.OutgoingHttpHeaders = { ...req.headers, host: SPRITE_INTERNAL.name };
    for (const h of HOP) delete headers[h];
    const fail = () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    };
    void (o.resolve ? o.resolve() : Promise.resolve(up.host)).then((host) => {
      if (o.resolve && !inFakeRange(host)) return fail();
      forward(host);
    }, fail);
    const forward = (host: string) => {
    const proxied = http.request({ host, port: up.port, method: req.method, path, headers }, (r) => {
      // Redirects come back unchanged and are not followed (§21.6): a client that follows one leaves this route.
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    proxied.on('error', fail);
    req.pipe(proxied);
    };
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listen.port, listen.host, () =>
      resolve({ port: (server.address() as AddressInfo).port, close: () => new Promise<void>((r) => server.close(() => r())) }),
    );
  });
}
