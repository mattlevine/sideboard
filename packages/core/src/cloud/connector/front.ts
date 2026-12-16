import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { OAUTH_RATE_LIMITED_PATHS, OAuthRateLimit } from '../../mcp/http/rate-limit.js';
import { FORWARDED_HEADERS, IPC_MAX_BODY, type ConnectorRequest, type ConnectorResponse } from './ipc.js';

/**
 * The connector child's HTTP layer (docs/system/self-hosted-cloud.md §17.1): it
 * parses HTTP, applies #566's limits on unauthenticated endpoints (per source
 * address, before any body is read), caps bodies and requests in flight, and
 * forwards every request it lets through to the host, unchanged. It decides
 * nothing about authorization; it never reads a bearer token's meaning.
 *
 * The same code runs in the child (forward = IPC) and in tests (forward = the
 * host's handler in-process).
 */

export type Forward = (req: Omit<ConnectorRequest, 'reqId'>, signal: AbortSignal) => Promise<ConnectorResponse>;

export type FrontStats = { open: number; served: number; refused: number };

export type ConnectorFront = {
  server: Server;
  /** A decrypted connection from the edge tunnel, and the client's address the edge saw. */
  accept(socket: Duplex, clientAddress?: string): void;
  stats(): FrontStats;
  close(): void;
};

const MAX_IN_FLIGHT = 64;

function send(res: ServerResponse, r: ConnectorResponse): void {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(r.status, r.headers);
  res.end(r.body);
}

const plain = (status: number, body: string, headers: Record<string, string> = {}): ConnectorResponse => ({ status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers }, body });

export function createConnectorFront(forward: Forward, opts: { log?: (line: string) => void } = {}): ConnectorFront {
  const limit = new OAuthRateLimit();
  const addresses = new WeakMap<object, string>();
  const counts = { open: 0, served: 0, refused: 0 };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const peer = addresses.get(req.socket) ?? '';
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    if (counts.open >= MAX_IN_FLIGHT) {
      counts.refused += 1;
      return send(res, plain(503, JSON.stringify({ error: 'busy' }), { 'retry-after': '5' }));
    }
    // #566: unauthenticated OAuth routes are limited per source before any body is read.
    const wait = OAUTH_RATE_LIMITED_PATHS.has(path) ? limit.take(path, 'public', peer || undefined) : 0;
    if (wait > 0) {
      counts.refused += 1;
      return send(res, plain(429, JSON.stringify({ error: 'temporarily_unavailable', error_description: `Too many requests. Try again in ${wait} s.` }), { 'retry-after': String(wait) }));
    }
    counts.open += 1;
    const ctl = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) ctl.abort();
    });
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > IPC_MAX_BODY) {
          counts.refused += 1;
          return send(res, plain(413, JSON.stringify({ error: 'invalid_request', error_description: 'Body too large' })));
        }
        chunks.push(chunk as Buffer);
      }
      const headers: ConnectorRequest['headers'] = {};
      for (const name of FORWARDED_HEADERS) {
        const v = req.headers[name];
        if (typeof v === 'string') headers[name] = v.slice(0, 16 * 1024);
      }
      const r = await forward({ peer: peer.slice(0, 128), method: (req.method ?? 'GET').toUpperCase().slice(0, 7), path: (req.url ?? '/').slice(0, 8192), headers, body: Buffer.concat(chunks).toString('utf8') }, ctl.signal);
      counts.served += 1;
      send(res, r);
    } catch (err) {
      opts.log?.(`connector front: ${err instanceof Error ? err.message : String(err)}`);
      send(res, plain(502, JSON.stringify({ error: 'server_error' })));
    } finally {
      counts.open -= 1;
    }
  };

  const server = createServer({ requestTimeout: 120_000, headersTimeout: 15_000 }, (req, res) => void handle(req, res));
  return {
    server,
    accept: (socket, clientAddress) => {
      if (clientAddress) addresses.set(socket, clientAddress);
      server.emit('connection', socket);
    },
    stats: () => ({ ...counts }),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
