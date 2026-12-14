import { createServer, type Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { generateSigningKeyPair, type SigningKeyPair } from '../keys.js';
import { CloudHostSession, parseHello } from '../channel.js';
import { toB64url } from '../encoding.js';
import { randomBytes } from 'node:crypto';

/**
 * A man-in-the-middle relay for the S1 checks (§16: 1, 2, 3, 8, 14, 15, 18).
 * It sits between clients and the real relay, records every frame in both
 * directions, and can:
 * - substitute its own cloud host identity key (answer a client's hello itself);
 * - drop, hold, swap or re-insert frames (rules);
 * - inject captured frames on a connection.
 * It is only ever a test double; it holds no real credential.
 */

export type CaptureRow = { at: number; conn: number; dir: 'up' | 'down'; text: string };
export type Dir = 'up' | 'down';
export type MitmRule = (input: { conn: MitmConn; dir: Dir; msg: Record<string, unknown>; text: string }) => 'drop' | void;

export class MitmConn {
  readonly pending: string[] = [];
  fakeHost: CloudHostSession | null = null;
  fakeAuth: Record<string, unknown> | null = null;
  constructor(
    readonly id: number,
    private readonly down: WebSocket,
    private readonly up: WebSocket,
  ) {}

  send(dir: Dir, text: string): void {
    const target = dir === 'up' ? this.up : this.down;
    if (target.readyState === WebSocket.OPEN) target.send(text);
    else if (dir === 'up') this.pending.push(text);
  }

  flush(): void {
    for (const text of this.pending.splice(0)) this.up.send(text);
  }

  close(): void {
    this.down.close();
    this.up.close();
  }
}

export class MitmRelay {
  readonly capture: CaptureRow[] = [];
  readonly conns: MitmConn[] = [];
  rules: MitmRule[] = [];
  /** When set, client hellos are answered by this key instead of the cloud host. */
  impersonation: SigningKeyPair | null = null;
  private server: Server | null = null;
  private wss: WebSocketServer | null = null;
  url = '';

  constructor(private readonly upstream: string) {}

  impersonateHost(): SigningKeyPair {
    this.impersonation = generateSigningKeyPair();
    return this.impersonation;
  }

  async start(port = 0, host = '127.0.0.1'): Promise<string> {
    this.server = createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    this.wss = new WebSocketServer({ server: this.server });
    this.wss.on('connection', (down) => this.accept(down));
    await new Promise<void>((resolve) => this.server!.listen(port, host, () => resolve()));
    const addr = this.server.address();
    const bound = typeof addr === 'object' && addr ? addr.port : port;
    this.url = `ws://${host}:${bound}/remote`;
    return this.url;
  }

  async close(): Promise<void> {
    for (const conn of this.conns) conn.close();
    for (const client of this.wss?.clients ?? []) client.terminate();
    await new Promise<void>((r) => (this.wss ? this.wss.close(() => r()) : r()));
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }

  /** Every captured text, for canary searches. */
  captureText(): string {
    return this.capture.map((row) => row.text).join('\n');
  }

  /** Captured client→host E2E frames (sealed boxes) on one connection. */
  sealedUp(conn: number): string[] {
    return this.capture
      .filter((r) => r.conn === conn && r.dir === 'up')
      .map((r) => JSON.parse(r.text) as Record<string, unknown>)
      .filter((m) => m.type === 'cloud_frame' && typeof m.frame === 'string' && (m.frame as string).includes('"t":"box"'))
      .map((m) => m.frame as string);
  }

  private accept(down: WebSocket): void {
    const up = new WebSocket(this.upstream);
    const conn = new MitmConn(this.conns.length + 1, down, up);
    this.conns.push(conn);
    up.on('open', () => conn.flush());
    up.on('message', (data) => this.pass(conn, 'down', String(data)));
    down.on('message', (data) => this.pass(conn, 'up', String(data)));
    const end = () => conn.close();
    up.on('close', end);
    down.on('close', end);
    up.on('error', end);
    down.on('error', end);
  }

  private pass(conn: MitmConn, dir: Dir, text: string): void {
    this.capture.push({ at: Date.now(), conn: conn.id, dir, text });
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      conn.send(dir, text);
      return;
    }
    if (dir === 'up' && this.impersonation && msg.type === 'cloud_frame' && typeof msg.frame === 'string') {
      if (this.fakeHost(conn, msg.frame)) return;
    }
    for (const rule of this.rules) if (rule({ conn, dir, msg, text }) === 'drop') return;
    conn.send(dir, text);
  }

  /** Answer as the cloud host with the substituted key. Returns true when handled. */
  private fakeHost(conn: MitmConn, frame: string): boolean {
    const key = this.impersonation!;
    if (!conn.fakeHost) {
      if (!parseHello(frame)) return false;
      conn.fakeHost = new CloudHostSession(key.secretKey, key.publicKey, toB64url(randomBytes(32)));
    }
    for (const step of conn.fakeHost.receive(frame)) {
      if (step.kind === 'send') conn.send('down', JSON.stringify({ type: 'cloud_frame', frame: step.frame }));
      else if (step.kind === 'auth') conn.fakeAuth = step.auth.message;
    }
    return true;
  }
}
