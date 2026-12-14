import { randomBytes } from 'node:crypto';
import { toB64url } from '../encoding.js';
import { bootstrapKeyPair, type SigningKeyPair } from '../keys.js';
import { CloudHostSession, type AppMessage } from '../channel.js';
import { computeLogState, logHash, mergeLogs, parseLogEntry, type LogEntry, type LogState } from '../revocation-log.js';
import { appendLedger, emptyLedger, ledgerFind, mergeLedgers, parseLedgerBlob, type Ledger, type LedgerKind } from '../host-ledger.js';
import type { AuditEntry } from '../audit-log.js';
import type { CloudRelayMessage } from '../../relay/cloud-protocol.js';
import { RelayLink } from './relay-link.js';
import type { CloudHostStore } from './host-store.js';
import { signHostStatement, type HostStatement, type LockConfirm } from '../statements.js';
import { handleClientOp, type HostOpContext } from './host-ops.js';
import { admitClient } from './host-admit.js';

/**
 * The cloud host (docs/system/self-hosted-cloud.md §2.3, §2.7): a headless
 * Sideboard host that signs in to the relay like a Mac, pairs with the owner
 * through the owner secret, holds the vault, and answers only inside
 * authenticated E2E sessions.
 *
 * Boot order matters:
 * 1. Load (or make) the identity key; record the current owner secret's
 *    bootstrap key unless an owner is already bound.
 * 2. Enter hold. Nothing that releases a secret runs until an enrolled client
 *    attests freshness for this boot.
 * 3. Register with the relay and merge its log and ledger copies before
 *    handling any handshake, so a restored volume learns a committed owner,
 *    removals, revocations and a lock first.
 */

export type CrashPoint = 'after-owner-check' | 'after-provisional';

export type CloudHostOptions = {
  store: CloudHostStore;
  relayUrl: string;
  deviceId: string;
  enrollToken?: string;
  ownerSecret?: string;
  label?: string;
  now?: () => number;
  log?: (line: string) => void;
  /** Crash tests only (§16 check 22): exit at this point. */
  crashAt?: CrashPoint;
  exit?: (code: number) => void;
};

export type Binding = 'fresh' | 'provisional' | 'bound';

export type HostSessionRow = {
  session: CloudHostSession;
  role: 'pending' | 'binding' | 'client';
  client: string | null;
  ledgerHead: { seq: number; head: string } | null;
};

export class CloudHost implements HostOpContext {
  readonly identity: SigningKeyPair;
  readonly boot = toB64url(randomBytes(32));
  logEntries: LogEntry[];
  ledger: Ledger;
  state: LogState;
  hold = true;
  relayMerged = false;
  ledgerDiverged = false;
  locked: boolean;
  readonly sessions = new Map<string, HostSessionRow>();
  private lastAudit: AuditEntry | null;
  private readonly bootstrap: Set<string>;
  private readonly queued: CloudRelayMessage[] = [];
  private readonly fetchWaiters: Array<(msg: Extract<CloudRelayMessage, { type: 'cloud_log' }> | null) => void> = [];
  private link: RelayLink | null = null;
  private registered = false;
  lockStatement: HostStatement<LockConfirm> | null = null;
  readonly now: () => number;
  readonly say: (line: string) => void;

  constructor(readonly opts: CloudHostOptions) {
    this.now = opts.now ?? Date.now;
    this.say = opts.log ?? (() => {});
    const store = opts.store;
    this.identity = store.identity();
    this.locked = store.locked();
    const audit = store.audit();
    this.lastAudit = audit[audit.length - 1] ?? null;
    this.logEntries = store.log();
    this.ledger = store.ledger(this.identity.publicKey) ?? emptyLedger();
    this.bootstrap = new Set(store.bootstrapKeys());
    this.state = this.compute();
    // Before an owner is bound, only the current owner secret counts: a
    // `deploy --re-pair` replaces the secret, so a binding made with the old
    // one is refused. Once bound, the set is kept for restores (§2.7).
    if (opts.ownerSecret && !this.state.owner) {
      const key = bootstrapKeyPair(opts.ownerSecret).publicKey;
      if (this.bootstrap.size !== 1 || !this.bootstrap.has(key)) {
        store.setBootstrapKeys([key]);
        this.bootstrap.clear();
        this.bootstrap.add(key);
        this.state = this.compute();
      }
    }
    this.audit('boot', { identity: this.identity.publicKey, locked: this.locked, hold: true });
  }

  get store(): CloudHostStore {
    return this.opts.store;
  }

  get binding(): Binding {
    if (this.state.owner) return 'bound';
    const provisional = ledgerFind(this.ledger, 'owner-provisional');
    return provisional.length > 0 ? 'provisional' : 'fresh';
  }

