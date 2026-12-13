import { Duplex } from 'node:stream';
import { WebSocket } from 'ws';
import {
  decodeFrame,
  EDGE_DEAD_AFTER_MS,
  EDGE_PING_MS,
  encodeFrame,
  FRAME_CLOSE,
  FRAME_CREDENTIAL,
  FRAME_DATA,
  FRAME_OPEN,
  FRAME_OPENED,
} from './protocol.js';

/**
 * The Mac's end of the edge tunnel: one outbound WebSocket that carries every
 * public TLS connection for this Mac's hostname as a stream. Each stream is a
 * plain Duplex of encrypted bytes; the caller terminates TLS on it with the
 * Mac's own certificate. Reconnects with backoff, and treats two missed pongs
 * (a sleep, a dead Wi-Fi) as a dead socket.
 */

export type TunnelState = 'connecting' | 'connected' | 'disconnected';

export type TunnelOptions = {
  /** `wss://<edge>/tunnel` (ws:// for a local edge). */
  url: string;
  /** Current relay-signed credential; called on every (re)connect. */
  credential: () => string | Promise<string>;
  /** A new public connection (`remoteAddress`: the client's, when the edge knows it). Pipe it into a TLS server socket. */
  onStream: (stream: Duplex & { remoteAddress?: string }) => void;
  onState?: (state: TunnelState, detail?: string) => void;
  log?: (line: string) => void;
};

export type TunnelHandle = {
  /** Show the edge a renewed credential; it drops a tunnel whose credential runs out. */
  renewCredential(credential: string): void;
  close(): void;
};

class TunnelStream extends Duplex {
  private sentClose = false;
  constructor(
    private readonly ws: WebSocket,
    readonly id: number,
    private readonly forget: (id: number) => void,
    /** The assistant's address as the edge saw it, or undefined. */
    readonly remoteAddress: string | undefined,
  ) {
    super();
  }
  override _read(): void {}
  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    if (this.ws.readyState !== WebSocket.OPEN) return cb(new Error('tunnel closed'));
    this.ws.send(encodeFrame(FRAME_DATA, this.id, chunk), cb);
  }
  override _final(cb: (err?: Error | null) => void): void {
    this.sendClose();
    cb();
  }
  override _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
    this.sendClose();
    cb(err);
  }
  /** The edge or the client closed this connection. */
  remoteClosed(): void {
    this.sentClose = true;
    this.forget(this.id);
    this.push(null);
    this.destroy();
  }
  private sendClose(): void {
    if (this.sentClose) return;
    this.sentClose = true;
    this.forget(this.id);
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(encodeFrame(FRAME_CLOSE, this.id));
  }
}

export function connectEdgeTunnel(opts: TunnelOptions): TunnelHandle {
  const log = opts.log ?? (() => {});
  let ws: WebSocket | null = null;
  let stopped = false;
  let delay = 1000;
  let retry: NodeJS.Timeout | null = null;
  let pinger: NodeJS.Timeout | null = null;
  let isUp = false;

  const connect = async () => {
    if (stopped) return;
    opts.onState?.('connecting');
    let credential: string;
    try {
      credential = await opts.credential();
    } catch (err) {
      return scheduleRetry(`no credential: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (stopped) return;
    const sock = new WebSocket(opts.url, { headers: { authorization: `Bearer ${credential}` }, maxPayload: 1024 * 1024 });
    ws = sock;
    const streams = new Map<number, TunnelStream>();
    let lastPong = Date.now();
    sock.on('open', () => {
      isUp = true;
      delay = 1000;
      opts.onState?.('connected');
      log('edge tunnel connected');
      pinger = setInterval(() => {
        if (Date.now() - lastPong > EDGE_DEAD_AFTER_MS) {
          log('edge tunnel missed keepalive; reconnecting');
          sock.terminate();
          return;
        }
        sock.ping();
      }, EDGE_PING_MS);
      pinger.unref();
    });
    sock.on('pong', () => (lastPong = Date.now()));
    sock.on('ping', () => (lastPong = Date.now()));
    sock.on('message', (raw, isBinary) => {
      if (!isBinary) return;
      const frame = decodeFrame(raw);
      if (!frame) return;
      if (frame.type === FRAME_OPEN) {
        const stream = new TunnelStream(sock, frame.stream, (id) => streams.delete(id), frame.payload.toString('utf8') || undefined);
        streams.set(frame.stream, stream);
        sock.send(encodeFrame(FRAME_OPENED, frame.stream));
        opts.onStream(stream);
        return;
      }
      const stream = streams.get(frame.stream);
      if (!stream) return;
      if (frame.type === FRAME_DATA) stream.push(frame.payload);
      else if (frame.type === FRAME_CLOSE) stream.remoteClosed();
    });
    sock.on('unexpected-response', (_req, res) => {
      const why = res.statusCode === 401 ? 'the edge refused this Mac\'s credential' : `edge answered HTTP ${res.statusCode}`;
      sock.terminate();
      scheduleRetry(why);
    });
    sock.on('error', (err) => log(`edge tunnel error: ${err.message}`));
    sock.on('close', () => {
      if (pinger) clearInterval(pinger);
      pinger = null;
      for (const s of streams.values()) s.remoteClosed();
      streams.clear();
      if (ws === sock) ws = null;
      if (isUp) {
        isUp = false;
        scheduleRetry('tunnel closed');
      } else if (!retry) scheduleRetry('could not reach the edge');
    });
  };

  const scheduleRetry = (why: string) => {
    if (stopped || retry) return;
    opts.onState?.('disconnected', why);
    retry = setTimeout(() => {
      retry = null;
      void connect();
    }, delay);
    retry.unref();
    delay = Math.min(delay * 2, 30_000);
  };

  void connect();
  return {
    renewCredential: (credential) => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(encodeFrame(FRAME_CREDENTIAL, 0, Buffer.from(credential)));
    },
    close: () => {
      stopped = true;
      if (retry) clearTimeout(retry);
      if (pinger) clearInterval(pinger);
      ws?.close();
      ws = null;
    },
  };
}
