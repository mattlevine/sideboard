import { randomBytes } from 'node:crypto';
import { toB64url } from '../encoding.js';
import type { ResolvedMcpServer } from '../../store/mcp-servers.js';
import { MCP_ID } from './mcp-broker.js';
import { forwardRefusal } from './forward-gate.js';
import { forgetAnswers, journalSealed, sealOldAsks, withSealedText } from './host-asks.js';
import { serveChats } from './host-chats.js';
import { mirrorState } from './host-mirror-ops.js';
import { ledgerTainted, writeLedgerTaint } from './host-taint.js';
import { mergedRows, type LiveState } from './host-rows.js';
import { applyWorkspaceEntry, type CloudRow } from '../workspace-rows.js';
import type { CloudHost } from './cloud-host.js';
import type { ControlConnection, LaunchRelease, MachineRecord } from './router.js';
import { signLease } from './launch-bearers.js';
import { addGithubPlaceholder } from '../github/credentials.js';
import { serveRunKeys } from './host-prompt-automation-keys.js';
import { connectionsWelcome, serveConnections } from './connection-inject.js';
import { releasableItems, slotOwnerOf } from './launch-release.js';
import { runAllowance } from './host-prompt-automation-release.js';
import { signInRejected, withSignIn } from './host-sign-in.js';
import { codexSignIns } from './codex-sign-in.js';
import type { WorkspaceHooks } from './workspace-hooks.js';
import { lostFirstMessages, sendFirstMessage, sweepFirstMessages } from './first-message.js';
import type { CodexCli } from '../codex-cli.js';
import { EVENT_KINDS, hasNoCheckout, hasNoRepo, isWorkspaceId, LEASE_MS, LEASE_RENEW_MS, MAX_ASK_EVENT_BODY, STACK_PROTOCOL, type LaunchEnvRequest, type WorkspaceEvent, type WorkspaceToHost } from '../workspace/wire.js';
import type { WorkspaceRow } from './machine-registry.js';
import { OwedKills, type KillDeps } from './owed-kill.js';
import { MachineKinds } from './orchestration.js';

/**
 * The cloud host's side of workspace machines (docs/system/self-hosted-cloud.md
 * §2.4, §2.5, §6.3, §7, §18): what a launch may have, the control channel,
 * workspace events into the journal, operations forwarded to their owner,
 * leases, and what revoke and Lock do to running machines.
 *
 * Every message from a control connection is judged by the machine the
 * connection is bound to (its token), never by what it claims (T9): an event
 * id of another workspace, a result for an operation sent elsewhere, or a
 * reply nobody asked it for is refused and audited.
 */

export type WorkspaceDeps = KillDeps & {
  /** The `codex` that renews and ends the ChatGPT login (§22.3); the one on PATH by default. */
  codex?: CodexCli;
  /** Record the taint in the machine's metadata (§7: `sideboard_tainted=1`); false when the write or read-back failed: then no raw credential is delivered. */
  recordTaintMetadata?: (row: WorkspaceRow) => Promise<boolean>;
  /** S2b: may this machine's lease be renewed now (budget, reconciled usage)? */
  mayRenewLease?: (machineId: string) => boolean;
  /** S2b: start a stopped machine so an operation can reach it; resolves when its host is ready, or false. */
  wake?: (workspaceId: string) => Promise<boolean>;
  stopAll?: (reason: string) => Promise<number>; // S2b: stop every machine (Lock, budget); how many were stopped
  revoked?: (projects: string[]) => void; // S2b: a revoke reached these projects ('' is all); a wake begun before it does not start
  /** S2d: the chat records a device keeps before an archive deletes anything (pool-archive.ts). */
  serveArchive?: (workspaceId: string, offset: number) => Promise<Record<string, unknown>>;
  preview?: boolean; // tests: the preview’s limits, default on (§1: preview releases only cloud-only keys)
  forwardTimeoutMs?: number;
  admitting?: () => boolean; // S2d: false while the pool is held (reconciling, adoption pending); then only Stop is forwarded
  leaseIssued?: (machineId: string, untilMs: number) => void; // Sprites (§21.9): renew the platform's hold with each lease, never a withheld one
};

const MAX_EVENT_BODY = 4096;

type Pending = { machineId: string; resolve: (msg: Record<string, unknown>) => void; timer: NodeJS.Timeout };

