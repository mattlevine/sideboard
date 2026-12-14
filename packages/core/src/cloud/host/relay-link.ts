import { WebSocket } from 'ws';
import { parseCloudRelayMessage, type CloudHostMessage, type CloudRelayMessage } from '../../relay/cloud-protocol.js';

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

  constructor(
    private readonly url: string,
    private readonly handlers: {
      onOpen: () => void;
      onMessage: (msg: CloudRelayMessage) => void;
      onClose: (reason: string) => void;
    },
    private readonly log: (line: string) => void = () => {},
  ) {}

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
      this.ping = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.ping();
      }, 20_000);
      this.handlers.onOpen();
    });
    ws.on('message', (data) => {
      const msg = parseCloudRelayMessage(String(data));
      if (msg) this.handlers.onMessage(msg);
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
