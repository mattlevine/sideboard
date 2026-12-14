import { b64urlBytes, equalBytes } from '../encoding.js';
import { generateSigningKeyPair, pairingCode, type SigningKeyPair } from '../keys.js';
import { CloudClientSession, type AppMessage, type ClientMode } from '../channel.js';
import { mergeLogs, parseLogEntry, signLogEntry, type LogEntry, type LogTarget } from '../revocation-log.js';
import { advanceLedger, effectiveHashOf } from './client-ledger.js';
import { pullAuditPages } from './audit-pull.js';
import { signAttestation, verifyHostStatement } from '../statements.js';
import type { CloudClientState, CloudClientStore } from './client-state.js';

/**
 * A client of the cloud host: the owner Mac, an enrolled phone, or the test
 * "phone simulator". No Node APIs, so the phone app imports it as is.
 *
 * Connects to the relay, attaches to the cloud device, runs the E2E handshake
 * (docs/system/self-hosted-cloud.md §2.3), and then speaks the host's ops.
 * Every log entry it signs goes to its own state first, then to the relay
 * (outbox until acknowledged), then to the host.
 */

/** The WHATWG WebSocket surface (React Native, browsers, Node's `ws`). */
export type WebSocketLike = {
  readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: 'open' | 'message' | 'close' | 'error', fn: (event: { data?: unknown }) => void): void;
};

export type CloudClientOptions = {
  relayUrl: string;
  deviceId: string;
  /** Mac: the relay account credential. Phone: its Mac session tokens. */
  credentials: { accountToken?: string; sessionTokens?: string[] };
  store: CloudClientStore;
  openSocket: (url: string) => WebSocketLike;
  /** `owner` only for the first approval from the deploying Mac. */
  mode: ClientMode;
  ownerSecret?: string;
  /** Owner mode: the key `deploy` read through Fly exec. Compared byte for byte. */
  execKey?: string;
  now?: () => number;
  onEvent?: (event: CloudClientEvent) => void;
  /** Resume (sync, attest, audit) on its own whenever the relay says the host is back online. */
  autoResume?: boolean;
};

export type CloudClientEvent =
  | { kind: 'host-online'; online: boolean }
  | { kind: 'host-key-mismatch'; relayKey: string; relayCode: string; execCode: string }
  | { kind: 'session-open'; role: string; hold: boolean }
  | { kind: 'session-closed'; reason: string }
  | { kind: 'refused'; reason: string }
  | { kind: 'lock-confirmed' }
  | { kind: 'forgotten' };

type Waiter = { types: string[]; resolve: (msg: AppMessage) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> };
type RelayWaiter = { type: string; resolve: (msg: Record<string, unknown>) => void; timer: ReturnType<typeof setTimeout> };

export class CloudClientError extends Error {}

function sameKey(a: string, b: string | undefined): boolean {
  const left = b64urlBytes(a, 32);
  const right = b64urlBytes(b, 32);
  return Boolean(left && right && equalBytes(left, right));
}

export class CloudClient {
  private ws: WebSocketLike | null = null;
  private session: CloudClientSession | null = null;
  private waiters: Waiter[] = [];
  private relayWaiters: RelayWaiter[] = [];
  private sessionOpen: { resolve: (m: AppMessage) => void; reject: (e: Error) => void } | null = null;
  state: CloudClientState;
  hostOnline = false;
  attached = false;
  role: string | null = null;
  hold = true;
  boot: string | null = null;
  hostKey: string | null = null;
  lockStatement: Record<string, unknown> | null = null;
  /** What the relay refused in the last outbox flush (empty when it did not answer). */
  lastRefused: { id: string; reason: string }[] = [];
  readonly now: () => number;

  constructor(private readonly opts: CloudClientOptions) {
    this.now = opts.now ?? Date.now;
    this.state = opts.store.load();
    if (!this.state.device) {
      this.state.device = generateSigningKeyPair();
      this.save();
    }
  }

  get device(): SigningKeyPair {
    return this.state.device!;
  }

  private save(): void {
    this.opts.store.save(this.state);
  }

