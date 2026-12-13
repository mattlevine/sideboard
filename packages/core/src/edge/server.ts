import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer } from 'node:http';
import { createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  decodeFrame,
  EDGE_DEAD_AFTER_MS,
  EDGE_PING_MS,
  EDGE_TUNNEL_PATH,
  encodeFrame,
  FRAME_CLOSE,
  FRAME_DATA,
  FRAME_OPEN,
  FRAME_OPENED,
  hostInZone,
  verifyEdgeCredential,
} from './protocol.js';
import { MAX_CLIENT_HELLO_BYTES, parseSni } from './sni.js';

/**
 * The MCP edge: a public TCP listener (Fly raw TCP 443, `handlers = []`) that
 * reads only the SNI hostname of each TLS connection and pipes the encrypted
 * bytes to that Mac's tunnel. It holds no certificate for any Mac, so it never
 * sees tokens, tool calls, or prompts. Each Mac keeps one outbound WebSocket
 * tunnel (`/tunnel`, behind Fly's TLS on the edge's own name), authenticated by
 * a short-lived credential the relay signs (`protocol.ts`).
 *
 * A Mac that is offline or asleep cannot answer inside TLS, so the edge fails
 * fast instead: no tunnel → a TLS `unrecognized_name` alert and close; a tunnel
 * that does not answer OPEN within `openTimeoutMs` → close, and the tunnel is
 * dropped so the next connection fails at once.
 */

export type EdgeOptions = {
  /** Public TLS passthrough listener. */
  tlsPort?: number;
  /** Tunnel WebSocket + `/health` (plain HTTP; Fly terminates TLS for the edge's own name). */
  tunnelPort?: number;
  host?: string;
  /** Hostnames this edge routes: `m-<12 base32>.<zone>`. */
  zone: string;
  /** Relay's Ed25519 public key (PEM) for tunnel credentials. */
  relayPublicKey: string;
  openTimeoutMs?: number;
  helloTimeoutMs?: number;
  maxStreamsPerHost?: number;
  newStreamsPerMinute?: number;
  /** A tunnel older than this is closed so the Mac reconnects with a fresh credential. */
  maxTunnelAgeMs?: number;
  /** Every byte the edge forwards, for the "edge sees only TLS" proof. */
  onBytes?: (host: string, direction: 'in' | 'out', chunk: Buffer, stream: number) => void;
  log?: (line: string) => void;
};

export type EdgeHandle = {
  tlsPort: number;
  tunnelPort: number;
  tunnelHosts(): string[];
  close(): Promise<void>;
};

type Stream = { socket: Socket; opened: boolean };

type Tunnel = {
  host: string;
  ws: WebSocket;
  streams: Map<number, Stream>;
  nextStream: number;
  lastPong: number;
  connectedAt: number;
  starts: number[];
};

/** TLS fatal alert `unrecognized_name` (112): "no Mac is connected for this name". */
const UNRECOGNIZED_NAME_ALERT = Buffer.from([0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 0x70]);

function bearer(req: IncomingMessage): string {
  const raw = req.headers.authorization ?? '';
  return raw.toLowerCase().startsWith('bearer ') ? raw.slice(7).trim() : '';
}

