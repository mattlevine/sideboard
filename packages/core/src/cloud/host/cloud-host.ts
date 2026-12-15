import { randomBytes } from 'node:crypto';
import { toB64url } from '../encoding.js';
import { bootstrapKeyPair, type SigningKeyPair } from '../keys.js';
import { CloudHostSession, type HostFeatures } from '../channel.js';
import { computeLogState, KNOWN_LOG_KINDS, logHash, mergeLogs, parseLogEntry, type LogEntry, type LogState } from '../revocation-log.js';
import { appendLedger, emptyLedger, ledgerApplied, ledgerFind, mergeLedgers, parseLedgerBlob, type Ledger, type LedgerKind } from '../host-ledger.js';
import type { AuditEntry } from '../audit-log.js';
import type { CloudRelayMessage } from '../../relay/cloud-protocol.js';
import { RelayLink } from './relay-link.js';
import type { CloudHostStore } from './host-store.js';
import type { HostStatement, LockConfirm } from '../statements.js';
import { applyEffects, lockNow } from './host-effects.js';
import type { HostOpContext } from './host-ops.js';
import { admitClient } from './host-admit.js';
import { HostJournal } from './host-journal.js';
import { raiseBootCards, resolveCard } from './host-journal-ops.js';
import { admission, type Admission, type HostState } from './host-admission.js';
import { dispatch } from './host-dispatch.js';
import { checkAuditAtBoot } from './host-audit-ops.js';
import { WorkspaceRouter, type MachineRecord, type RouterHost } from './router.js';
import { MachineRegistry } from './machine-registry.js';
import type { WorkspaceHooks } from './host-workspaces.js';
import type { LaunchEnvRequest } from '../workspace/wire.js';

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