export class HostWorkspaces {
  private readonly kills: OwedKills;
  /** Taint reported by root at each machine's current boot. */
  private readonly markers = new Map<string, 'present' | 'absent' | 'unreadable'>();
  private readonly ready = new Map<string, Array<() => void>>();
  private readonly pendingOps = new Map<string, Pending>();
  private readonly pendingReads = new Map<string, Pending>();
  private renewTimer: NodeJS.Timeout | null = null;
  readonly deps: WorkspaceDeps;

  constructor(
    readonly host: CloudHost,
    deps: WorkspaceDeps = {},
  ) {
    this.deps = { preview: true, ...deps };
    host.launchEnvProvider = serveRunKeys(host, serveConnections(host, withSignIn(host, (machine, req, launchId) => this.releaseLaunchEnv(machine, req, launchId), this.deps.codex)));
    // An MCP launch ends with its router binding: launch-ended, a dropped connection, revoke, Lock.
    host.router.bearers.onEnd((ended) => {
      for (const b of ended) {
        const end = this.mcpEnds.get(b.launchId);
        this.mcpEnds.delete(b.launchId);
        try {
          end?.();
        } catch {
          // the broker's own cleanup; nothing to undo here
        }
      }
    });
    host.controlHandler = (conn) => this.onControl(conn);
    serveChats(this); // C10: devices read cloud chats, waking nothing
    sealOldAsks(this);
    // S2d: the rows every snapshot carries, rebuilt from the retained journal, then kept with each append.
    for (const e of host.journal.all()) applyWorkspaceEntry(this.rows, e);
    // Rows from before they carried their repo get it now: a device that has caught up hears only of new entries.
    for (const w of host.machines.all()) if (w.repo && w.state !== 'archived' && this.rows[w.workspaceId]?.repo !== w.repo) this.journalRow(w.workspaceId, { repo: w.repo, backfill: true });
    for (const w of host.machines.all()) if (w.returned && w.state !== 'archived' && !this.rows[w.workspaceId]?.returned) this.journalRow(w.workspaceId, { returned: true, backfill: true }); // handed back before the journal said so
    host.workspace = {
      rows: () => withSealedText(this, mergedRows(this.rows, host.machines.all(), this.live, lostFirstMessages(host))),
      archive: (id, offset) => (this.deps.serveArchive ? this.deps.serveArchive(id, offset) : Promise.resolve({ error: 'this host has no workspace pool' })),
    };
    host.machines.onChange = (row, patch) =>
      this.journalRow(row.workspaceId, { ...(patch.state !== undefined ? { machine: row.state, machineId: row.machineId, repo: row.repo, branch: row.branch, harness: row.harness, askedBy: row.askedBy, lead: row.lead, kind: row.kind, promptAutomation: row.promptAutomation?.id, forMac: row.forMac } : {}), ...(patch.title !== undefined ? { title: row.title } : {}) });
    host.workspaceHooks = {
      revoked: (items) => this.onRevoked(items),
      lock: () => this.onLock(),
      kills: () => this.kills.counts(),
      forward: (workspaceId, op, wake) => this.forward(workspaceId, op, { wake }),
      opStatus: (workspaceId, ops, wake) => this.opStatus(workspaceId, ops, wake),
      hostOp: (kind, op, ctx) => this.hostOp(kind, op, ctx),
    };
    this.kills = new OwedKills(host, this.deps);
    this.renewTimer = setInterval(() => (this.renewLeases(), sweepFirstMessages(host, (id, body) => this.journalRow(id, body))), LEASE_RENEW_MS);
    this.renewTimer.unref?.();
  }

  close(): void { this.kills.close(); if (this.renewTimer) clearInterval(this.renewTimer); codexSignIns(this.host).close(); }

  // ── Launch env (§2.5, §6.3, §7) ──────────────────────────────────────────
  /** What one launch on this machine may have. Write-before-deliver for the taint; then the project's cloud-only keys. */
  private readonly mcpEnds = new Map<string, () => void>();
  private readonly live = new Map<string, LiveState>(); // each workspace's chats and asks, read when it connects (host-rows.ts)

  /** The host's view of every workspace row (workspace-rows.ts), the same reducer clients run. */
  readonly rows: Record<string, CloudRow> = {};