  note(event: string, data: Record<string, unknown>): void {
    this.state.localAudit.push({ time: this.now(), event, data });
    this.save();
  }

  /** Open the relay socket and attach to the cloud device. */
  connect(timeoutMs = 10_000): Promise<{ online: boolean; ownerBound: boolean }> {
    return new Promise((resolve, reject) => {
      const ws = this.opts.openSocket(this.opts.relayUrl);
      this.ws = ws;
      const timer = setTimeout(() => reject(new CloudClientError('relay attach timed out')), timeoutMs);
      ws.addEventListener('open', () => {
        this.sendRelay({ type: 'cloud_attach', deviceId: this.opts.deviceId, ...this.opts.credentials });
      });
      ws.addEventListener('message', (event) => {
        if (this.ws !== ws) return;
        const msg = this.parse(event.data);
        if (!msg) return;
        if (msg.type === 'cloud_attached') {
          clearTimeout(timer);
          this.attached = true;
          this.hostOnline = msg.online === true;
          resolve({ online: this.hostOnline, ownerBound: msg.ownerBound === true });
        } else if (msg.type === 'error' && !this.attached) {
          clearTimeout(timer);
          reject(new CloudClientError(String(msg.message ?? 'relay error')));
        }
        this.onRelay(msg);
      });
      ws.addEventListener('close', () => {
        // A socket this client already replaced must not end the new session.
        if (this.ws !== ws) return;
        this.attached = false;
        this.endSession('relay connection closed');
      });
    });
  }

  /** The relay socket is open (attached or not). */
  isOpen(): boolean {
    return Boolean(this.ws && this.ws.readyState === 1);
  }

  close(): void {
    this.ws?.close();
    this.ws = null;
    this.attached = false;
    this.endSession('closed');
  }

