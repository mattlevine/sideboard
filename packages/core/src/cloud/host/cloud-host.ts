import { randomBytes } from 'node:crypto';
import type { HostToWorkspace } from '../workspace/wire.js';
import { deviceEntries } from '../workspace/device-trust.js';
import { toB64url } from '../encoding.js';
import { bootstrapKeyPair, type SigningKeyPair } from '../keys.js';
import { CloudHostSession, type HostFeatures } from '../channel.js';
import { computeLogState, KNOWN_LOG_KINDS, logHash, mergeLogs, parseLogEntry, type LogEntry, type LogState } from '../revocation-log.js';
import { appendLedger, emptyLedger, ledgerApplied, ledgerFind, mergeLedgers, parseLedgerBlob, type Ledger, type LedgerKind } from '../host-ledger.js';
import type { AuditEntry } from '../audit-log.js';
import type { CloudRelayMessage } from '../../relay/cloud-protocol.js';
import { fetchRelayCopies, RelayLink, type RelayLogCopy, type RelayLogWaiter } from './relay-link.js';
import type { CloudHostStore } from './host-store.js';
import type { HostStatement, LockConfirm } from '../statements.js';
import { applyEffects, lockNow } from './host-effects.js';
import type { HostOpContext } from './host-ops.js';
import { onChannel, type ChannelMessage } from './host-channel.js';
import { startLeadClock } from './host-lead-wiring.js';
import { pushOf } from './host-push.js';
import { HostJournal } from './host-journal.js';
import { TokenBuckets } from '../../mcp/http/rate-limit.js';
import { raiseBootCards, resolveCard } from './host-journal-ops.js';
import { admission, type Admission, type HostState } from './host-admission.js';
import { checkAuditAtBoot } from './host-audit-ops.js';
import type { RouterHost, WorkspaceRouter } from './router.js';
import { createHostRouter } from './router-host.js';
import { MachineRegistry } from './machine-registry.js';
import type { WorkspaceHooks } from './host-workspaces.js';
import { stubMcpBroker, type CloudMcpBroker } from './mcp-broker.js';
import { SharedMcpBroker } from './shared-broker.js';
import { CloudConnector } from './connector.js';
import { GithubProxy } from '../github/proxy.js';
import type { CloudHostOptions, CrashPoint } from './host-options.js';

const AUDIT_POINTER_BURST = 2000;
const AUDIT_POINTERS_PER_MINUTE = 60;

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