  get ownerSecretKey(): string | null {
    return this.opts.ownerSecret ? bootstrapKeyPair(this.opts.ownerSecret).publicKey : null;
  }

  start(): void {
    if (this.locked) {
      this.say('cloud host is locked; not connecting');
      return;
    }
    this.link = new RelayLink(
      this.opts.relayUrl,
      {
        onOpen: () => (this.frozen ? undefined : this.register()),
        onMessage: (msg) => this.onRelay(msg),
        onClose: (reason) => {
          this.registered = false;
          this.relayMerged = false;
          for (const [channel] of this.sessions) this.sessions.delete(channel);
          this.say(`relay closed: ${reason}`);
        },
      },
      this.say,
    );
    this.link.start();
  }

  stop(): void {
    this.link?.stop();
    this.link = null;
  }

  compute(): LogState {
    return computeLogState(this.logEntries, { host: this.identity.publicKey, bootstrapKeys: this.bootstrap });
  }

  get auditHead(): { seq: number; hash: string } | null {
    return this.lastAudit ? { seq: this.lastAudit.seq, hash: this.lastAudit.hash } : null;
  }

  audit(event: string, data: AuditEntry['data']): void {
    this.lastAudit = this.store.appendAudit(this.lastAudit, event, data, this.now());
  }

  appendLedger(kind: LedgerKind, data: Record<string, string | number | boolean>): void {
    if (this.ledgerDiverged) return;
    this.ledger = appendLedger(this.ledger, this.identity.secretKey, kind, data, this.now());
    this.store.saveLedger(this.ledger);
    this.link?.send({ type: 'cloud_ledger_put', ledger: JSON.stringify(this.ledger) });
  }

  sendFrame(channel: string, frame: string): void {
    this.link?.send({ type: 'cloud_frame', channel, frame });
  }

  closeChannel(channel: string, reason: string): void {
    const row = this.sessions.get(channel);
    if (row) row.session.closed = true;
    this.sessions.delete(channel);
    this.link?.send({ type: 'cloud_close', channel, reason });
  }

  reply(channel: string, message: Record<string, unknown>): void {
    const row = this.sessions.get(channel);
    if (!row || row.session.closed) return;
    this.sendFrame(channel, row.session.seal(message));
  }

  /** Ask the relay for its copies. Resolves null when the relay is gone. */
  fetchRelayLog(): Promise<Extract<CloudRelayMessage, { type: 'cloud_log' }> | null> {
    return new Promise((resolve) => {
      if (!this.link?.send({ type: 'cloud_log_fetch' })) {
        resolve(null);
        return;
      }
      const timer = setTimeout(() => {
        const at = this.fetchWaiters.indexOf(done);
        if (at >= 0) this.fetchWaiters.splice(at, 1);
        resolve(null);
      }, 10_000);
      const done = (msg: Extract<CloudRelayMessage, { type: 'cloud_log' }> | null) => {
        clearTimeout(timer);
        resolve(msg);
      };
      this.fetchWaiters.push(done);
    });
  }

  /**
   * Merge entries from any holder (the relay, a client), then apply what the
   * merged state says at once: close removed clients, drop revoked secrets,
   * lock. Entries only ever add. Returns the ids that were new.
   */
  mergeEntries(raws: unknown[], source: string, forwardToRelay = true): string[] {
    const incoming: LogEntry[] = [];
    for (const raw of raws.slice(0, 5000)) {
      const entry = parseLogEntry(raw);
      if (entry) incoming.push(entry);
    }
    const before = new Set(this.logEntries.map((e) => e.id));
    const fresh = incoming.filter((e) => !before.has(e.id));
    if (fresh.length === 0) return [];
    // Keep only entries that count. Anything else (an unknown key, a removed
    // device) is audited and dropped, so no client can grow this log without
    // bound; a sender resends its whole log, so a later-valid entry comes back.
    const trial = computeLogState(mergeLogs(this.logEntries, fresh), { host: this.identity.publicKey, bootstrapKeys: this.bootstrap });
    const added = fresh.filter((e) => trial.valid.has(e.id) || (e.kind === 'owner-bound' && trial.owner === e.device));
    const dropped = trial.rejected.filter((r) => fresh.some((e) => e.id === r.id));
    for (const reject of dropped.slice(0, 20)) {
      this.audit('entry-rejected', { id: reject.id, device: reject.device, kind: reject.kind, reason: reject.reason });
    }
    if (dropped.length > 20) this.audit('entries-rejected', { more: dropped.length - 20, source });
    if (added.length === 0) return [];
    this.logEntries = mergeLogs(this.logEntries, added);
    this.store.saveLog(this.logEntries);
    const prior = this.state;
    this.state = this.compute();
    this.audit('log-merged', { source, added: added.length, logHash: logHash(this.logEntries) });
    if (forwardToRelay) this.link?.send({ type: 'cloud_log_append', entries: added });
    this.applyState(prior);
    return added.map((e) => e.id);
  }