export type CrashPoint = 'after-owner-check' | 'after-provisional' | 'after-op-commit';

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
  /** Spacing of catch-up pages per session (§18.6: 4 per second). */
  journalPageMs?: number;
  /** R6 features; `null` plays a host from before R6 (tests). */
  features?: HostFeatures | null;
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
  /**
   * owner-bound entries known to be committed: they came from the relay (it
   * stores only the first, §2.7) or the ledger records their exact id. A
   * client's copy alone never binds the host.
   */
  private readonly committed = new Set<string>();
  /** applied ids waiting for the relay merge before they go into the ledger. */
  private readonly pendingApplied = new Set<string>();
  private readonly queued: CloudRelayMessage[] = [];
  private readonly fetchWaiters: Array<(msg: Extract<CloudRelayMessage, { type: 'cloud_log' }> | null) => void> = [];
  private link: RelayLink | null = null;
  private registered = false;
  lockStatement: HostStatement<LockConfirm> | null = null;
  readonly journal: HostJournal;
  readonly journalPageMs: number;
  /** R4: `booted` once the relay's copies are first merged; `ending` from drain() and stop(). R6: `features`, in the signed `ready`. */
  private booted = false;
  private ending: 'draining' | 'stopped' | null = null;
  readonly features: HostFeatures | null;
  readonly now: () => number;
  readonly say: (line: string) => void;
  /** Workspace machines this host created (S2): the router binds every 8791 request through it. */
  readonly machines: MachineRegistry;
  /**
   * The 8791 router (§2.4). S3 mounts the MCP proxy on it (`router.mount('mcp', …)`)
   * and reads bindings with `router.bearers.resolve`; see router.ts.
   */
  readonly router: WorkspaceRouter;
  /** Set by S2's workspace manager: what one launch may have. Until then every launch is refused. */
  launchEnvProvider: RouterHost['releaseLaunchEnv'] | null = null;
  /** Set by S2's workspace manager: a workspace host connected its control channel. */
  controlHandler: RouterHost['onControl'] | null = null;
  /** Set by S2's workspace manager: revoke and Lock reach running machines (§6.3, §2.7). */
  workspaceHooks: WorkspaceHooks | null = null;

  constructor(readonly opts: CloudHostOptions) {
    this.now = opts.now ?? Date.now;
    this.say = opts.log ?? (() => {});
    const store = opts.store;
    this.journalPageMs = opts.journalPageMs ?? 250;
    this.journal = new HostJournal(store.dir, this.now);
    this.features = opts.features === undefined ? { proto: 1, journal: 1, logKinds: [...KNOWN_LOG_KINDS], connector: false } : opts.features;
    this.identity = store.identity();
    this.locked = store.locked();
    this.machines = new MachineRegistry(store.dir);
    this.router = new WorkspaceRouter(this.routerHost());
    const audit = store.audit();
    this.lastAudit = audit[audit.length - 1] ?? null;
    this.logEntries = store.log();
    this.ledger = store.ledger(this.identity.publicKey) ?? emptyLedger();
    this.bootstrap = new Set(store.bootstrapKeys());
    for (const e of ledgerFind(this.ledger, 'owner-final')) if (typeof e.data.entryId === 'string') this.committed.add(e.data.entryId);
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
    // Re-apply what the saved log says before anything else: a crash after saving the log
    // and before its effects must not leave a revoked secret or an unapplied lock.
    applyEffects(this, computeLogState([], { host: this.identity.publicKey, bootstrapKeys: new Set() }), { boot: true });
    raiseBootCards(this);
    checkAuditAtBoot(this);
  }

  private routerHost(): RouterHost {
    return {
      identity: this.identity,
      now: () => this.now(),
      audit: (event, data) => this.audit(event, data),
      admission: (kind) => this.admission(kind),
      machineByTokenHash: (h): MachineRecord | null => {
        const row = this.machines.byTokenHash(h);
        return row && row.machineId ? { machineId: row.machineId, workspaceId: row.workspaceId, project: row.project, address: row.address ?? null } : null;
      },
      releaseLaunchEnv: (machine: MachineRecord, req: LaunchEnvRequest) =>
        this.launchEnvProvider ? this.launchEnvProvider(machine, req) : Promise.resolve({ refused: 'this host releases no launch env yet' }),
      onControl: (conn) => this.controlHandler?.(conn),
    };
  }

  /** §19.1 R4: `booting → hold → serving → (draining) → stopped`, and `locked`, terminal. */
  get hostState(): HostState {
    if (this.locked) return 'locked';
    if (this.ending) return this.ending;
    if (!this.booted) return 'booting';
    return this.hold ? 'hold' : 'serving';
  }

  /** The admission contract every entry point calls first (host-admission.ts); it fails closed. */
  admission(kind: string, opts: { admitted?: boolean } = {}): Admission {
    return admission(this.hostState, kind, opts);
  }

  crashPoint(point: CrashPoint): void {
    if (this.opts.crashAt === point) this.crash();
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

  /** `drain` lets admitted work finish and admits nothing new; `stop` ends it. */
  stop(mode: 'draining' | 'stopped' = 'stopped'): void {
    if (mode === 'draining') {
      this.ending ??= 'draining';
      return;
    }
    this.ending = 'stopped';
    this.link?.stop();
    this.link = null;
    void this.router.close();
  }

  compute(entries: LogEntry[] = this.logEntries): LogState {
    const counted = entries.filter((e) => e.kind !== 'owner-bound' || this.committed.has(e.id));
    return computeLogState(counted, { host: this.identity.publicKey, bootstrapKeys: this.bootstrap, applied: this.appliedIds() });
  }

  appliedIds(): Set<string> {
    return new Set([...ledgerApplied(this.ledger), ...this.pendingApplied]);
  }

  /** Record revocations and locks put in force; until the relay merge, hold them (the ledger must not diverge). */
  recordApplied(ids: string[]): void {
    if (!this.relayMerged || this.ledgerDiverged) {
      for (const id of ids) this.pendingApplied.add(id);
      return;
    }
    this.appendLedger('applied', { ids: ids.join(',') });
  }

  get auditHead(): { seq: number; hash: string } | null {
    return this.lastAudit ? { seq: this.lastAudit.seq, hash: this.lastAudit.hash } : null;
  }

  audit(event: string, data: AuditEntry['data']): void {
    this.lastAudit = this.store.appendAudit(this.lastAudit, event, data, this.now());
    this.journal.append('audit', { seq: this.lastAudit.seq });
  }

  appendLedger(kind: LedgerKind, data: Record<string, string | number | boolean>): void {
    if (this.ledgerDiverged) return;
    this.ledger = appendLedger(this.ledger, this.identity.secretKey, kind, data, this.now());
    this.store.saveLedger(this.ledger);
    this.link?.send({ type: 'cloud_ledger_put', ledger: JSON.stringify(this.ledger) });
  }

  sendFrame(channel: string, frame: string): void {
    this.store.flushAudit(); // no frame may name an audit entry (a checkpoint) not yet on disk; no-op when none pending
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
    // The relay stores only the first owner-bound for this host: one that comes from it is committed.
    if (source === 'relay') for (const e of incoming) if (e.kind === 'owner-bound') this.committed.add(e.id);
    const before = new Set(this.logEntries.map((e) => e.id));
    const fresh = incoming.filter((e) => !before.has(e.id));
    if (fresh.length === 0) {
      if (source === 'relay' && incoming.some((e) => e.kind === 'owner-bound')) this.refresh();
      return [];
    }
    // Keep only entries that count. Anything else (an unknown key, a removed
    // device) is audited and dropped, so no client can grow this log without
    // bound; a sender resends its whole log, so a later-valid entry comes back.
    const trial = this.compute(mergeLogs(this.logEntries, fresh));
    const added = fresh.filter((e) => trial.valid.has(e.id));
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
    this.journal.append('log', { ids: added.map((e) => e.id) });
    if (forwardToRelay) this.link?.send({ type: 'cloud_log_append', entries: added });
    applyEffects(this, prior);
    return added.map((e) => e.id);
  }

  /** Recompute after the committed set changed (an owner-bound the host already stored became committed). */
  private refresh(): void {
    const prior = this.state;
    this.state = this.compute();
    applyEffects(this, prior);
  }

  /** bind-commit: the relay holds exactly this entry. */
  markCommitted(entryId: string): void {
    this.committed.add(entryId);
    this.refresh();
  }

  recordOwnerFinal(): void {
    if (!this.state.owner || ledgerFind(this.ledger, 'owner-final').some((e) => e.data.owner === this.state.owner)) return;
    const entry = this.logEntries.find((e) => e.kind === 'owner-bound' && e.device === this.state.owner && this.committed.has(e.id));
    this.appendLedger('owner-final', { owner: this.state.owner, entryId: entry?.id ?? '' });
    this.audit('owner-bound', { owner: this.state.owner });
    this.journal.append('owner', { event: 'bound', owner: this.state.owner });
    resolveCard(this, 'approve-host', this.state.owner);
  }

  lockNow(): ReturnType<HostOpContext['lockNow']> {
    return lockNow(this);
  }

  private register(): void {
    const creds = this.store.relayCredentialsFor(this.opts.deviceId, () => toB64url(randomBytes(32)));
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
        this.store.acceptRelayCredentials();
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
    this.booted = true;
    if (this.pendingApplied.size > 0 && !this.ledgerDiverged) {
      const ids = [...this.pendingApplied].filter((id) => !ledgerApplied(this.ledger).has(id));
      this.pendingApplied.clear();
      if (ids.length > 0) this.appendLedger('applied', { ids: ids.join(',') });
    }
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
        session: new CloudHostSession(this.identity.secretKey, this.identity.publicKey, this.boot, this.features ?? undefined),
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
      row = { session: new CloudHostSession(this.identity.secretKey, this.identity.publicKey, this.boot, this.features ?? undefined), role: 'pending', client: null, ledgerHead: null };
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
      else dispatch(this, channel, row, step.message);
    }
  }


  crash(): void {
    (this.opts.exit ?? ((code: number) => process.exit(code)))(86);
  }

  writeProvisional(owner: string): void {
    if (!ledgerFind(this.ledger, 'owner-provisional').some((e) => e.data.owner === owner)) {
      this.appendLedger('owner-provisional', { owner });
      this.audit('owner-provisional', { owner });
    }
    this.crashPoint('after-provisional');
  }

  leaveHold(client: string): void {
    this.hold = false;
    this.audit('attested', { client, boot: this.boot });
  }
}
