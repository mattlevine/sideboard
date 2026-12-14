import { createPublicKey } from 'node:crypto';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  bearerToken,
  decodeFrame,
  EDGE_DEAD_AFTER_MS,
  EDGE_PING_MS,
  EDGE_TUNNEL_PATH,
  encodeFrame,
  FRAME_CLOSE,
  FRAME_CREDENTIAL,
  FRAME_DATA,
  FRAME_OPEN,
  FRAME_OPENED,
  hostInZone,
  verifyEdgeCredential,
} from './protocol.js';
import { parseProxyV1, parseSni } from './sni.js';

/**
 * The MCP edge: a public TCP listener (Fly raw TCP 443, `handlers = ['proxy_proto']`) that
 * reads only the SNI hostname of each TLS connection and pipes the encrypted
 * bytes to that Mac's tunnel. It holds no certificate for any Mac, so it never
 * sees tokens, tool calls, or prompts. Each Mac keeps one outbound WebSocket
 * tunnel (`/tunnel`, behind Fly's TLS on the edge's own name), authenticated by
 * a short-lived credential the relay signs (`protocol.ts`). The Mac renews it
 * over the tunnel (CREDENTIAL frame); a tunnel whose credential runs out is
 * dropped, so a Mac the relay stopped vouching for (signed out, forgotten)
 * loses its public address within one credential lifetime.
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
  /**
   * Open streams one client address may hold on one Mac. A client that sends a ClientHello and
   * then stalls holds a stream until the Mac's handshake deadline; this keeps one address from
   * taking all of `maxStreamsPerHost`.
   */
  maxStreamsPerSource?: number;
  newStreamsPerMinute?: number;
  /**
   * Connections start with a PROXY v1 header (Fly `handlers = ['proxy_proto']`) naming the
   * client's address. The edge passes that address to the Mac in OPEN, for its per-source limits.
   */
  proxyProtocol?: boolean;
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

/** `onOpened` is set until the Mac answers OPEN. */
type Stream = { socket: Socket; source: string; onOpened?: () => void };

type Tunnel = {
  host: string;
  deviceId: string;
  ws: WebSocket;
  /** Fires when the current credential expires. */
  expiry?: NodeJS.Timeout;
  streams: Map<number, Stream>;
  nextStream: number;
  lastPong: number;
  starts: number[];
};

/** TLS fatal alert `unrecognized_name` (112): "no Mac is connected for this name". */
const UNRECOGNIZED_NAME_ALERT = Buffer.from([0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 0x70]);

/** Pause a public socket while the tunnel holds this much unsent data. */
const TUNNEL_HIGH_WATER = 1024 * 1024;

