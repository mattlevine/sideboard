import { generateSigningKeyPair, isPublicKey, pairingCode, type SigningKeyPair } from '../keys.js';
import { UNSENT_BESIDE_JOURNAL, CloudClientSession, type AppMessage, type ClientCaps, type ClientMode, type HostFeatures } from '../channel.js';
import { KNOWN_LOG_KINDS, mergeLogs, parseLogEntry, signLogEntry, type LogEntry, type LogTarget } from '../revocation-log.js';
import { APPROVAL_KINDS } from '../approvals.js';
import { advanceLedger, attestHost, effectiveHashOf, syncLog, takeSynced } from './client-ledger.js';
import { continueAudit, type AuditResult } from './audit-pull.js';
import { catchUp, type CatchUpResult } from './client-journal.js';
import { resumeUntilCurrent, type ResumeStep } from './client-resume.js';
import { finishLate, flushLogOutbox, HostRefusal, MemorySecretSource, type SecretSource } from './client-outbox.js';
import { verifyHostStatement } from '../statements.js';
import type { CloudClientState } from './client-state.js';

/**
 * A client of the cloud host: the owner Mac, an enrolled phone, or the test
 * "phone simulator". No Node APIs, so the phone app imports it as is.
 *
 * Connects to the relay, attaches to the cloud device, runs the E2E handshake
 * (docs/system/self-hosted-cloud.md §2.3), and then speaks the host's ops.
 * Every log entry it signs goes to its own state first, then to the relay
 * (outbox until acknowledged), then to the host.
 */

export type { CloudClientEvent, CloudClientOptions, WebSocketLike } from './client-types.js';
import { parseRelayJson, sameKey, type CloudClientEvent, type CloudClientOptions, type RelayWaiter, type Waiter, type WebSocketLike } from './client-types.js';
import { CLOUD_BUSY } from '../../relay/cloud-protocol.js';

export class CloudClientError extends Error {}
export const BUSY_PAUSE_MS = 1000; // after a "busy" refusal, before resuming

/** §19.1 R6: what this client library speaks. */
export const CLIENT_CAPS: ClientCaps = { proto: 1, ops: ['push', 'approval', 'mcp-policy', 'mac-defaults'], approvalKinds: [...APPROVAL_KINDS], logKinds: [...KNOWN_LOG_KINDS], journal: UNSENT_BESIDE_JOURNAL };

export class CloudClient {
  private ws: WebSocketLike | null = null;
  private session: CloudClientSession | null = null;
  private waiters: Waiter[] = [];
  private relayWaiters: RelayWaiter[] = [];
  private sessionOpen: { resolve: (m: AppMessage) => void; reject: (e: Error) => void } | null = null;
  state: CloudClientState;
  hostOnline = false;
  /** Times the relay has said the host is online: any session made before the last one is gone. */
  hostArrivals = 0;
  attached = false;
  role: string | null = null;
  hold = true;
  boot: string | null = null;
  hostKey: string | null = null;
  lockStatement: Record<string, unknown> | null = null;
  /** What the relay refused in the last outbox flush (empty when it did not answer). */
  lastRefused: { id: string; reason: string }[] = [];
  /** Set by catch-up while journal frames stream in (client-journal.ts). */
  journalPage: ((message: AppMessage) => void) | null = null;
  /** The step the last resume reached (client-resume.ts). */
  resumeStep: ResumeStep = 'connect';
  /** What the host said it speaks in its signed `ready` (§19.1 R6); null for an older host. */
  features: HostFeatures | null = null;
  /** What the host says it can do, in `welcome` rather than the signed `ready`: an older app ignores it. */
  hostLists: string[] = [];
  readonly secrets: SecretSource;
  onTransmit?: (opId: string, phase: 'saved' | 'written') => void;
  readonly now: () => number;

  constructor(private readonly opts: CloudClientOptions) {
    this.now = opts.now ?? Date.now;
    this.state = opts.store.load();
    if (!this.state.device) {
      this.state.device = generateSigningKeyPair();
      this.save();
    }
    this.secrets = opts.secrets ?? new MemorySecretSource();
  }

  /** What this client negotiates (§19.1 R6); null when playing a client from before R6. */
  get caps(): ClientCaps | null {
    return this.opts.caps === false ? null : (this.opts.caps ?? CLIENT_CAPS);
  }

  /** An audit chain break waits for the person's decision: only log sync, attestation, Lock and status run. */
  get restricted(): boolean {
    return this.state.auditBreak !== null;
  }

  /** Send with no reply expected (journal frames answer through {@link journalPage}). */
  send(message: Record<string, unknown>): void {
    if (!this.session || !this.role) throw new CloudClientError('no open session');
    this.sendRelay({ type: 'cloud_frame', frame: this.session.seal(message) });
  }

  /** Leave this channel after a frame that does not verify. */
  abandon(reason: string): void {
    this.note('session-closed', { reason });
    this.sendRelay({ type: 'cloud_detach' });
    this.attached = false;
    this.endSession(reason);
  }