  private applyState(prior: LogState): void {
    if (this.state.ownerConflict) {
      this.hold = true;
      this.audit('owner-conflict', { reason: 'two owners for this host; staying in hold' });
    }
    if (this.state.owner && !prior.owner && this.relayMerged) this.recordOwnerFinal();
    for (const device of this.state.removed) {
      if (prior.removed.includes(device)) continue;
      this.audit('client-removed', { client: device });
    }
    for (const [channel, row] of this.sessions) {
      if (row.role === 'client' && row.client && !this.state.enrolled.includes(row.client)) {
        this.audit('session-closed', { client: row.client, reason: 'removed' });
        this.closeChannel(channel, 'removed');
      }
    }
    const revoked = new Set(this.state.revoked);
    const vault = this.locked ? null : this.store.vault();
    if (vault) {
      const keep = vault.items.filter((item) => !revoked.has(`${item.id}@${item.version}`));
      if (keep.length !== vault.items.length) {
        for (const item of vault.items) {
          if (!keep.includes(item)) this.audit('secret-revoked', { id: item.id, name: item.name, project: item.project, version: item.version });
        }
        this.store.saveVault({ v: 1, items: keep });
      }
    }
    if (this.state.locked && !this.locked) this.lockNow();
  }

  recordOwnerFinal(): void {
    if (!this.state.owner || ledgerFind(this.ledger, 'owner-final').some((e) => e.data.owner === this.state.owner)) return;
    this.appendLedger('owner-final', { owner: this.state.owner });
    this.audit('owner-bound', { owner: this.state.owner });
  }

  /**
   * Lock my cloud, host half: wipe, record, then send the signed lock
   * statement to every live session (whichever path brought the lock entry,
   * relay or session) and stop answering.
   */
  lockNow(): ReturnType<HostOpContext['lockNow']> {
    this.locked = true;
    this.hold = true;
    const machinesStopped = 0; // S2 stops workspace machines here.
    this.store.wipeSecrets();
    this.store.markLocked();
    this.appendLedger('lock', { lockIds: this.state.lockIds.join(',') });
    this.audit('locked', { lockIds: this.state.lockIds, machinesStopped, vaultDeleted: true });
    const body = {
      kind: 'lock-confirm' as const,
      host: this.identity.publicKey,
      boot: this.boot,
      logHash: logHash(this.logEntries),
      lockIds: this.state.lockIds,
      machinesStopped,
      vaultDeleted: true,
      upstreamRevocations: 0,
      answering: false as const,
      time: this.now(),
    };
    this.lockStatement = signHostStatement(this.identity.secretKey, body);
    for (const [channel, row] of this.sessions) {
      if (row.role === 'pending') continue;
      this.reply(channel, { type: 'lock-confirmed', statement: this.lockStatement });
    }
    // Let the confirmations flush through the relay, then stop answering for good.
    setTimeout(() => {
      for (const [channel] of this.sessions) this.closeChannel(channel, 'locked');
      this.stop();
    }, 300).unref?.();
    return body;
  }

  private register(): void {
    const creds = this.store.relayCredentials(() => ({
      deviceId: this.opts.deviceId,
      hostSecret: toB64url(randomBytes(32)),
    }));
    this.link?.send({
      type: 'host_register',
      kind: 'cloud',
      deviceId: creds.deviceId,
      deviceLabel: this.opts.label ?? 'Cloud',
      hostSecret: creds.hostSecret,
      identityKey: this.identity.publicKey,
      ...(this.opts.enrollToken ? { enrollToken: this.opts.enrollToken } : {}),
    });
  }

  private frozen: CloudRelayMessage[] | null = null;

  /**
   * Tests only: behave like a SIGSTOPped process. The socket stays open and
   * the relay keeps sending; nothing is handled until {@link thaw}.
   */
  freeze(): void {
    this.frozen ??= [];
  }

  thaw(): void {
    const pending = this.frozen ?? [];
    this.frozen = null;
    for (const msg of pending) this.onRelay(msg);
  }

  private onRelay(msg: CloudRelayMessage): void {
    if (this.frozen) {
      this.frozen.push(msg);
      return;
    }
    switch (msg.type) {
      case 'registered':
        this.registered = true;
        this.audit('relay-registered', { deviceId: msg.deviceId });
        void this.mergeRelayCopies();
        return;
      case 'error':
        this.say(`relay error: ${msg.message}`);
        if (!this.registered) this.audit('relay-refused', { message: msg.message });
        return;
      case 'cloud_log': {
        const waiter = this.fetchWaiters.shift();
        waiter?.(msg);
        return;
      }
      case 'cloud_log_added':
        this.mergeEntries(msg.entries, 'relay', false);
        return;
      case 'cloud_open':
      case 'cloud_close':
      case 'cloud_frame':
        if (!this.relayMerged) this.queued.push(msg);
        else this.onChannel(msg);
        return;
      default:
        return;
    }
  }