export async function startEdgeServer(opts: EdgeOptions): Promise<EdgeHandle> {
  const log = opts.log ?? (() => {});
  const openTimeoutMs = opts.openTimeoutMs ?? 3000;
  const helloTimeoutMs = opts.helloTimeoutMs ?? 5000;
  const maxStreams = opts.maxStreamsPerHost ?? 16;
  const maxPerSource = opts.maxStreamsPerSource ?? 8;
  const perMinute = opts.newStreamsPerMinute ?? 120;
  const tunnels = new Map<string, Tunnel>();
  const relayKey = createPublicKey(opts.relayPublicKey);

  const dropTunnel = (t: Tunnel, why: string) => {
    clearTimeout(t.expiry);
    if (tunnels.get(t.host) === t) tunnels.delete(t.host);
    for (const s of t.streams.values()) s.socket.destroy();
    t.streams.clear();
    t.ws.terminate();
    log(`tunnel ${t.host} dropped: ${why}`);
  };

  /** Drop `t` when the credential it last showed runs out. */
  const expireAt = (t: Tunnel, exp: number) => {
    clearTimeout(t.expiry);
    // A credential lives minutes (EDGE_CREDENTIAL_TTL_MS), well under setTimeout's ceiling.
    t.expiry = setTimeout(() => dropTunnel(t, 'credential expired'), Math.max(exp - Date.now(), 0));
    t.expiry.unref();
  };

  /** A renewed credential: same name and Mac, later expiry. Anything else ends the tunnel. */
  const renew = (t: Tunnel, token: string) => {
    const claims = verifyEdgeCredential(relayKey, token, 'tunnel');
    if (!claims || hostInZone(claims.host, opts.zone) !== t.host || claims.deviceId !== t.deviceId) {
      dropTunnel(t, 'renewed credential rejected');
      return;
    }
    expireAt(t, claims.exp);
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
    const claims = verifyEdgeCredential(relayKey, bearerToken(req.headers.authorization), 'tunnel');
    const host = claims ? hostInZone(claims.host, opts.zone) : null;
    if (!claims || !host) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const old = tunnels.get(host);
      if (old) dropTunnel(old, 'replaced by a new tunnel');
      const t: Tunnel = { host, deviceId: claims.deviceId, ws, streams: new Map(), nextStream: 1, lastPong: Date.now(), starts: [] };
      expireAt(t, claims.exp);
      tunnels.set(host, t);
      log(`tunnel ${host} connected`);
      ws.on('pong', () => (t.lastPong = Date.now()));
      ws.on('ping', () => (t.lastPong = Date.now()));
      ws.on('message', (raw, isBinary) => {
        if (!isBinary) return;
        const frame = decodeFrame(raw);
        if (!frame) return;
        if (frame.type === FRAME_CREDENTIAL) return renew(t, frame.payload.toString('utf8'));
        const s = t.streams.get(frame.stream);
        if (!s) return;
        if (frame.type === FRAME_OPENED) {
          const opened = s.onOpened;
          s.onOpened = undefined;
          opened?.();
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
      else t.ws.ping();
    }
  }, EDGE_PING_MS);
  sweeper.unref();

  // --- Public TLS side ---------------------------------------------------
  const onConnection = (socket: Socket) => {
    socket.setNoDelay(true);
    let hello: Buffer = Buffer.alloc(0);
    let awaitingProxy = Boolean(opts.proxyProtocol);
    let source = socket.remoteAddress ?? '';
    const helloTimer = setTimeout(() => socket.destroy(), helloTimeoutMs);
    const refuse = () => {
      clearTimeout(helloTimer);
      socket.end(UNRECOGNIZED_NAME_ALERT);
    };
    const onHello = (chunk: Buffer) => {
      hello = Buffer.concat([hello, chunk]);
      if (awaitingProxy) {
        const proxy = parseProxyV1(hello);
        if (proxy.status === 'need-more') return;
        if (proxy.status === 'invalid') return socket.destroy();
        awaitingProxy = false;
        source = proxy.source ?? '';
        hello = proxy.rest;
      }
      const sni = parseSni(hello);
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
      let fromSource = 0;
      for (const s of t.streams.values()) if (s.source === source) fromSource += 1;
      if (source && fromSource >= maxPerSource) return refuse();
      t.starts.push(now);
      clearTimeout(helloTimer);
      const id = t.nextStream;
      t.nextStream = (t.nextStream % 0xfffffffe) + 1;
      // An asleep Mac leaves a half-open tunnel: fail this one and the tunnel.
      const openTimer = setTimeout(() => dropTunnel(t, `no answer to OPEN within ${openTimeoutMs}ms`), openTimeoutMs);
      const forward = (data: Buffer) => {
        opts.onBytes?.(t.host, 'in', data, id);
        const frame = encodeFrame(FRAME_DATA, id, data);
        if (t.ws.bufferedAmount < TUNNEL_HIGH_WATER) return t.ws.send(frame);
        // Backpressure: hold this client until the tunnel has written the frame.
        socket.pause();
        t.ws.send(frame, () => socket.resume());
      };
      t.streams.set(id, {
        socket,
        source,
        onOpened: () => {
          clearTimeout(openTimer);
          const first = hello;
          hello = Buffer.alloc(0); // the stream outlives the ClientHello
          forward(first);
          socket.on('data', forward);
          socket.resume();
        },
      });
      const end = () => {
        clearTimeout(openTimer);
        if (t.streams.delete(id) && t.ws.readyState === t.ws.OPEN) t.ws.send(encodeFrame(FRAME_CLOSE, id));
      };
      socket.on('end', end);
      socket.on('close', end);
      t.ws.send(encodeFrame(FRAME_OPEN, id, Buffer.from(source)));
    };
    socket.on('data', onHello);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => clearTimeout(helloTimer));
  };
  const tlsServer: NetServer = createNetServer(onConnection);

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