export type { CloudHostOptions, CrashPoint } from './host-options.js';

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
  private lastAudit: { seq: number; hash: string } | null;
  /** Audit pointers the journal takes: a flood of records leaves it one a second, not one each. */
  private readonly pointers = new TokenBuckets(AUDIT_POINTERS_PER_MINUTE, AUDIT_POINTER_BURST);
  private pointerTimer: ReturnType<typeof setTimeout> | null = null;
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
  private readonly fetchWaiters: RelayLogWaiter[] = [];
  private link: RelayLink | null = null;
  private registered = false;
  lockStatement: HostStatement<LockConfirm> | null = null;
  /** Set by the Sprites pool: Lock's statement then says the Mac still has its half to do (§21.22a). */
  spritesStack = false;
  /** Sprites: connector keys as revocable items (host-ops.ts status; serve-sprites.ts withholds a revoked one). */
  connectorItems: { id: string; name: string; project: string }[] = [];
  lockSigned: Promise<void> | null = null; // S3b: Lock waits (bounded) for the connector's tunnel before it signs
  readonly journal: HostJournal;
  readonly journalPageMs: number;
  /** R4: `booted` once the relay's copies are first merged; `ending` from drain() and stop(). R6: `features`, in the signed `ready`. */
  private booted = false;
  private ending: 'draining' | 'stopped' | null = null;
  readonly features: HostFeatures | null;
  readonly now: () => number;
  readonly say: (line: string) => void;
  /** S2 (§2.4): the machines this host created, and the 8791 router. S3 mounts its broker on `router` (router.ts). */
  readonly machines: MachineRegistry;
  readonly router: WorkspaceRouter;
  /** Set by S2's workspace manager (host-workspaces.ts): launch env, control connections, revoke and Lock. `mcp`: S3's broker (mcp-broker.ts). */
  launchEnvProvider: RouterHost['releaseLaunchEnv'] | null = null;
  controlHandler: RouterHost['onControl'] | null = null;
  workspaceHooks: WorkspaceHooks | null = null;
  workspace: { rows(): import('../workspace-rows.js').CloudRow[]; archive(id: string, offset: number): Promise<Record<string, unknown>> } | null = null; // S2d (host-workspaces.ts)
  mcp: CloudMcpBroker = stubMcpBroker(this);
  /** S3: the shared broker behind `mcp` (shared-broker.ts): card answers, Lock, revocation and hold reach it here. */
  readonly mcpBroker: SharedMcpBroker;
  /** S4 (§2.5): the person's GitHub App, and what workspaces may ask GitHub for. */
  readonly github: GithubProxy;
  readonly connector: CloudConnector; // S3b: the assistant connector's trusted half (connector.ts)

  constructor(readonly opts: CloudHostOptions) {
    this.now = opts.now ?? Date.now;
    this.say = opts.log ?? (() => {});
    const store = opts.store;
    this.journalPageMs = opts.journalPageMs ?? 250;
    this.journal = new HostJournal(store.dir, this.now);
    this.features = opts.features === undefined ? { proto: 1, journal: 2, logKinds: [...KNOWN_LOG_KINDS], connector: true } : opts.features;
    this.identity = store.identity();
    this.locked = store.locked();
    this.machines = new MachineRegistry(store.dir);
    this.router = createHostRouter(this);
    // S3's broker is the host's `mcp` (S2's interface, mcp-broker.ts); tests may swap `mcp` for S2's test broker.
    this.mcpBroker = new SharedMcpBroker(this, opts.mcpAskMs !== undefined ? { askMs: opts.mcpAskMs } : {});
    this.mcp = this.mcpBroker;
    this.github = new GithubProxy(this, opts.github); // mounts itself on the router
    this.lastAudit = store.auditLog.last();
    this.logEntries = store.log();
    this.ledger = store.ledger(this.identity.publicKey) ?? emptyLedger();
    this.bootstrap = new Set(store.bootstrapKeys());
    for (const e of ledgerFind(this.ledger, 'owner-final')) if (typeof e.data.entryId === 'string') this.committed.add(e.data.entryId);
    this.state = this.compute();
    // Before applyEffects at boot: a revoke-connector in the saved log applies before any OAuth or tool path (§17.5).
    this.connector = new CloudConnector(this, opts.connector ?? {});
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
    // Dropped history is named at every boot, so no flood can push the fact of it out for good.
    const dropped = store.auditLog.dropped();
    this.audit('boot', { identity: this.identity.publicKey, locked: this.locked, hold: true, ...(dropped ? { auditRecordsDropped: dropped.records, auditDroppedFrom: dropped.fromTime, auditDroppedTo: dropped.toTime } : {}) });
    // Re-apply what the saved log says before anything else: a crash after saving the log
    // and before its effects must not leave a revoked secret or an unapplied lock.
    applyEffects(this, computeLogState([], { host: this.identity.publicKey, bootstrapKeys: new Set() }), { boot: true });
    raiseBootCards(this);
    checkAuditAtBoot(this);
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

  get store(): CloudHostStore { return this.opts.store; } // prettier-ignore

  get binding(): Binding {
    if (this.state.owner) return 'bound';
    const provisional = ledgerFind(this.ledger, 'owner-provisional');
    return provisional.length > 0 ? 'provisional' : 'fresh';
  }

  get ownerSecretKey(): string | null { return this.opts.ownerSecret ? bootstrapKeyPair(this.opts.ownerSecret).publicKey : null; } // prettier-ignore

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
    startLeadClock(this);
    pushOf(this).start(this.link);
  }

  relayLive = (): boolean => this.registered && !this.frozen && (this.link?.live() ?? false);

  /** `drain` lets admitted work finish and admits nothing new; `stop` ends it. */
  stop(mode: 'draining' | 'stopped' = 'stopped'): void {
    if (mode === 'draining') return void (this.ending ??= 'draining');
    this.ending = 'stopped';
    this.router.refusals.close(); // while the store still writes
    if (this.pointerTimer) clearTimeout(this.pointerTimer);
    this.mcpBroker.endAll('stopped');
    this.github.endAll();
    this.connector.close();
    this.link?.stop();
    this.link = null;
    // A stopped host writes nothing: a successor may already have loaded the same files (host-store.ts `close`).
    for (const w of [this.store, this.journal, this.machines]) w.close();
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
    this.pointAudit();
    // Retention ran: what it removed goes on the chain (audit-dropped.json already holds it).
    const dropped = this.store.auditLog.takeDropNote();
    if (dropped) this.audit('audit-records-dropped', dropped);
  }

  /** Journal where the audit log now ends; past the budget, once a second with the latest. */
  private pointAudit(): void {
    if (this.pointerTimer) return;
    const wait = this.pointers.take('audit', this.now());
    if (wait === 0) return void this.journal.append('audit', { seq: this.lastAudit!.seq });
    this.pointerTimer = setTimeout(() => {
      this.pointerTimer = null;
      this.journal.append('audit', { seq: this.lastAudit!.seq });
    }, wait * 1000);
    this.pointerTimer.unref?.();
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
  fetchRelayLog(): Promise<RelayLogCopy | null> {
    return fetchRelayCopies(this.link, this.fetchWaiters);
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

  /** F2: what a workspace needs to check a signed answer itself (device-trust.ts). */
  sendDevices(conn?: { send(msg: HostToWorkspace): void } | null): void {
    const message: HostToWorkspace = { type: 'devices', bootstrap: [...this.bootstrap], entries: deviceEntries(this.logEntries, this.committed) };
    for (const to of conn ? [conn] : this.router.connectedMachines().map((id) => this.router.control(id))) to?.send(message);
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
  freeze(): void { this.frozen ??= []; } // prettier-ignore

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
        else onChannel(this, msg);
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
    for (const msg of this.queued.splice(0)) onChannel(this, msg as ChannelMessage);
  }

  private relayLedgerBehind(relay: Ledger | null): boolean {
    return !this.ledgerDiverged && (!relay || relay.seq < this.ledger.seq);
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
    this.mcpBroker.start(); // grants refresh, and MCP is served, only once a device attested this boot (§2.7)
  }
}