  private parse(data: unknown): Record<string, unknown> | null {
    try {
      const value = JSON.parse(String(data)) as unknown;
      return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  private sendRelay(msg: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== 1) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  private waitRelay(type: string, timeoutMs: number): Promise<Record<string, unknown> | null> {
    return new Promise((resolve) => {
      const waiter: RelayWaiter = {
        type,
        resolve: (msg) => resolve(msg),
        timer: setTimeout(() => {
          this.relayWaiters = this.relayWaiters.filter((w) => w !== waiter);
          resolve(null);
        }, timeoutMs),
      };
      this.relayWaiters.push(waiter);
    });
  }

  private onRelay(msg: Record<string, unknown>): void {
    for (const waiter of [...this.relayWaiters]) {
      if (waiter.type === msg.type || (msg.type === 'error' && waiter.type !== 'cloud_attached')) {
        clearTimeout(waiter.timer);
        this.relayWaiters = this.relayWaiters.filter((w) => w !== waiter);
        waiter.resolve(msg);
        break;
      }
    }
    switch (msg.type) {
      case 'cloud_host':
        this.hostOnline = msg.online === true;
        // Offline, or a host that just (re)registered: any earlier session is gone with its socket.
        if (!this.hostOnline || this.role) this.endSession(this.hostOnline ? 'cloud host reconnected' : 'cloud host offline');
        this.opts.onEvent?.({ kind: 'host-online', online: this.hostOnline });
        // A restarted host waits in hold for one of the person's devices: an online device attests with no tap.
        if (this.hostOnline && this.opts.autoResume && !this.role) void this.resume().catch((err) => this.note('resume-failed', { reason: err instanceof Error ? err.message : String(err) }));
        return;
      case 'cloud_attached':
        this.attached = true;
        this.hostOnline = msg.online === true;
        return;
      case 'cloud_closed':
        // The relay dropped this channel (the host closed it, or the credential lapsed): attach again for a new session.
        this.attached = false;
        this.endSession(String(msg.reason ?? 'closed'));
        if (msg.reason === 'forgotten') this.opts.onEvent?.({ kind: 'forgotten' });
        return;
      case 'cloud_frame':
        if (typeof msg.frame === 'string') this.onFrame(msg.frame);
        return;
    }
  }

  private endSession(reason: string): void {
    if (this.session && !this.session.closed) this.session.closed = true;
    this.session = null;
    this.role = null;
    this.sessionOpen?.reject(new CloudClientError(reason));
    this.sessionOpen = null;
    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(new CloudClientError(reason));
    }
    this.opts.onEvent?.({ kind: 'session-closed', reason });
  }

  /**
   * Owner mode is for the first approval only. Once this device's own
   * `owner-bound` entry is in its log, it is the enrolled owner.
   */
  get mode(): ClientMode {
    if (this.opts.mode !== 'owner') return this.opts.mode;
    const me = this.device.publicKey;
    return this.state.log.some((e) => e.kind === 'owner-bound' && e.device === me) ? 'enrolled' : 'owner';
  }

  /** Resolves when the relay says the cloud host is online (or after `timeoutMs`). */
  async waitForHost(timeoutMs = 10_000): Promise<boolean> {
    const start = this.now();
    while (!this.hostOnline && this.attached && this.now() - start < timeoutMs) await new Promise((r) => setTimeout(r, 50));
    return this.hostOnline;
  }

  /**
   * Run the handshake. In owner mode the host key is checked against `execKey`
   * first. A host that restarts mid-handshake ("cloud host offline") is waited
   * for and tried again, up to three times; every other refusal is final.
   */
  /** Attach again on the open relay socket after the relay closed this client's channel. */
  async reattach(timeoutMs = 10_000): Promise<void> {
    if (this.attached && this.isOpen()) return;
    if (!this.ws || this.ws.readyState !== 1) {
      await this.connect(timeoutMs);
      return;
    }
    this.sendRelay({ type: 'cloud_attach', deviceId: this.opts.deviceId, ...this.opts.credentials });
    const reply = await this.waitRelay('cloud_attached', timeoutMs);
    if (reply?.type !== 'cloud_attached') throw new CloudClientError(String(reply?.message ?? 'relay attach failed'));
  }

  async openSession(timeoutMs = 10_000): Promise<AppMessage> {
    for (let attempt = 1; ; attempt++) {
      await this.reattach(timeoutMs);
      await this.waitForHost(timeoutMs);
      try {
        return await this.handshake(timeoutMs);
      } catch (err) {
        if (attempt >= 3 || !(err instanceof Error) || err.message !== 'cloud host offline') throw err;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
  }

  private handshake(timeoutMs: number): Promise<AppMessage> {
    const mode = this.mode;
    const session = new CloudClientSession({
      clientSecretKey: this.device.secretKey,
      clientPublicKey: this.device.publicKey,
      mode,
      ...(this.opts.ownerSecret ? { ownerSecret: this.opts.ownerSecret } : {}),
      acceptHostKey: (key) => (mode === 'owner' ? sameKey(key, this.opts.execKey) : sameKey(key, this.state.pinnedHostKey ?? undefined)),
    });
    this.session = session;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.sessionOpen = null;
        reject(new CloudClientError('handshake timed out'));
      }, timeoutMs);
      this.sessionOpen = {
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      if (!this.sendRelay({ type: 'cloud_frame', frame: session.start() })) this.endSession('relay not connected');
    });
  }

  private onFrame(frame: string): void {
    const session = this.session;
    if (!session) return;
    const extra = {
      entries: this.state.log,
      ...(this.state.ledgerHead ? { ledgerHead: this.state.ledgerHead } : {}),
      ...(this.state.ownerFinal ? { ownerFinal: this.state.ownerFinal } : {}),
    };
    for (const step of session.receive(frame, extra)) {
      if (step.kind === 'send') this.sendRelay({ type: 'cloud_frame', frame: step.frame });
      else if (step.kind === 'refused-host-key') {
        const execCode = this.opts.execKey ? pairingCode(this.opts.execKey) : 'none';
        const relayCode = b64urlBytes(step.hostKey, 32) ? pairingCode(step.hostKey) : 'invalid key';
        this.note('host-key-mismatch', { relayCode, execCode, mode: this.mode });
        this.opts.onEvent?.({ kind: 'host-key-mismatch', relayKey: step.hostKey, relayCode, execCode });
        this.endSession('host key mismatch');
      } else if (step.kind === 'open') {
        this.hostKey = step.hostKey;
        this.boot = step.boot;
      } else if (step.kind === 'close') {
        this.note('session-closed', { reason: step.reason });
        this.endSession(step.reason);
      } else this.onApp(step.message);
    }
  }

