import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { createWebSocketStream, WebSocketServer } from 'ws';

/**
 * The cloud host's one public route (docs/system/self-hosted-cloud.md §21.4,
 * T6 on Sprites): `GET /v1/ws` with `Upgrade: websocket`, and nothing else.
 *
 * Fly's edge terminates the outer TLS on the shared IPv4 and forwards plain
 * HTTP here. After the upgrade the bytes go, unread, to the router's own TLS
 * server (`WorkspaceRouter.acceptStream`): the workspace pins the host's
 * identity key inside, presents its boot key, and only then sends a machine
 * token. So nothing secret is in, or needed in, the outer request, which the
 * edge and the Sprite's egress proxy can both read.
 *
 * Before any upgrade: per-source and global rate limits, and a cap on open
 * streams. Every other path is 404; a refusal is audited without its body.
 */

export const PUBLIC_ROUTE_PATH = '/v1/ws';

export type PublicRouteOptions = {
  accept(stream: Duplex): boolean;
  audit(event: string, data: Record<string, string | number | boolean | null>): void;
  now?: () => number;
  /** Upgrades per source per minute. */
  perSourcePerMinute?: number;
  /** Upgrades per minute from everyone. */
  globalPerMinute?: number;
  maxOpen?: number;
  /** Keepalive pings on the outer WebSocket, so the edge and proxies do not idle it out. */
  pingMs?: number;
};

export class PublicRoute {
  private server: http.Server | null = null;
  private readonly wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 1024 * 1024 });
  private readonly perSource = new Map<string, number[]>();
  private global: number[] = [];
  private open = 0;
  private readonly now: () => number;

  constructor(private readonly o: PublicRouteOptions) {
    this.now = o.now ?? Date.now;
  }

  get openStreams(): number {
    return this.open;
  }

  private refuse(socket: Duplex, status: number, reason: string, source: string): void {
    this.o.audit('public-route-refused', { status, reason, source: source.slice(0, 64) });
    socket.end(`HTTP/1.1 ${status} ${status === 404 ? 'Not Found' : status === 429 ? 'Too Many Requests' : 'Service Unavailable'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }

  private allowed(source: string): boolean {
    const t = this.now();
    const keep = (xs: number[]) => xs.filter((x) => t - x < 60_000);
    this.global = keep(this.global);
    const mine = keep(this.perSource.get(source) ?? []);
    if (mine.length >= (this.o.perSourcePerMinute ?? 120) || this.global.length >= (this.o.globalPerMinute ?? 1200)) return false;
    mine.push(t);
    this.global.push(t);
    this.perSource.set(source, mine);
    if (this.perSource.size > 10_000) this.perSource.clear();
    return true;
  }

  listen(opts: { port: number; host?: string }): Promise<{ port: number }> {
    const server = http.createServer((req, res) => {
      // Only the upgrade exists here. No body is read.
      this.o.audit('public-route-refused', { status: 404, reason: 'not the upgrade', source: String(req.headers['fly-client-ip'] ?? req.socket.remoteAddress ?? '').slice(0, 64) });
      res.writeHead(404, { 'content-length': '0', connection: 'close' });
      res.end();
      req.socket.destroy();
    });
    server.on('upgrade', (req, socket, head) => {
      const source = String(req.headers['fly-client-ip'] ?? req.socket.remoteAddress ?? 'unknown');
      const path = new URL(req.url ?? '/', 'http://route.invalid').pathname;
      if (req.method !== 'GET' || path !== PUBLIC_ROUTE_PATH || String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket') return this.refuse(socket, 404, 'not the upgrade', source);
      if (!this.allowed(source)) return this.refuse(socket, 429, 'rate limited', source);
      if (this.open >= (this.o.maxOpen ?? 200)) return this.refuse(socket, 503, 'too many open streams', source);
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.open++;
        const ping = setInterval(() => ws.ping(), this.o.pingMs ?? 25_000);
        ping.unref?.();
        ws.once('close', () => {
          clearInterval(ping);
          this.open--;
        });
        const stream = createWebSocketStream(ws);
        stream.on('error', () => stream.destroy());
        if (!this.o.accept(stream)) stream.destroy();
      });
    });
    this.server = server;
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(opts.port, opts.host ?? '0.0.0.0', () => resolve({ port: (server.address() as AddressInfo).port }));
    });
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const ws of this.wss.clients) ws.terminate();
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
