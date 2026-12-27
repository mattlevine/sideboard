import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import type { Connection, CustomApiConnection } from '../sprites/sprites-api.js';
import { FakeSprites, FakeSpritesError, type FakeConnection } from './fake-sprites.js';

/**
 * The fake platform's Connectors, gateway and usage (docs/system/self-hosted-cloud.md
 * §21.6, §21.9), as the phase 0 spikes measured them:
 *
 * - only the org login lists, creates, changes or deletes a connection;
 * - the gateway is per Sprite (`startFakeGateway`), refuses a Sprite outside
 *   the connection's name prefix ("sprite name must start with …"), a path
 *   outside `allowed_endpoints` (403), traversal (400), and a stopped Sprite;
 * - it **injects** the stored credential into its one location on every
 *   request, whatever the caller put there, strips `Authorization` and
 *   `Cookie`, sends only to the stored origin, and never follows a redirect;
 * - usage needs `usage.read` and no name prefix (403 `resource_unspecified`).
 */

const denied = (why: string) => new FakeSpritesError(403, { error: `token does not allow this request: ${why}` });

export function viewConnection(c: FakeConnection): Connection {
  return { id: c.id, provider: c.provider, name: c.name, baseApiUrl: c.baseApiUrl, accessPolicy: { ...c.accessPolicy } };
}

export function createConnection(fake: FakeSprites, c: CustomApiConnection): Connection {
  const conn: FakeConnection = { id: randomBytes(16).toString('base64url').slice(0, 22), provider: 'custom_api', name: c.name, baseApiUrl: c.baseApiUrl, credential: c.credential, auth: c.auth, accessPolicy: { ...c.accessPolicy } };
  fake.connections.set(conn.id, conn);
  return viewConnection(conn);
}

export function connectionOrThrow(fake: FakeSprites, id: string): FakeConnection {
  const c = fake.connections.get(id);
  if (!c) throw new FakeSpritesError(404, { error: 'connection not found' });
  return c;
}

/** `usage.read` with no name prefix anywhere in the chain, or the org login (measured). */
/** `window`: the query's `start` and `end`, which count a row by when it was last recorded. */
export function usageRows(fake: FakeSprites, bearer: string | undefined, window: URLSearchParams = new URLSearchParams()): Record<string, unknown>[] {
  const t = fake.auth(bearer);
  const specs = fake.specs(t);
  if (specs.length > 0 && (!specs.every((x) => x.privileges?.includes('usage.read')) || specs.some((x) => x.namePrefix))) throw denied('resource_unspecified');
  const [from, to] = [Date.parse(window.get('start') ?? '') || -Infinity, Date.parse(window.get('end') ?? '') || Infinity];
  return [...fake.usage.entries()].filter(([, u]) => u.at >= from && u.at < to).map(([name, u]) => ({
    sprite_ref: `default/${name}`,
    cpu_time_sec: u.cpuSec,
    reserved_memory_byte_sec: u.memoryByteSec,
    hot_storage_byte_sec: 0,
    storage_write_requests: Math.round(u.writes),
    last_recorded_at: new Date(u.at).toISOString(),
  }));
}

function endpointAllowed(c: FakeConnection, path: string): boolean {
  const match = (pattern: string) => (pattern.endsWith('*') ? path.startsWith(pattern.slice(0, -1)) : path === pattern);
  if ((c.accessPolicy.blockedEndpoints ?? []).some(match)) return false;
  const allow = c.accessPolicy.allowedEndpoints;
  return !allow || allow.length === 0 || allow.some(match);
}

/** The gateway as one Sprite sees it at `sprite.internal`. `upstreamCalls` records what each upstream received. */
export async function startFakeGateway(fake: FakeSprites, sprite: string): Promise<{ port: number; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const deny = (status: number, error: string) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error }));
      };
      const m = /^\/v1\/gateway\/([a-z_]+)\/([A-Za-z0-9_-]+)(\/[^?]*)?(\?.*)?$/.exec(req.url ?? '');
      if (!m) return deny(404, 'not found');
      const path = m[3] ?? '/';
      if (path.split('/').some((p) => p === '..' || p === '.')) return deny(400, 'invalid path: path traversal detected');
      const c = fake.connections.get(m[2]!);
      if (!c || c.provider !== m[1]) return deny(404, 'connection not found');
      const s = fake.sprites.get(sprite);
      if (!s || s.status !== 'running') return deny(403, 'gateway calls must come from a running Sprite');
      if (c.accessPolicy.namePrefix && !sprite.startsWith(c.accessPolicy.namePrefix)) return deny(403, `sprite name must start with '${c.accessPolicy.namePrefix}'`);
      const missing = (c.accessPolicy.spriteLabels ?? []).filter((l) => !s.labels.includes(l));
      if (missing.length) return deny(403, `sprite is missing required labels: ${missing.join(', ')}`); // measured
      if (!endpointAllowed(c, path)) return deny(403, 'endpoint is not in allowed list');
      const base = new URL(c.baseApiUrl);
      const headers: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(req.headers)) if (!['host', 'authorization', 'cookie', 'connection', 'content-length'].includes(k)) headers[k] = v;
      if (c.auth.method === 'header') headers.authorization = `${c.auth.prefix ?? 'Bearer'} ${c.credential}`;
      else headers[c.auth.header.toLowerCase()] = c.credential;
      const body = Buffer.concat(chunks);
      const up = http.request({ host: base.hostname, port: base.port || 80, method: req.method, path: `${base.pathname.replace(/\/$/, '')}${path}${m[4] ?? ''}`, headers: { ...headers, host: base.host, 'content-length': String(body.length) } }, (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers); // a 3xx comes back as it is: never followed
        r.pipe(res);
      });
      up.on('error', () => deny(502, 'upstream failed'));
      up.end(body);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { port: (server.address() as AddressInfo).port, close: () => new Promise((r) => server.close(() => r())) };
}