  private onApp(message: AppMessage): void {
    if (message.type === 'welcome') {
      this.role = String(message.role ?? '');
      this.hold = message.hold !== false;
      if (Array.isArray(message.missing)) this.mergeLog(message.missing);
      this.acceptLedgerTail(message.ledgerTail);
      this.save();
      this.opts.onEvent?.({ kind: 'session-open', role: this.role, hold: this.hold });
      this.sessionOpen?.resolve(message);
      this.sessionOpen = null;
      return;
    }
    if (message.type === 'refused') {
      this.note('refused', { reason: message.reason });
      this.opts.onEvent?.({ kind: 'refused', reason: String(message.reason) });
      this.sessionOpen?.reject(new CloudClientError(String(message.reason)));
      this.sessionOpen = null;
      return;
    }
    if (message.type === 'lock-confirmed') {
      const statement = this.hostKey ? verifyHostStatement(this.hostKey, message.statement) : null;
      if (statement && statement.kind === 'lock-confirm') {
        const lockIds = new Set(statement.lockIds);
        if (this.state.log.some((e) => e.kind === 'lock' && lockIds.has(e.id))) {
          this.lockStatement = statement;
          this.opts.onEvent?.({ kind: 'lock-confirmed' });
        }
      }
    }
    if (message.type === 'synced' && !this.waiters.some((w) => w.types.includes('synced'))) {
      this.takeSynced(message);
      this.opts.onEvent?.({ kind: 'session-open', role: this.role ?? '', hold: this.hold });
      return;
    }
    for (const waiter of [...this.waiters]) {
      if (waiter.types.includes(message.type) || message.type === 'error') {
        clearTimeout(waiter.timer);
        this.waiters = this.waiters.filter((w) => w !== waiter);
        if (message.type === 'error' && !waiter.types.includes('error')) waiter.reject(new CloudClientError(String(message.message)));
        else waiter.resolve(message);
        return;
      }
    }
  }