  private async mergeRelayCopies(): Promise<void> {
    const copy = await this.fetchRelayLog();
    if (!copy) return;
    this.mergeEntries(copy.entries, 'relay', false);
    const relayLedger = parseLedgerBlob(copy.ledger, this.identity.publicKey);
    if (relayLedger) {
      const merged = mergeLedgers(this.ledger, relayLedger);
      if (merged === 'diverged') {
        this.ledgerDiverged = true;
        this.audit('ledger-diverged', { local: this.ledger.seq, relay: relayLedger.seq });
      } else if (merged !== this.ledger) {
        this.ledger = merged;
        this.store.saveLedger(merged);
        this.audit('ledger-adopted', { seq: merged.seq, from: 'relay' });
      }
    }
    // Entries a client gave only to the host reach the relay too.
    const relayIds = new Set(copy.entries.map((e) => (e as { id?: string }).id));
    const missing = this.logEntries.filter((e) => !relayIds.has(e.id) && this.state.valid.has(e.id));
    if (missing.length > 0) this.link?.send({ type: 'cloud_log_append', entries: missing });
    this.relayMerged = true;
    for (const key of this.bootstrap) {
      if (!this.state.owner && !ledgerFind(this.ledger, 'bootstrap-key').some((e) => e.data.key === key)) {
        this.appendLedger('bootstrap-key', { key });
      }
    }
    if (this.state.owner) this.recordOwnerFinal();
    if (this.relayLedgerBehind(relayLedger)) this.link?.send({ type: 'cloud_ledger_put', ledger: JSON.stringify(this.ledger) });
    for (const msg of this.queued.splice(0)) this.onChannel(msg as Extract<CloudRelayMessage, { type: 'cloud_open' | 'cloud_close' | 'cloud_frame' }>);
  }

  private relayLedgerBehind(relay: Ledger | null): boolean {
    return !this.ledgerDiverged && (!relay || relay.seq < this.ledger.seq);
  }

  private onChannel(msg: Extract<CloudRelayMessage, { type: 'cloud_open' | 'cloud_close' | 'cloud_frame' }>): void {
    if (msg.type === 'cloud_open') {
      this.sessions.set(msg.channel, {
        session: new CloudHostSession(this.identity.secretKey, this.identity.publicKey, this.boot),
        role: 'pending',
        client: null,
        ledgerHead: null,
      });
      return;
    }
    if (msg.type === 'cloud_close') {
      this.sessions.delete(msg.channel);
      return;
    }
    const channel = msg.channel ?? '';
    let row = this.sessions.get(channel);
    if (!row) {
      row = { session: new CloudHostSession(this.identity.secretKey, this.identity.publicKey, this.boot), role: 'pending', client: null, ledgerHead: null };
      this.sessions.set(channel, row);
    }
    if (this.locked) {
      this.audit('handshake-refused', { reason: 'locked' });
      if (row.role !== 'pending' && this.lockStatement) this.reply(channel, { type: 'lock-confirmed', statement: this.lockStatement });
      this.closeChannel(channel, 'locked');
      return;
    }
    for (const step of row.session.receive(msg.frame)) {
      if (step.kind === 'send') this.sendFrame(channel, step.frame);
      else if (step.kind === 'close') {
        this.audit(row.role === 'pending' ? 'handshake-refused' : 'session-closed', { client: row.client, reason: step.reason });
        this.closeChannel(channel, step.reason);
      } else if (step.kind === 'auth') admitClient(this, channel, row, step.auth);
      else this.onApp(channel, row, step.message);
    }
  }

  private onApp(channel: string, row: HostSessionRow, message: AppMessage): void {
    void handleClientOp(this, channel, row, message).catch((err) => {
      this.say(`op ${message.type} failed: ${err instanceof Error ? err.message : String(err)}`);
      this.reply(channel, { type: 'error', op: message.type, message: 'operation failed' });
    });
  }

  crash(): void {
    (this.opts.exit ?? ((code: number) => process.exit(code)))(86);
  }

  writeProvisional(owner: string): void {
    if (!ledgerFind(this.ledger, 'owner-provisional').some((e) => e.data.owner === owner)) {
      this.appendLedger('owner-provisional', { owner });
      this.audit('owner-provisional', { owner });
    }
    if (this.opts.crashAt === 'after-provisional') this.crash();
  }

  leaveHold(client: string): void {
    this.hold = false;
    this.audit('attested', { client, boot: this.boot });
  }
}