export async function startEdgeServer(opts: EdgeOptions): Promise<EdgeHandle> {
  const log = opts.log ?? (() => {});
  const openTimeoutMs = opts.openTimeoutMs ?? 3000;
  const helloTimeoutMs = opts.helloTimeoutMs ?? 5000;
  const maxStreams = opts.maxStreamsPerHost ?? 16;
  const perMinute = opts.newStreamsPerMinute ?? 120;
  const maxAge = opts.maxTunnelAgeMs ?? 12 * 60 * 60 * 1000;
  const tunnels = new Map<string, Tunnel>();

  const dropTunnel = (t: Tunnel, why: string) => {
    if (tunnels.get(t.host) === t) tunnels.delete(t.host);
    for (const s of t.streams.values()) s.socket.destroy();
    t.streams.clear();
    t.ws.terminate();
    log(`tunnel ${t.host} dropped: ${why}`);
  };

  // --- Tunnel side -------------------------------------------------------
  const httpServer: HttpServer = createHttpServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'sideboard-mcp-edge', tunnels: tunnels.size }));
      return;
    }
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  httpServer.on('upgrade', (req, socket, head) => {
    if ((req.url ?? '').split('?')[0] !== EDGE_TUNNEL_PATH) {
      socket.destroy();
      return;
    }
    const claims = verifyEdgeCredential(opts.relayPublicKey, bearer(req));
    const host = claims ? hostInZone(claims.host, opts.zone) : null;
    if (!claims || !host) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const old = tunnels.get(host);
      if (old) dropTunnel(old, 'replaced by a new tunnel');
      const t: Tunnel = { host, ws, streams: new Map(), nextStream: 1, lastPong: Date.now(), connectedAt: Date.now(), starts: [] };
      tunnels.set(host, t);
      log(`tunnel ${host} connected`);
      ws.on('pong', () => (t.lastPong = Date.now()));
      ws.on('ping', () => (t.lastPong = Date.now()));
      ws.on('message', (raw, isBinary) => {
        if (!isBinary) return;
        const frame = decodeFrame(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer));
        if (!frame) return;
        const s = t.streams.get(frame.stream);
        if (!s) return;
        if (frame.type === FRAME_OPENED) {
          s.opened = true;
          s.socket.emit('sideboard-opened');
        } else if (frame.type === FRAME_DATA) {
          opts.onBytes?.(host, 'out', frame.payload, frame.stream);
          s.socket.write(frame.payload);
        } else if (frame.type === FRAME_CLOSE) {
          t.streams.delete(frame.stream);
          s.socket.end();
        }
      });
      ws.on('close', () => {
        if (tunnels.get(host) === t) dropTunnel(t, 'closed');
      });
      ws.on('error', () => {});
    });
  });

  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const t of tunnels.values()) {
      if (now - t.lastPong > EDGE_DEAD_AFTER_MS) dropTunnel(t, 'missed keepalive');
      else if (now - t.connectedAt > maxAge) dropTunnel(t, 'credential age');
      else t.ws.ping();
    }
  }, EDGE_PING_MS);
  sweeper.unref();

  // --- Public TLS side ---------------------------------------------------
  const onConnection = (socket: Socket) => {
    socket.setNoDelay(true);
    let buf = Buffer.alloc(0);
    const helloTimer = setTimeout(() => socket.destroy(), helloTimeoutMs);
    const refuse = () => {
      clearTimeout(helloTimer);
      socket.end(UNRECOGNIZED_NAME_ALERT);
      socket.destroySoon?.();
    };
    const onHello = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > MAX_CLIENT_HELLO_BYTES) return refuse();
      const sni = parseSni(buf);
      if (sni.status === 'need-more') return;
      socket.off('data', onHello);
      socket.pause();
      if (sni.status !== 'ok') return refuse();
      const host = hostInZone(sni.host, opts.zone);
      const t = host ? tunnels.get(host) : undefined;
      if (!t) return refuse();
      const now = Date.now();
      t.starts = t.starts.filter((at) => at > now - 60_000);
      if (t.streams.size >= maxStreams || t.starts.length >= perMinute) return refuse();
      t.starts.push(now);
      clearTimeout(helloTimer);
      const id = t.nextStream;
      t.nextStream = (t.nextStream % 0xfffffffe) + 1;
      const stream: Stream = { socket, opened: false };
      t.streams.set(id, stream);
      const first = buf;
      const openTimer = setTimeout(() => {
        // An asleep Mac leaves a half-open tunnel: fail this one and the tunnel.
        if (!stream.opened) dropTunnel(t, `no answer to OPEN within ${openTimeoutMs}ms`);
      }, openTimeoutMs);
      socket.once('sideboard-opened', () => {
        clearTimeout(openTimer);
        opts.onBytes?.(t.host, 'in', first, id);
        t.ws.send(encodeFrame(FRAME_DATA, id, first));
        socket.on('data', (data: Buffer) => {
          opts.onBytes?.(t.host, 'in', data, id);
          t.ws.send(encodeFrame(FRAME_DATA, id, data));
          if (t.ws.bufferedAmount > 1024 * 1024) {
            socket.pause();
            const wait = setInterval(() => {
              if (t.ws.bufferedAmount < 256 * 1024 || t.ws.readyState !== t.ws.OPEN) {
                clearInterval(wait);
                socket.resume();
              }
            }, 20);
          }
        });
        socket.resume();
      });
      const end = () => {
        clearTimeout(openTimer);
        if (t.streams.delete(id) && t.ws.readyState === t.ws.OPEN) t.ws.send(encodeFrame(FRAME_CLOSE, id));
      };
      socket.on('end', end);
      socket.on('close', end);
      t.ws.send(encodeFrame(FRAME_OPEN, id));
    };
    socket.on('data', onHello);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => clearTimeout(helloTimer));
  };
  const tlsServer: NetServer = createNetServer({ pauseOnConnect: false }, onConnection);

  const listen = (server: NetServer | HttpServer, port: number) =>
    new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, opts.host ?? '::', () => resolve((server.address() as AddressInfo).port));
    });
  const tlsPort = await listen(tlsServer, opts.tlsPort ?? 0);
  const tunnelPort = await listen(httpServer, opts.tunnelPort ?? 0);
  log(`edge: TLS passthrough on :${tlsPort}, tunnels on :${tunnelPort}, zone ${opts.zone}`);

  return {
    tlsPort,
    tunnelPort,
    tunnelHosts: () => [...tunnels.keys()],
    close: async () => {
      clearInterval(sweeper);
      for (const t of [...tunnels.values()]) dropTunnel(t, 'edge stopping');
      wss.close();
      await Promise.all([
        new Promise<void>((r) => tlsServer.close(() => r())),
        new Promise<void>((r) => {
          httpServer.closeAllConnections();
          httpServer.close(() => r());
        }),
      ]);
    },
  };
}