  /** Send one op inside the session and wait for its reply. */
  request(message: Record<string, unknown>, replyTypes: string[], timeoutMs = 10_000): Promise<AppMessage> {
    if (!this.session || !this.role) return Promise.reject(new CloudClientError('no open session'));
    const frame = this.session.seal(message);
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        types: replyTypes,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== waiter);
          reject(new CloudClientError(`${String(message.type)} timed out`));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
      this.sendRelay({ type: 'cloud_frame', frame });
    });
  }

  mergeLog(raws: unknown[]): void {
    const parsed = raws.map((r) => parseLogEntry(r)).filter((e): e is LogEntry => e !== null);
    this.state.log = mergeLogs(this.state.log, parsed);
  }

  /** Sign a new entry with this device's key and keep it before sending it anywhere. */
  sign(kind: LogEntry['kind'], target: LogTarget): LogEntry {
    const host = this.hostKey ?? this.state.pinnedHostKey;
    if (!host) throw new CloudClientError('no cloud host key yet');
    this.state.counter += 1;
    const entry = signLogEntry(this.device.secretKey, { host, counter: this.state.counter, kind, target, time: this.now() });
    this.state.log = mergeLogs(this.state.log, [entry]);
    this.state.outbox.push(entry);
    this.save();
    return entry;
  }

  /** Store outbox entries on the relay. Resolves with the ids it acknowledged. */
  async flushOutbox(timeoutMs = 3000): Promise<string[]> {
    if (this.state.outbox.length === 0) return [];
    // The outbox goes to the relay whether or not a session is open; a closed channel is attached again.
    if (!this.attached && this.isOpen()) await this.reattach(timeoutMs).catch(() => undefined);
    if (!this.sendRelay({ type: 'cloud_log_append', entries: this.state.outbox })) return [];
    const ack = await this.waitRelay('cloud_log_ack', timeoutMs);
    const accepted = Array.isArray(ack?.accepted) ? (ack!.accepted as string[]) : [];
    this.lastRefused = Array.isArray(ack?.refused) ? (ack!.refused as { id: string; reason: string }[]) : [];
    this.state.relayAcked = [...new Set([...this.state.relayAcked, ...accepted])];
    this.state.outbox = this.state.outbox.filter((e) => !accepted.includes(e.id));
    this.save();
    return accepted;
  }

  /** Send the whole log; take what the host has; verify its signed acknowledgement. */
  async sync(timeoutMs = 10_000): Promise<{ logHash: string; ackIds: string[] }> {
    const reply = await this.request({ type: 'sync', entries: this.state.log }, ['synced'], timeoutMs);
    const ackIds = this.takeSynced(reply);
    return { logHash: String(reply.logHash ?? ''), ackIds };
  }

  /** Sync, then attest freshness for this boot (the host leaves hold). */
  /**
   * A `synced` reply, asked for now or answered late (a host that was frozen
   * answers after the request timed out): its signed acknowledgement still counts.
   */
  private takeSynced(reply: AppMessage): string[] {
    if (Array.isArray(reply.missing)) this.mergeLog(reply.missing);
    const ack = this.hostKey ? verifyHostStatement(this.hostKey, reply.ack) : null;
    const ackIds = ack && ack.kind === 'log-ack' && ack.boot === this.boot ? ack.ids : [];
    this.state.hostAcked = [...new Set([...this.state.hostAcked, ...ackIds])];
    this.hold = reply.hold !== false;
    this.save();
    return ackIds;
  }

  async attest(): Promise<boolean> {
    const synced = await this.sync();
    const mine = this.effectiveHash();
    if (synced.logHash !== mine) return false;
    const head = this.state.ledgerHead ?? { seq: 0, head: 'genesis' };
    const body = { host: this.hostKey!, boot: this.boot!, logHash: mine, ledgerSeq: head.seq, ledgerHead: head.head };
    const reply = await this.request({ type: 'attest', logHash: mine, ledgerSeq: head.seq, ledgerHead: head.head, sig: signAttestation(this.device.secretKey, body) }, ['attested']);
    this.acceptLedgerTail(reply.ledgerTail);
    this.hold = false;
    this.save();
    return true;
  }

  /** Ask the relay to forget the cloud device for a stored `lock` entry (Lock's relay half). */
  async forget(lockId: string, timeoutMs = 3000): Promise<boolean> {
    if (!this.sendRelay({ type: 'cloud_forget', lockId, deviceId: this.opts.deviceId, ...this.opts.credentials })) return false;
    const reply = await this.waitRelay('cloud_forgotten', timeoutMs);
    return reply?.type === 'cloud_forgotten';
  }

  /** See client-ledger.ts: the checkpoint only moves forward, along the pinned host's signed chain. */
  private acceptLedgerTail(tail: unknown): void {
    if (advanceLedger(this.state, tail, this.hostKey ?? this.state.pinnedHostKey)) this.save();
  }

  effectiveHash(): string {
    return effectiveHashOf(this.state, this.hostKey ?? this.state.pinnedHostKey ?? '');
  }

  private resuming: Promise<void> | null = null;

  /** Attach, send the outbox, open a session, sync, attest if the host is in hold, and copy new audit entries. */
  resume(): Promise<void> {
    this.resuming ??= (async () => {
      try {
        await this.reattach();
        await this.flushOutbox();
        if (!this.role) await this.openSession();
        await this.sync();
        if (this.hold) await this.attest();
        await this.pullAudit();
      } finally {
        this.resuming = null;
      }
    })();
    return this.resuming;
  }

  async pullAudit(): Promise<{ ok: boolean; added: number; breakAt?: number }> {
    const result = await pullAuditPages(this);
    this.save();
    return result;
  }
}