  /** A host-side fact about a workspace (machine state, title, archive), journaled like the workspace's own events. */
  journalRow(workspaceId: string, body: Record<string, unknown>, kind: 'row' | 'archived' = 'row'): void {
    if (kind === 'row' && Object.keys(body).length === 0) return;
    journalSealed(this, workspaceId, kind, body);
  }

  private releasable(row: WorkspaceRow, owner: string | null, asked: string): { env: Record<string, string>; withheld: string[] } {
    const { items, retiredConnections } = this.host.store.vault(); return releasableItems(items, row, owner, new Set(this.host.state.revoked), Boolean(this.deps.preview), asked, retiredConnections, runAllowance(this.host, row)?.projectKeys);
  }

  private readonly kinds = new MachineKinds();
  /** Bumped by every revoke: a launch that began before it is cancelled, whatever it awaited meanwhile. */
  private revokeEpoch = 0;

  async releaseLaunchEnv(machine: MachineRecord, req: LaunchEnvRequest, launchId: string): Promise<LaunchRelease | { refused: string }> {
    const host = this.host;
    if (host.locked) return { refused: 'locked' };
    const row = host.machines.byMachine(machine.machineId);
    if (!row || row.workspaceId !== machine.workspaceId) return { refused: 'unknown machine' };
    if (row.state === 'archived' || row.state === 'quarantined') return { refused: `workspace is ${row.state}` };
    // Ids the broker signs into mcp-write approvals (§19.1 R5).
    if (!MCP_ID.test(row.workspaceId) || !MCP_ID.test(launchId)) return { refused: 'workspace or launch id is not a valid MCP id' };
    const slot = slotOwnerOf(row, req);
    if ('refused' in slot) {
      host.audit('launch-withheld', { machine: machine.machineId, workspace: row.workspaceId, reason: 'the launch names another harness than the workspace’s', asked: String(req.harness).slice(0, 40) });
      return slot;
    }
    const old = this.kinds.refusal(row, machine.machineId, req.harness);
    if (old) { host.audit('launch-withheld', { machine: machine.machineId, workspace: row.workspaceId, reason: old }); return { refused: old }; }
    const slotOwner = slot.owner;
    const epoch = this.revokeEpoch;
    const planned = this.releasable(row, slotOwner, req.harness);
    // C4: env files are raw credentials too (§25.5): after the taint only, and none for an automation, whose key rules they skip.
    const files = () => (hasNoCheckout(row.kind) || row.promptAutomation ? null : mirrorState(host).mirror.envFor(row));
    const plannedFiles = files()?.files.length ?? 0;
    if (Object.keys(planned.env).length > 0 || plannedFiles > 0) {
      // §7 write before deliver: root's marker (reported at this boot), the Fly metadata, and the ledger, all before the first raw value.
      if (this.markers.get(machine.machineId) !== 'present') {
        host.audit('launch-withheld', { machine: machine.machineId, workspace: row.workspaceId, reason: 'taint marker not written on the volume' });
        return { refused: 'the volume’s taint marker is missing; no raw credential is delivered' };
      }
      if (!ledgerTainted(host, row) && !writeLedgerTaint(host, row)) return { refused: 'could not record the taint in the ledger' };
      const meta = this.deps.recordTaintMetadata ? await this.deps.recordTaintMetadata(row).catch(() => false) : true;
      if (!meta) {
        host.audit('launch-withheld', { machine: machine.machineId, workspace: row.workspaceId, reason: 'taint metadata not recorded' });
        return { refused: 'could not record the taint in the machine’s metadata' };
      }
    }
    let mcpServers: ResolvedMcpServer[] = [];
    try {
      const mcp = await host.mcp.beginLaunch({ workspace: row.workspaceId, launch: launchId, project: row.project, only: runAllowance(host, row)?.mcp });
      mcpServers = mcp.servers;
      this.mcpEnds.set(launchId, mcp.end);
    } catch (err) {
      // No MCP for this launch, never a launch without its other checks.
      host.audit('mcp-launch-failed', { machine: machine.machineId, workspace: row.workspaceId, launch: launchId, error: (err as Error).message.slice(0, 200) });
    }
    // Authorization again, right before delivery: a revoke, a Lock or hold during the awaits above cancels this launch.
    const admitted = host.admission('workspace-launch');
    if (host.locked || !admitted.allow || this.revokeEpoch !== epoch) {
      const reason = host.locked ? 'locked' : !admitted.allow ? admitted.reason : 'a key changed while this launch was being prepared; it was cancelled';
      host.audit('launch-cancelled', { machine: machine.machineId, workspace: row.workspaceId, launch: launchId, reason });
      return { refused: reason };
    }
    // Only names the taint was written for, and only those still releasable now.
    const now = this.releasable(row, slotOwner, req.harness);
    const env: Record<string, string> = {};
    for (const name of Object.keys(planned.env)) if (name in now.env) env[name] = now.env[name]!;
    const names = hasNoRepo(row) ? Object.keys(env) : addGithubPlaceholder(env, now.withheld, host.router.bearers.issuePlaceholder(launchId));
    // Read again after the awaits; a file that was not there when the taint was decided waits for the next launch.
    const current = files();
    const envFiles = current && (current.files.length === 0 || plannedFiles > 0) ? current : undefined;
    host.audit('launch-released', { machine: machine.machineId, workspace: row.workspaceId, project: row.project, chat: req.chatId.slice(0, 64), names, withheld: now.withheld, envFiles: envFiles?.files.length ?? 0, launch: launchId });
    return { env, released: names, mcpServers, ...(envFiles ? { envFiles } : {}), ...mirrorState(host).mirror.launchIdentity(row, req) };
  }

