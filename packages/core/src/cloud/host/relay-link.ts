import { WebSocket } from 'ws';
import { parseCloudRelayMessage, type CloudHostMessage, type CloudRelayMessage } from '../../relay/cloud-protocol.js';

const PING_MS = 10_000;
const LIVE_MS = 25_000;
const DEAD_MS = 40_000;

/**
 * The cloud host's one outbound connection: WSS to the relay (§2.7, "outbound
 * only"). Reconnects with backoff. The host has no listener on the internet.
 */
export class RelayLink {
  private ws: WebSocket | null = null;
  private stopped = false;
  private backoffMs = 1000;
  private ping: NodeJS.Timeout | null = null;
  private retry: NodeJS.Timeout | null = null;
  connected = false;
  private heard = 0;
  private readonly listeners: ((msg: CloudRelayMessage) => void)[] = [];

  constructor(
    private readonly url: string,
    private readonly handlers: {
      onOpen: () => void;
      onMessage: (msg: CloudRelayMessage) => void;
      onClose: (reason: string) => void;
    },
    private readonly log: (line: string) => void = () => {},
  ) {}

  /** The relay has answered within the last few pings: an open socket alone can be half of one. */
  live(): boolean {
    return this.connected && performance.now() - this.heard < LIVE_MS;
  }

  /** Hear what the relay says after the host's own handler has (host-push.ts). */
  listen(listener: (msg: CloudRelayMessage) => void): void {
    this.listeners.push(listener);
  }

  start(): void {
    this.stopped = false;
    this.open();
  }

  stop(): void {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    if (this.ping) clearInterval(this.ping);
    this.ws?.close();
    this.ws = null;
    this.connected = false;
  }

  send(msg: CloudHostMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  private open(): void {
    if (this.stopped) return;
    const ws = new WebSocket(this.url, { handshakeTimeout: 15_000 });
    this.ws = ws;
    ws.on('open', () => {
      this.connected = true;
      this.backoffMs = 1000;
      this.heard = performance.now();
      this.ping = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        // Silent through several pings: the path is gone, whatever the socket says.
        if (performance.now() - this.heard > DEAD_MS) ws.terminate();
        else ws.ping();
      }, PING_MS);
      this.handlers.onOpen();
    });
    ws.on('pong', () => (this.heard = performance.now()));
    ws.on('message', (data) => {
      this.heard = performance.now();
      const msg = parseCloudRelayMessage(String(data));
      if (!msg) return;
      this.handlers.onMessage(msg);
      for (const listener of this.listeners) listener(msg);
    });
    const closed = (reason: string) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.connected = false;
      if (this.ping) clearInterval(this.ping);
      this.handlers.onClose(reason);
      if (this.stopped) return;
      this.retry = setTimeout(() => this.open(), this.backoffMs);
      this.backoffMs = Math.min(this.backoffMs * 2, 30_000);
    };
    ws.on('close', (code, reason) => closed(`${code} ${String(reason)}`.trim()));
    ws.on('error', (err) => {
      this.log(`relay: ${err.message}`);
      closed(err.message);
    });
  }
}

export type RelayLogCopy = Extract<CloudRelayMessage, { type: 'cloud_log' }>;
export type RelayLogWaiter = (msg: RelayLogCopy | null) => void;

/** Ask the relay for its copies of the log and ledger. Resolves null when the relay is gone or does not answer in 10 s. */
export function fetchRelayCopies(link: RelayLink | null, waiters: RelayLogWaiter[]): Promise<RelayLogCopy | null> {
  return new Promise((resolve) => {
    if (!link?.send({ type: 'cloud_log_fetch' })) {
      resolve(null);
      return;
    }
    const timer = setTimeout(() => {
      const at = waiters.indexOf(done);
      if (at >= 0) waiters.splice(at, 1);
      resolve(null);
    }, 10_000);
    const done = (msg: RelayLogCopy | null) => {
      clearTimeout(timer);
      resolve(msg);
    };
    waiters.push(done);
  });
}
