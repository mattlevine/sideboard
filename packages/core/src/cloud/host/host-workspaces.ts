import { randomBytes } from 'node:crypto';
import { toB64url } from '../encoding.js';
import { ledgerFind } from '../host-ledger.js';
import type { VaultItem } from './host-store.js';
import type { ResolvedMcpServer } from '../../store/mcp-servers.js';
import { MCP_ID } from './mcp-broker.js';
import { forwardRefusal } from './forward-gate.js';
import { mergedRows, type LiveState } from './host-rows.js';
import { applyWorkspaceEntry, type CloudRow } from '../workspace-rows.js';
import type { CloudHost } from './cloud-host.js';
import type { ControlConnection, MachineRecord } from './router.js';
import { signLease } from './launch-bearers.js';
import { isGithubCredential } from '../github/credentials.js';
import { isWorkspaceId, LEASE_MS, LEASE_RENEW_MS, STACK_PROTOCOL, type LaunchEnvRequest, type WorkspaceEvent, type WorkspaceToHost } from '../workspace/wire.js';
import type { WorkspaceRow } from './machine-registry.js';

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

export type WorkspaceDeps = {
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
  preview?: boolean; // tests: the preview switch, default true (§1: preview releases only cloud-only keys)
  forwardTimeoutMs?: number;
  admitting?: () => boolean; // S2d: false while the pool is held (reconciling, adoption pending); then only Stop is forwarded
  leaseIssued?: (machineId: string, untilMs: number) => void; // Sprites (§21.9): renew the platform's hold with each lease, never a withheld one
};

const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
/** Every launch gets its placeholder under the names `gh`, git's helper and most tools read. */
const GITHUB_NAMES = ['GH_TOKEN', 'GITHUB_TOKEN'];
const EVENT_KINDS = new Set<WorkspaceEvent['kind']>(['row', 'turn', 'ask', 'ask-resolved', 'pr', 'plan', 'owner', 'send', 'archived']);
const MAX_EVENT_BODY = 4096;

type Pending = { machineId: string; resolve: (msg: Record<string, unknown>) => void; timer: NodeJS.Timeout };