  /** §7 eligibility for a snapshot or suspend: any taint anywhere, or anything unreadable, means no. */
  eligibleForSnapshot(row: WorkspaceRow, metadataTainted: boolean | null): boolean {
    if (metadataTainted !== false) return false;
    if (ledgerTainted(this.host, row)) return false;
    const marker = row.taintMarker;
    return marker === 'absent';
  }

  // ── Control channel ──────────────────────────────────────────────────────

  private onControl(conn: ControlConnection): void {
    const host = this.host;
    const m = conn.machine;
    conn.onMessage((msg) => this.onMessage(conn, msg));
    conn.onClose(() => {
      this.markers.delete(m.machineId);
      this.kinds.gone(m.machineId);
      for (const [id, p] of [...this.pendingOps, ...this.pendingReads]) {
        if (p.machineId !== m.machineId) continue;
        clearTimeout(p.timer);
        this.pendingOps.delete(id);
        this.pendingReads.delete(id);
        p.resolve({ state: 'unknown', outcome: { reason: 'the workspace disconnected before answering' } });
      }
      host.machines.update(m.workspaceId, { state: host.machines.byWorkspace(m.workspaceId)?.state === 'started' ? 'stopped' : (host.machines.byWorkspace(m.workspaceId)?.state ?? 'stopped') });
    });
  }

  private refuse(conn: ControlConnection, reason: string, data: Record<string, string | number | boolean | null> = {}): void {
    this.host.router.refusals.record(conn.machine.machineId, 'router-refused', { route: 'control', reason, machine: conn.machine.machineId, workspace: conn.machine.workspaceId, ...data });
  }