  emit(event: CloudClientEvent): void {
    this.opts.onEvent?.(event);
  }

  get device(): SigningKeyPair {
    return this.state.device!;
  }

  save(): void {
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
        const msg = parseRelayJson(event.data);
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
      ws.addEventListener('error', () => void (this.ws === ws && !this.attached && (clearTimeout(timer), reject(new CloudClientError('relay unreachable'))))); // unlistened, ws throws it in main (relay down); 'close' ends the session
      ws.addEventListener('close', () => {
        if (this.ws !== ws) return; // A socket this client already replaced must not end the new session.
        this.attached = false;
        this.endSession('relay connection closed');
      });
    });
  }

  /** The relay socket is open (attached or not). */
  isOpen(): boolean {
    return Boolean(this.ws && this.ws.readyState === 1);
  }
  isClosed(): boolean { return !this.ws || this.ws.readyState > 1; } // closed, or given up: not one still connecting

  close(): void {
    this.ws?.close();
    this.ws = null;
    this.attached = this.hostOnline = false;
    this.endSession('closed');
  }

  sendRelay(msg: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== 1) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  waitRelay(type: string, timeoutMs: number): Promise<Record<string, unknown> | null> {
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
      if (waiter.type === msg.type || (msg.type === 'error' && msg.message !== CLOUD_BUSY && waiter.type !== 'cloud_attached')) {
        clearTimeout(waiter.timer);
        this.relayWaiters = this.relayWaiters.filter((w) => w !== waiter);
        waiter.resolve(msg);
        break;
      }
    }
    switch (msg.type) {
      case 'cloud_host':
        this.hostOnline = msg.online === true;
        if (this.hostOnline) this.hostArrivals++;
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
      case 'error':
        if (msg.message === CLOUD_BUSY) this.onBusy();
        return;
    }
  }

  /** §5.1: a refused frame never reached the host, so this session's counters disagree. Leave it (waiters fail "cloud host busy", retryable); with autoResume, resume after a pause (outbox replays by opId). */
  private onBusy(): void {
    this.abandon('cloud host busy');
    if (this.opts.autoResume) setTimeout(() => void this.resume().catch((err) => this.note('resume-failed', { reason: err instanceof Error ? err.message : String(err) })), BUSY_PAUSE_MS);
  }

  private endSession(reason: string): void {
    if (this.session && !this.session.closed) this.session.closed = true;
    this.session = null;
    this.role = null;
    this.sessionOpen?.reject(new CloudClientError(reason));
    this.sessionOpen = null;
    this.journalPage?.({ type: 'closed', reason });
    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(new CloudClientError(reason));
    }
    this.opts.onEvent?.({ kind: 'session-closed', reason });
  }

  /** Owner mode is for the first approval only; with its own `owner-bound` logged, this device is the enrolled owner. */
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

  /** Attach again after the relay closed this client's channel; `again` asks anew, for whether the host is there now. */
  async reattach(timeoutMs = 10_000, again = false): Promise<void> {
    if (!again && this.attached && this.isOpen()) return;
    if (!this.ws || this.ws.readyState !== 1) {
      await this.connect(timeoutMs);
      return;
    }
    this.sendRelay({ type: 'cloud_attach', deviceId: this.opts.deviceId, ...this.opts.credentials });
    const reply = await this.waitRelay('cloud_attached', timeoutMs);
    if (reply?.type !== 'cloud_attached') throw new CloudClientError(String(reply?.message ?? 'relay attach failed'));
  }

  /**
   * Run the handshake. In owner mode the host key is checked against `execKey`
   * first. A host that restarts mid-handshake ("cloud host offline") is waited
   * for and tried again, up to three times; every other refusal is final.
   */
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
      ...(this.caps ? { caps: this.caps } : {}),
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
        const relayCode = isPublicKey(step.hostKey) ? pairingCode(step.hostKey) : 'invalid key';
        this.note('host-key-mismatch', { relayCode, execCode, mode: this.mode });
        this.opts.onEvent?.({ kind: 'host-key-mismatch', relayKey: step.hostKey, relayCode, execCode });
        this.endSession('host key mismatch');
      } else if (step.kind === 'open') {
        this.hostKey = step.hostKey;
        this.boot = step.boot;
        this.features = step.features;
        // No overlap on proto: only the relay-level Lock works across versions.
        if (step.features && this.caps && step.features.proto !== this.caps.proto) {
          this.note('update-needed', { hostProto: step.features.proto });
          this.abandon('update needed: your cloud host speaks another protocol version');
          return;
        }
      } else if (step.kind === 'close') {
        // A dropped or reordered frame: leave this channel, so the next session starts on a new one.
        this.abandon(step.reason);
      } else this.onApp(step.message);
    }
  }

  private onApp(message: AppMessage): void {
    if (message.type === 'welcome') {
      this.role = String(message.role ?? '');
      this.hold = message.hold !== false;
      this.hostLists = Array.isArray(message.features) ? message.features.filter((f): f is string => typeof f === 'string') : [];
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
        // `lockStatement` answers this device's own Lock only.
        if (this.state.log.some((e) => e.kind === 'lock' && lockIds.has(e.id))) this.lockStatement = statement;
        // The pinned host says it is locked, whoever asked: a phone hears of the Mac's Lock here.
        this.opts.onEvent?.({ kind: 'lock-confirmed' });
      }
    }
    const journalFrame = ['journal-page', 'snapshot-page', 'snapshot-required'].includes(message.type) || (message.type === 'held' && (message.op === 'resume' || message.op === 'snapshot'));
    if (journalFrame && this.journalPage) {
      this.journalPage(message);
      return;
    }
    if (message.type === 'synced' && !this.waiters.some((w) => w.types.includes('synced'))) {
      this.takeSynced(message);
      this.opts.onEvent?.({ kind: 'session-open', role: this.role ?? '', hold: this.hold });
      return;
    }
    // An error answers the request it names (`op`); an `op` reply answers only its own `opId`.
    const op = message.type === 'error' && typeof message.op === 'string' ? message.op : null;
    for (const waiter of [...this.waiters]) {
      const other = waiter.opId !== undefined && typeof message.opId === 'string' && message.opId !== waiter.opId;
      if (!other && (waiter.types.includes(message.type) || (message.type === 'error' && (op === null || waiter.op === op)))) {
        clearTimeout(waiter.timer);
        this.waiters = this.waiters.filter((w) => w !== waiter);
        if (message.type === 'error' && !waiter.types.includes('error')) waiter.reject(new HostRefusal(String(message.message)));
        else waiter.resolve(message);
        return;
      }
    }
    if (message.type === 'op-result') finishLate(this, message); // a late reply still finishes its own operation
  }

  /** Send one op inside the session and wait for its reply. */
  request(message: Record<string, unknown>, replyTypes: string[], timeoutMs = 10_000): Promise<AppMessage> {
    if (!this.session || !this.role) return Promise.reject(new CloudClientError('no open session'));
    const frame = this.session.seal(message);
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        op: String(message.type), ...(message.type === 'op' && typeof message.opId === 'string' ? { opId: message.opId } : {}),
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
  flushOutbox(timeoutMs = 3000): Promise<string[]> {
    return flushLogOutbox(this, timeoutMs);
  }

  /** Send the whole log; take what the host has; verify its signed acknowledgement (client-ledger.ts). */
  sync(timeoutMs = 10_000): Promise<{ logHash: string; ackIds: string[] }> {
    return syncLog(this, timeoutMs);
  }

  /** A `synced` reply, asked for now or answered late: its signed acknowledgement still counts. */
  takeSynced(reply: AppMessage): string[] {
    return takeSynced(this, reply);
  }

  /** Sync, then attest freshness for this boot (the host leaves hold). */
  attest(): Promise<boolean> {
    return attestHost(this);
  }

  /** Lock's relay half: forget the cloud device for a stored `lock` entry. The relay's `cloud_forgotten` (S3b: with `edgeReachableUntil`), or null. */
  async forget(lockId: string, timeoutMs = 3000): Promise<Record<string, unknown> | null> {
    if (!this.sendRelay({ type: 'cloud_forget', lockId, deviceId: this.opts.deviceId, ...this.opts.credentials })) return null;
    const reply = await this.waitRelay('cloud_forgotten', timeoutMs);
    return reply?.type === 'cloud_forgotten' ? reply : null;
  }

  /** See client-ledger.ts: the checkpoint only moves forward, along the pinned host's signed chain. */
  acceptLedgerTail(tail: unknown): void {
    if (advanceLedger(this.state, tail, this.hostKey ?? this.state.pinnedHostKey)) this.save();
  }

  effectiveHash(): string {
    return effectiveHashOf(this.state, this.hostKey ?? this.state.pinnedHostKey ?? '');
  }

  private resuming: Promise<void> | null = null;

  /** One resume at a time per client, ending on the host that runs now (client-resume.ts). */
  resume(): Promise<void> {
    this.resuming ??= resumeUntilCurrent(this).finally(() => (this.resuming = null));
    return this.resuming;
  }

  /** Step 5: pages after this device's cursor, or the snapshot. */
  /** One catch-up at a time per client: a second caller joins the one in flight (S2d review 13). */
  catchUp(timeoutMs?: number): Promise<CatchUpResult | { path: 'held' }> {
    return (this.catchingUp ??= catchUp(this, timeoutMs).finally(() => (this.catchingUp = null)));
  }
  private catchingUp: Promise<CatchUpResult | { path: 'held' }> | null = null;

  /** Step 4: the audit chain from this copy's tip (gap, break, or new entries). */
  continueAudit(timeoutMs?: number): Promise<AuditResult> {
    return continueAudit(this, timeoutMs);
  }
}