export class HostWorkspaces {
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
    host.launchEnvProvider = (machine, req, launchId) => this.releaseLaunchEnv(machine, req, launchId);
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
    // S2d: the rows every snapshot carries, rebuilt from the retained journal, then kept with each append.
    for (const e of host.journal.all()) applyWorkspaceEntry(this.rows, e);
    host.workspace = {
      rows: () => mergedRows(this.rows, host.machines.all(), this.live),
      archive: (id, offset) => (this.deps.serveArchive ? this.deps.serveArchive(id, offset) : Promise.resolve({ error: 'this host has no workspace pool' })),
    };
    host.machines.onChange = (row, patch) =>
      this.journalRow(row.workspaceId, { ...(patch.state !== undefined ? { machine: row.state } : {}), ...(patch.title !== undefined ? { title: row.title } : {}) });
    host.workspaceHooks = {
      revoked: (items) => this.onRevoked(items),
      lock: () => this.onLock(),
      forward: (workspaceId, op, wake) => this.forward(workspaceId, op, { wake }),
      opStatus: (workspaceId, ops, wake) => this.opStatus(workspaceId, ops, wake),
      hostOp: (kind, op, ctx) => this.hostOp(kind, op, ctx),
    };
    this.renewTimer = setInterval(() => this.renewLeases(), LEASE_RENEW_MS);
    this.renewTimer.unref?.();
  }

  close(): void {
    if (this.renewTimer) clearInterval(this.renewTimer);
  }

  // ── Launch env (§2.5, §6.3, §7) ──────────────────────────────────────────

  /** What one launch on this machine may have. Write-before-deliver for the taint; then the project's cloud-only keys. */
  private readonly mcpEnds = new Map<string, () => void>();

  private readonly live = new Map<string, LiveState>(); // each workspace's chats and asks, read when it connects (host-rows.ts)

  /** The host's view of every workspace row (workspace-rows.ts), the same reducer clients run. */
  readonly rows: Record<string, CloudRow> = {};

  /** A host-side fact about a workspace (machine state, title, archive), journaled like the workspace's own events. */
  journalRow(workspaceId: string, body: Record<string, unknown>, kind: 'row' | 'archived' = 'row'): void {
    if (kind === 'row' && Object.keys(body).length === 0) return;
    const entry = this.host.journal.append(kind, { ...body, workspace: workspaceId });
    applyWorkspaceEntry(this.rows, entry);
  }

  /**
   * The values one launch may have, as of now: the project's (and shared)
   * env, CLI and harness keys, not revoked, and in preview only those the
   * person confirmed as cloud-only under S2b's approval sheet. A key S1 pushed
   * as cloud-only without that confirmation is withheld (§2.5 condition 1).
   */
  private releasable(row: WorkspaceRow): { env: Record<string, string>; withheld: string[] } {
    const items = (this.host.store.vault().items as VaultItem[]).filter((i) => i.project === row.project || i.project === '');
    const revoked = new Set(this.host.state.revoked);
    const envItems = items.filter((i) => (i.kind === 'env' || i.kind === 'cli' || i.kind === 'harness') && !revoked.has(`${i.id}@${i.version}`));
    // S4 (§2.5): none of the person's GitHub tokens reaches a machine; the launch gets a placeholder instead.
    const ok = (i: VaultItem) => !isGithubCredential(i.name, i.value) && (!this.deps.preview || (i.cloudOnly && i.cloudOnlyConfirmed === true));
    const env: Record<string, string> = {};
    for (const item of envItems) if (ok(item) && ENV_NAME.test(item.name)) env[item.name] = item.value;
    return { env, withheld: envItems.filter((i) => !ok(i)).map((i) => i.name) };
  }

  /** Bumped by every revoke: a launch that began before it is cancelled, whatever it awaited meanwhile. */
  private revokeEpoch = 0;

  async releaseLaunchEnv(machine: MachineRecord, req: LaunchEnvRequest, launchId: string): Promise<{ env: Record<string, string>; released: string[]; mcpServers: ResolvedMcpServer[] } | { refused: string }> {
    const host = this.host;
    if (host.locked) return { refused: 'locked' };
    const row = host.machines.byMachine(machine.machineId);
    if (!row || row.workspaceId !== machine.workspaceId) return { refused: 'unknown machine' };
    if (row.state === 'archived' || row.state === 'quarantined') return { refused: `workspace is ${row.state}` };
    // Ids the broker signs into mcp-write approvals (§19.1 R5).
    if (!MCP_ID.test(row.workspaceId) || !MCP_ID.test(launchId)) return { refused: 'workspace or launch id is not a valid MCP id' };
    const epoch = this.revokeEpoch;
    const planned = this.releasable(row);
    if (Object.keys(planned.env).length > 0) {
      // §7 write before deliver: root's marker (reported at this boot), the Fly metadata, and the ledger, all before the first raw value.
      if (this.markers.get(machine.machineId) !== 'present') {
        host.audit('launch-withheld', { machine: machine.machineId, workspace: row.workspaceId, reason: 'taint marker not written on the volume' });
        return { refused: 'the volume’s taint marker is missing; no raw credential is delivered' };
      }
      if (!this.ledgerTainted(row) && !this.writeLedgerTaint(row)) return { refused: 'could not record the taint in the ledger' };
      const meta = this.deps.recordTaintMetadata ? await this.deps.recordTaintMetadata(row).catch(() => false) : true;
      if (!meta) {
        host.audit('launch-withheld', { machine: machine.machineId, workspace: row.workspaceId, reason: 'taint metadata not recorded' });
        return { refused: 'could not record the taint in the machine’s metadata' };
      }
    }
    let mcpServers: ResolvedMcpServer[] = [];
    try {
      const mcp = await host.mcp.beginLaunch({ workspace: row.workspaceId, launch: launchId, project: row.project });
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
    const now = this.releasable(row);
    const env: Record<string, string> = {};
    for (const name of Object.keys(planned.env)) if (name in now.env) env[name] = now.env[name]!;
    // `names` is the person's keys this launch got something for: a GitHub token's own name is filled by the placeholder below.
    const names = [...Object.keys(env), ...now.withheld.filter((n) => GITHUB_NAMES.includes(n))];
    // A placeholder is no credential anywhere but at this host's GitHub proxy, so it needs no taint of its own.
    const placeholder = host.router.bearers.issuePlaceholder(launchId);
    if (placeholder) for (const name of GITHUB_NAMES) env[name] = placeholder;
    host.audit('launch-released', { machine: machine.machineId, workspace: row.workspaceId, project: row.project, chat: req.chatId.slice(0, 64), names, withheld: now.withheld, launch: launchId });
    return { env, released: names, mcpServers };
  }

  private ledgerTainted(row: WorkspaceRow): boolean {
    const volume = row.volumeId ?? row.workspaceId;
    return ledgerFind(this.host.ledger, 'taint').some((e) => e.data.volume === volume);
  }

  private writeLedgerTaint(row: WorkspaceRow): boolean {
    const volume = row.volumeId ?? row.workspaceId;
    this.host.appendLedger('taint', { volume, workspace: row.workspaceId });
    return this.ledgerTainted(row);
  }

  /** §7 eligibility for a snapshot or suspend: any taint anywhere, or anything unreadable, means no. */
  eligibleForSnapshot(row: WorkspaceRow, metadataTainted: boolean | null): boolean {
    if (metadataTainted !== false) return false;
    if (this.ledgerTainted(row)) return false;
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
    this.host.audit('router-refused', { route: 'control', reason, machine: conn.machine.machineId, workspace: conn.machine.workspaceId, ...data });
  }

  private onMessage(conn: ControlConnection, msg: WorkspaceToHost): void {
    const host = this.host;
    const m = conn.machine;
    switch (msg.type) {
      case 'hello': {
        if (msg.stackProtocol !== STACK_PROTOCOL) {
          this.refuse(conn, 'stack protocol mismatch', { theirs: Number(msg.stackProtocol) || 0 });
          conn.send({ type: 'error', message: 'stack protocol mismatch; upgrade' });
          conn.close('protocol');
          return;
        }
        if (msg.workspaceId !== m.workspaceId) this.refuse(conn, 'hello names another workspace', { asked: String(msg.workspaceId).slice(0, 80) });
        const marker = msg.taintMarker === 'present' || msg.taintMarker === 'absent' ? msg.taintMarker : 'unreadable';
        this.markers.set(m.machineId, marker);
        host.machines.update(m.workspaceId, { taintMarker: marker, state: 'started' });
        // A volume once tainted stays tainted: a later boot that reports no marker is audited and treated as tainted (§7).
        if (marker !== 'present' && this.ledgerTainted(host.machines.byWorkspace(m.workspaceId)!)) {
          host.audit('taint-marker-missing', { machine: m.machineId, workspace: m.workspaceId, reported: marker });
        }
        const heads = host.journal.sourceHeads(m.workspaceId);
        conn.send({
          type: 'welcome',
          workspaceId: m.workspaceId,
          project: m.project,
          machineId: m.machineId,
          boot: host.boot,
          journaled: Object.entries(heads).map(([wgen, lastSeq]) => ({ wgen, lastSeq })),
        });
        this.issueLease(conn);
        return;
      }
      case 'ready': {
        host.machines.update(m.workspaceId, { state: 'started', lastActivity: host.now() });
        void this.read(m.workspaceId, 'row').then((body) => body && Array.isArray(body.chats) && this.live.set(m.workspaceId, { chats: body.chats, asks: Array.isArray(body.asks) ? body.asks : [] } as LiveState));
        for (const fn of this.ready.get(m.workspaceId)?.splice(0) ?? []) fn();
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
      if (JSON.stringify(body).length > MAX_EVENT_BODY) {
        this.refuse(conn, 'event body too large', { id: e.id });
        continue;
      }
      const entry = host.journal.append(e.kind, { ...body, workspace: ws }, e.id);
      applyWorkspaceEntry(this.rows, entry);
      if (e.kind === 'row' && typeof body.title === 'string' && body.autoTitle !== true) host.machines.update(ws, { title: String(body.title).slice(0, 200) }); // never a chat's auto title (S3b, §17.2)
      host.machines.update(ws, { lastActivity: host.now() });
    }
  }

  // ── Leases (§2.4) ────────────────────────────────────────────────────────

  private issueLease(conn: ControlConnection): void {
    const host = this.host;
    if (host.locked) return;
    // A held host has not been attested since it booted: no lease until it serves (§2.7).
    if (host.hostState !== 'serving' || (this.deps.mayRenewLease && !this.deps.mayRenewLease(conn.machine.machineId))) {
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
    const chats = Array.isArray(body?.chats) ? (body!.chats as { turn: { state: string } | null; queued: number }[]) : null;
    if (!chats) return false;
    return chats.every((c) => c.turn?.state !== 'running' && !(c.queued > 0));
  }

  /** Read a row, a transcript page or the archived chat record from the workspace that owns it. */
  async read(workspaceId: string, what: 'row' | 'transcript' | 'chat-record' | 'freeze' | 'archive-page', chatId?: string, offset?: number): Promise<Record<string, unknown> | null> {
    const row = this.host.machines.byWorkspace(workspaceId);
    const conn = row?.machineId ? this.host.router.control(row.machineId) : null;
    if (!conn || !row?.machineId) return null;
    const reply = await this.ask(row.machineId, (id) => conn.send({ type: 'read', id, what, ...(chatId ? { chatId } : {}), ...(offset !== undefined ? { offset } : {}) }));
    return (reply.body as Record<string, unknown>) ?? null;
  }

  private ask(machineId: string, send: (id: string) => void): Promise<Record<string, unknown>> {
    const id = toB64url(randomBytes(12));
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingReads.delete(id);
        resolve({});
      }, this.deps.forwardTimeoutMs ?? 30_000);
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
  onRevoked(items: { project: string; name: string }[]): void {
    this.revokeEpoch++;
    const projects = new Set(items.map((i) => i.project));
    this.deps.revoked?.([...projects]);
    const all = projects.has('');
    for (const row of this.host.machines.all()) {
      if (!row.machineId || (!all && !projects.has(row.project))) continue;
      this.host.router.bearers.endMachine(row.machineId, 'project keys revoked');
      const conn = this.host.router.control(row.machineId);
      if (conn) {
        conn.send({ type: 'kill-launches', reason: 'a key this project uses was revoked' });
        this.host.audit('launches-killed', { machine: row.machineId, workspace: row.workspaceId, reason: 'revoke' });
      }
    }
  }

  /** Lock: end every launch, tell every machine to kill its agents, close every channel, then stop the machines. */
  onLock(): number {
    const host = this.host;
    host.router.bearers.endAll('locked');
    for (const id of host.router.connectedMachines()) {
      const conn = host.router.control(id);
      conn?.send({ type: 'kill-launches', reason: 'Lock my cloud' });
      conn?.close('locked');
    }
    const running = host.machines.all().filter((r) => r.state === 'started' || r.state === 'starting').length;
    void this.deps.stopAll?.('Lock my cloud').catch(() => 0);
    return running;
  }
}

export type WorkspaceHooks = {
  revoked(items: { project: string; name: string }[]): void;
  lock(): number;
  forward(workspaceId: string, op: Record<string, unknown>, wake: boolean): Promise<Record<string, unknown>>;
  opStatus(workspaceId: string, ops: { opId: string; owner: string }[], wake: boolean): Promise<Record<string, unknown>[]>;
  /** Operations the cloud host owns about workspaces (S2b: `create`, `wake`); null when the kind is not one. */
  hostOp(kind: string, op: { opId: string; fp: string; payload: unknown; principal: string }, ctx: { at: number }): Promise<{ state: 'applied' | 'refused' | 'unknown'; outcome: Record<string, unknown> } | null>;
};