  private onMessage(conn: ControlConnection, msg: WorkspaceToHost): void {
    const host = this.host;
    const m = conn.machine;
    switch (msg.type) {
      case 'hello': {
        this.kills.send(conn); // before anything else, even a refusal: its agents may hold what was revoked
        if (msg.stackProtocol !== STACK_PROTOCOL) {
          this.refuse(conn, 'stack protocol mismatch', { theirs: Number(msg.stackProtocol) || 0 });
          conn.send({ type: 'error', message: 'stack protocol mismatch; upgrade' });
          if (!this.rows[m.workspaceId]?.upgrade) this.journalRow(m.workspaceId, { upgrade: true });
          conn.close('protocol');
          return;
        }
        if (msg.workspaceId !== m.workspaceId) this.refuse(conn, 'hello names another workspace', { asked: String(msg.workspaceId).slice(0, 80) });
        const marker = msg.taintMarker === 'present' || msg.taintMarker === 'absent' ? msg.taintMarker : 'unreadable';
        this.markers.set(m.machineId, marker);
        this.kinds.hello(m.machineId, msg.features);
        if (this.rows[m.workspaceId]?.upgrade) this.journalRow(m.workspaceId, { upgrade: false });
        host.machines.update(m.workspaceId, { taintMarker: marker, state: 'started' });
        // A volume once tainted stays tainted: a later boot that reports no marker is audited and treated as tainted (§7).
        if (marker !== 'present' && ledgerTainted(host, host.machines.byWorkspace(m.workspaceId)!)) {
          host.audit('taint-marker-missing', { machine: m.machineId, workspace: m.workspaceId, reported: marker });
        }
        const heads = host.journal.sourceHeads(m.workspaceId);
        conn.send({
          type: 'welcome',
          workspaceId: m.workspaceId,
          project: m.project,
          machineId: m.machineId,
          boot: host.boot, maxAskBytes: MAX_ASK_EVENT_BODY, ...connectionsWelcome(host),
          journaled: Object.entries(heads).map(([wgen, lastSeq]) => ({ wgen, lastSeq })),
        });
        host.sendDevices(conn); // before any operation: a signed answer is checked against it
        this.issueLease(conn);
        codexSignIns(host).welcome(conn);
        return;
      }
      case 'ready': {
        host.machines.update(m.workspaceId, { state: 'started', lastActivity: host.now() });
        void this.read(m.workspaceId, 'row').then((body) => body && !host.locked && Array.isArray(body.chats) && this.live.set(m.workspaceId, { chats: body.chats, asks: Array.isArray(body.asks) ? body.asks : [], notes: Array.isArray(body.notes) ? body.notes : [] } as LiveState));
        for (const fn of this.ready.get(m.workspaceId)?.splice(0) ?? []) fn();
        void sendFirstMessage(host, m.workspaceId); // C11
        return;
      }
      case 'idle': {
        host.machines.update(m.workspaceId, { lastActivity: msg.turns > 0 ? host.now() : (host.machines.byWorkspace(m.workspaceId)?.lastActivity ?? null) });
        this.lastIdle.set(m.workspaceId, { ...msg, at: host.now() });
        return;
      }
      case 'events':
        this.journalEvents(conn, Array.isArray(msg.events) ? msg.events.slice(0, 500) : []);
        return;
      case 'op-result': {
        const p = this.pendingOps.get(String(msg.opId));
        if (!p || p.machineId !== m.machineId) return this.refuse(conn, 'result for an operation not sent to this machine', { opId: String(msg.opId).slice(0, 40) });
        clearTimeout(p.timer);
        this.pendingOps.delete(String(msg.opId));
        p.resolve(msg as unknown as Record<string, unknown>);
        return;
      }
      case 'op-status':
      case 'reply': {
        const p = this.pendingReads.get(String(msg.id));
        if (!p || p.machineId !== m.machineId) return this.refuse(conn, 'reply nobody asked this machine for');
        clearTimeout(p.timer);
        this.pendingReads.delete(String(msg.id));
        p.resolve(msg as unknown as Record<string, unknown>);
        return;
      }
      case 'launches-killed':
        return void (this.kills.ran(m.workspaceId, msg.id) && this.issueLease(conn)); // the lease it was refused until now
      case 'sign-in-rejected':
        return signInRejected(host, m, msg.launchId);
      case 'launch-ended': {
        const binding = host.router.bearers.active().find((b) => b.launchId === msg.launchId);
        if (binding && binding.machineId !== m.machineId) return this.refuse(conn, 'ended another machine’s launch');
        host.router.bearers.endLaunch(String(msg.launchId));
        return;
      }
      default:
        this.refuse(conn, 'unknown control message', { kind: String((msg as { type?: unknown }).type).slice(0, 40) });
    }
  }

  readonly lastIdle = new Map<string, { turns: number; scripts: number; terminals: number; clients: number; idleSinceMs: number | null; at: number }>();

  /** §18.2: each source id once, in order within its generation; a gap asks for a replay. */
  private journalEvents(conn: ControlConnection, events: WorkspaceEvent[]): void {
    const host = this.host;
    const ws = conn.machine.workspaceId;
    // A binding to an invalid workspace id journals nothing (the registry refuses such ids; this is the second check).
    if (!isWorkspaceId(ws)) return this.refuse(conn, 'invalid workspace id');
    for (const e of events) {
      if (!e || typeof e !== 'object' || typeof e.wgen !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(e.wgen) || !Number.isSafeInteger(e.seq) || e.seq < 1) {
        this.refuse(conn, 'malformed event');
        continue;
      }
      if (e.id !== `${ws}:${e.wgen}:${e.seq}`) {
        this.refuse(conn, 'event for another workspace', { id: String(e.id).slice(0, 120) });
        continue;
      }
      if (!EVENT_KINDS.has(e.kind)) {
        this.refuse(conn, 'unknown event kind', { kind: String(e.kind).slice(0, 40) });
        continue;
      }
      if (host.journal.hasSource(e.id)) continue;
      const head = host.journal.sourceHeads(ws)[e.wgen] ?? 0;
      if (e.seq !== head + 1) {
        conn.send({ type: 'replay', wgen: e.wgen, afterSeq: head });
        return;
      }
      const body = e.body && typeof e.body === 'object' ? e.body : {};
      if (JSON.stringify(body).length > (e.kind === 'ask' ? MAX_ASK_EVENT_BODY : MAX_EVENT_BODY)) { // an ask carries the whole question (turn-ask.ts)
        this.refuse(conn, 'event body too large', { id: e.id });
        continue;
      }
      journalSealed(this, ws, e.kind, body, e.id);
      if (e.kind === 'row' && typeof body.title === 'string' && body.autoTitle !== true) host.machines.update(ws, { title: String(body.title).slice(0, 200) }); // never a chat's auto title (S3b, §17.2)
      host.machines.update(ws, { lastActivity: host.now() });
    }
  }
  // ── Leases (§2.4) ────────────────────────────────────────────────────────

  private issueLease(conn: ControlConnection): void {
    const host = this.host;
    if (host.locked) return;
    // No lease until a held host is attested and serves (§2.7), nor while a revoke or Lock kill is unconfirmed (§6.3).
    if (host.hostState !== 'serving' || host.machines.byWorkspace(conn.machine.workspaceId)?.killOwed || (this.deps.mayRenewLease && !this.deps.mayRenewLease(conn.machine.machineId))) {
      host.audit('lease-withheld', { machine: conn.machine.machineId });
      return;
    }
    const until = host.now() + LEASE_MS;
    conn.send({ type: 'lease', lease: signLease(host.identity.secretKey, { machineId: conn.machine.machineId, until, boot: host.boot }) });
    this.deps.leaseIssued?.(conn.machine.machineId, until);
  }

  renewLeases(): void {
    for (const id of this.host.router.connectedMachines()) {
      const conn = this.host.router.control(id);
      if (conn) this.issueLease(conn);
    }
  }

  // ── Operations forwarded to their owner (§18.3, §19.1 R2) ────────────────

  /** Wait until this workspace's host says `ready` (after a wake). */
  waitReady(workspaceId: string, timeoutMs: number): Promise<boolean> {
    const row = this.host.machines.byWorkspace(workspaceId);
    if (row?.machineId && this.host.router.control(row.machineId) && row.state === 'started') return Promise.resolve(true);
    return new Promise((resolve) => {
      const list = this.ready.get(workspaceId) ?? [];
      const timer = setTimeout(() => resolve(false), timeoutMs);
      list.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
      this.ready.set(workspaceId, list);
    });
  }

  /**
   * Forward one operation to the workspace that owns it. The router never
   * deduplicates: the workspace's receipt does (a retry after a router crash
   * reaches it). Waking happens only when the caller allows it.
   */
  async forward(workspaceId: string, op: Record<string, unknown>, opts: { wake: boolean }): Promise<Record<string, unknown>> {
    this.lastIdle.delete(workspaceId); // work admitted: an earlier idle report says nothing about now (idle stop asks again)
    const row = this.host.machines.byWorkspace(workspaceId);
    const refused = forwardRefusal(row, String(op.kind ?? ''), this.deps.admitting?.() ?? true); // forward-gate.ts: Stop always goes through
    if (refused || !row) return refused ?? { state: 'refused' };
    let conn = this.host.router.control(row.machineId);
    if (!conn) {
      if (!opts.wake || !this.deps.wake) return { state: 'owner-offline' };
      const woke = await this.deps.wake(workspaceId);
      conn = woke ? this.host.router.control(row.machineId) : null;
      if (!conn) return { state: 'owner-offline', outcome: { reason: 'the workspace did not wake' } };
    }
    const opId = String(op.opId);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingOps.delete(opId);
        resolve({ state: 'unknown', outcome: { reason: 'no answer from the workspace' } });
      }, this.deps.forwardTimeoutMs ?? 30_000);
      this.pendingOps.set(opId, { machineId: row.machineId!, resolve, timer });
      conn!.send({ type: 'op', op });
    });
  }

  /** `op-status` for a workspace owner: asked of the owner, never answered from memory. */
  async opStatus(workspaceId: string, ops: { opId: string; owner: string }[], wake: boolean): Promise<Record<string, unknown>[]> {
    const row = this.host.machines.byWorkspace(workspaceId);
    let conn = row?.machineId ? this.host.router.control(row.machineId) : null;
    if (!conn && wake && this.deps.wake && row) {
      if (await this.deps.wake(workspaceId)) conn = row.machineId ? this.host.router.control(row.machineId) : null;
    }
    if (!conn || !row?.machineId) return ops.map((o) => ({ ...o, state: 'owner-offline' }));
    const reply = await this.ask(row.machineId, (id) => conn!.send({ type: 'op-status', id, ops }));
    return Array.isArray(reply.results) ? (reply.results as Record<string, unknown>[]) : ops.map((o) => ({ ...o, state: 'unknown' }));
  }

  /**
   * Idle stop's confirmation (§7): ask the workspace host itself, after any
   * work the router forwarded, whether a turn runs or a send waits. No answer
   * is not idle.
   */
  async confirmIdle(workspaceId: string): Promise<boolean> {
    const body = await this.read(workspaceId, 'row');
    const chats = Array.isArray(body?.chats) ? (body!.chats as { turn: { state: string } | null; queued: number; parked?: boolean }[]) : null;
    // C5: setup runs outside any turn.
    if (!chats || body!.setupRunning === true) return false;
    // A queue parked by a Stop waits for the next send, on the volume: it does not keep the machine up.
    return chats.every((c) => c.turn?.state !== 'running' && !(c.queued > 0 && !c.parked));
  }

  /** Read a row, a transcript page or the archive copy from the workspace that owns it. */
  async read(workspaceId: string, what: 'row' | 'transcript' | 'freeze' | 'archive-page', chatId?: string, offset?: number, before?: number): Promise<Record<string, unknown> | null> {
    const row = this.host.machines.byWorkspace(workspaceId);
    const conn = row?.machineId ? this.host.router.control(row.machineId) : null;
    if (!conn || !row?.machineId) return null;
    const reply = await this.ask(row.machineId, (id) => conn.send({ type: 'read', id, what, ...(chatId ? { chatId } : {}), ...(offset !== undefined ? { offset } : {}), ...(before !== undefined ? { before } : {}) }));
    return (reply.body as Record<string, unknown>) ?? null;
  }

  ask(machineId: string, send: (id: string) => void, timeoutMs = this.deps.forwardTimeoutMs ?? 30_000): Promise<Record<string, unknown>> {
    const id = toB64url(randomBytes(12));
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingReads.delete(id);
        resolve({});
      }, timeoutMs);
      this.pendingReads.set(id, { machineId, resolve, timer });
      send(id);
    });
  }

  /** S2b replaces this with the pool's create and wake; S2a owns no host-side workspace operation. */
  hostOps: WorkspaceHooks['hostOp'] | null = null;
  private hostOp(...args: Parameters<WorkspaceHooks['hostOp']>): ReturnType<WorkspaceHooks['hostOp']> {
    return this.hostOps ? this.hostOps(...args) : Promise.resolve(null);
  }
  // ── Revoke and Lock reach running machines (§6.3, §2.7) ──────────────────

  /** A revoked env value: its project's launches end and their processes are killed; the next launch lacks it (and a pending wake does not start). */
  onRevoked(items: { project: string; name: string; harness?: string; secret?: string }[]): void {
    this.revokeEpoch++;
    this.deps.revoked?.([...new Set(items.map((i) => i.project))]);
    this.kills.revoked(items);
  }

  /** Lock: end every launch, tell every machine to kill its agents, close every channel, then stop the machines. */
  onLock(): number {
    const host = this.host;
    forgetAnswers(this);
    this.live.clear(); // what each workspace said of its asks
    host.router.bearers.endAll('locked');
    for (const row of host.machines.all()) if (row.machineId) this.kills.owe(row, 'Lock my cloud');
    for (const id of host.router.connectedMachines()) host.router.control(id)?.close('locked');
    const running = host.machines.all().filter((r) => r.state === 'started' || r.state === 'starting').length;
    void this.deps.stopAll?.('Lock my cloud').catch(() => 0);
    return running;
  }
}

export type { WorkspaceHooks };
