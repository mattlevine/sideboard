import { listEnvKeys } from '../store/env-vars.js';
import { loadAppSettings } from '../store/app-settings.js';
import { envRevision, stampEnvRevisions } from '../store/env-revisions.js';
import type { SecretSource } from './client/client-outbox.js';
import type { SecretRef } from './client/client-state.js';
import { cloudApprovalView, type CloudApprovalView } from './client/approval-view.js';
import { cloudWorkspacesEnabled } from './cloud-create.js';
import { boardRows, processCloudRows } from './mac-rows.js';
import { type CloudRow } from './workspace-rows.js';
import { addClient, answerWorkspaceAsk, approveCloudHost, createCloudWorkspace, workspaceOp, lockCloud, pushSecrets, removeClient, resumeSession, revokeSecret, type CloudWorkspaceSpec, type PushItem } from './client/client-flows.js';
import { computeLogState } from './revocation-log.js';
import { lockResultText, revokeState, type LockResult, type RevokeState } from './client/client-state.js';
import { CloudClient, type WebSocketLike } from './client/cloud-client.js';
import { openNodeSocket } from './client/node-socket.js';
import { MacClientStore, macCloudDir, readMacCloudState, recordOwnerCommit, updateMacCloudState } from './mac-state.js';
import { readStackConfig } from './stack-config.js';
import { pairingCode } from './keys.js';

/**
 * The desktop's client role for the cloud host (docs/system/self-hosted-cloud.md
 * §2.3, §6.2, §9.4). It reads what `deploy` left in `~/.sideboard/cloud/state.json`,
 * connects through this Mac's relay, and:
 * - before approval, runs the owner handshake and the key comparison, and
 *   exposes the Needs you view (Approve only on a byte-for-byte match);
 * - on Approve, binds, records the commit, and pushes the chosen items once;
 * - afterwards resumes on its own (sync + attest), keeps marked items in sync
 *   by version, adds phones, and runs Lock my cloud.
 * Values go only to the cloud host inside the E2E session; the renderer sees names.
 */

/** Settings → Cloud (read-only): the stack, as stack.toml and state.json describe it. Never a secret. */
export type CloudStackView = {
  name: string;
  release: string;
  org: string;
  region: string;
  hostSize: string;
  image: string | null;
  code: string | null;
  approved: boolean;
  ownerSecret: 'set' | 'consumed' | 'none';
  secretsInCloud: number;
  limits: { maxRunning: number; maxMachines: number; maxMachineHours: number };
};

export function cloudStackView(dir = macCloudDir()): CloudStackView | null {
  const config = readStackConfig(dir);
  if (!config) return null;
  const state = readMacCloudState(dir);
  return {
    name: config.name,
    release: config.release,
    org: config.fly.org,
    region: config.fly.region,
    hostSize: config.host.size,
    image: typeof state.stack?.image === 'string' ? state.stack.image : null,
    code: state.execKey ? pairingCode(state.execKey) : null,
    approved: Boolean(state.ownerBound),
    ownerSecret: state.ownerSecretState ?? 'none',
    secretsInCloud: Object.keys((state.stack?.pushed ?? {}) as Record<string, unknown>).length,
    limits: { maxRunning: config.limits.maxRunning, maxMachines: config.limits.maxMachines, maxMachineHours: config.limits.maxMachineHours },
  };
}

/**
 * `cloudOnly`: the person marked it a separate key used only in the cloud
 * (§2.5 condition 1). Settings → Environment keys are shared with this Mac
 * unless marked, and a shared key is never released to a launch in preview.
 */
export type CloudCandidate = { id: string; key: string; project: string; pushed: boolean; cloudOnly: boolean };

export type MacCloudStatus = {
  configured: boolean;
  deviceId: string | null;
  online: boolean;
  role: string | null;
  hold: boolean;
  view: CloudApprovalView;
  error: string | null;
  lock: (LockResult & { text: string[] }) | null;
};

/** What this Mac pushed: the version and the local revision it came from. Never a value, nor a hash of one (T12k). */
type Pushed = Record<string, { version: number; revision: string; cloudOnly?: boolean }>;

/** How often the desktop looks for a change `deploy` made to ~/.sideboard/cloud/state.json. */
const WATCH_MS = 1000;
/** Before approval, a host the relay does not list yet (still booting, or a machine update a rerun just finished) is tried again this often. */
const NOT_FOUND_RETRY_MS = 3000;

/**
 * The Mac's protected store for the cloud outbox (§18.3): Settings →
 * Environment, behind the Keychain-held key. A reference resolves only while
 * the key's local revision is the one the person approved.
 */
class MacSecretSource implements SecretSource {
  constructor(private readonly agent: MacCloudAgent) {}
  resolve(ref: SecretRef): PushItem | null {
    const c = this.agent.candidates().find((x) => x.id === ref.itemId);
    const value = c ? loadAppSettings().environment[c.key] : undefined;
    if (!c || !value || envRevision(c.key) !== ref.localRevision) return null;
    const prior = this.agent.pushedState()[c.id];
    // Shared with this Mac unless the person marked it cloud-only (S1 marked every key cloud-only; S2 asks).
    const cloudOnly = this.agent.isCloudOnly(c.id);
    return { id: c.id, project: c.project, name: c.key, kind: 'env', version: (prior?.version ?? 0) + 1, value, cloudOnly, ...(cloudOnly ? { cloudOnlyConfirmed: true } : {}) };
  }
}

export class MacCloudAgent {
  private client: CloudClient | null = null;
  private relayKey: string | null = null;
  private mismatch = false;
  private error: string | null = null;
  private lock: MacCloudStatus['lock'] = null;

  constructor(
    private readonly opts: {
      relayUrl: string;
      accountToken: string;
      dir?: string;
      openSocket?: (url: string) => WebSocketLike;
      onChange?: (status: MacCloudStatus) => void;
      /** How long one operation waits for the host before it stays queued (default 10 s). */
      opTimeoutMs?: number;
      rowsPollMs?: number; // tests: the cloud-row poll (default 5 s)
    },
  ) {}

  private get dir(): string {
    return this.opts.dir ?? macCloudDir();
  }

  status(): MacCloudStatus {
    const state = readMacCloudState(this.dir);
    const c = this.client;
    return {
      configured: Boolean(state.relay?.deviceId),
      deviceId: state.relay?.deviceId ?? null,
      online: c?.hostOnline ?? false,
      role: c?.role ?? null,
      hold: c?.hold ?? true,
      view: cloudApprovalView({
        ownerBound: Boolean(state.ownerBound),
        execKey: state.execKey ?? null,
        hasOwnerSecret: Boolean(state.ownerSecret),
        relayKey: this.relayKey,
        mismatch: this.mismatch,
      }),
      error: this.error,
      lock: this.lock,
    };
  }

  private changed(): void {
    this.opts.onChange?.(this.status());
  }

  /** Connect and run whatever the state calls for: the owner handshake, or resume. */
  private watch: ReturnType<typeof setInterval> | null = null;
  private seen = '';
  private startedAt = 0;

  /**
   * What `deploy` writes that changes this Mac's role: a new device or identity
   * key, or (only before approval) a new owner secret from a re-pair. Approval
   * itself and the secret's removal after it are not changes of role.
   */
  private fingerprint(): string {
    const s = readMacCloudState(this.dir);
    return [s.relay?.deviceId ?? '', s.execKey ?? '', s.ownerBound ? this.seen.split('|')[2] ?? '' : (s.ownerSecret ?? '')].join('|');
  }

  async start(): Promise<void> {
    // An already-open desktop picks up a deploy (or a re-pair) without a restart.
    this.seen = '';
    this.seen = this.fingerprint();
    this.startedAt = Date.now();
    this.watch ??= setInterval(() => {
      try {
        const notYet = this.error === 'cloud host not found' && !readMacCloudState(this.dir).ownerBound && Date.now() - this.startedAt >= NOT_FOUND_RETRY_MS;
        if (this.fingerprint() === this.seen && !notYet) {
          // A handshake that timed out across a host restart: try again while the host is online (no new host-online will come).
          if (this.client && !this.client.role && this.client.hostOnline && this.error) void this.reconnect();
          return;
        }
      } catch {
        return;
      }
      this.client?.close();
      this.client = null;
      this.mismatch = false;
      this.relayKey = null;
      this.error = null;
      this.start().catch((err: unknown) => {
        this.error = err instanceof Error ? err.message : String(err);
      });
    }, WATCH_MS);
    this.watch.unref?.();
    const state = readMacCloudState(this.dir);
    if (!state.relay?.deviceId || !this.opts.accountToken) return;
    const owner = !state.ownerBound && Boolean(state.ownerSecret && state.execKey);
    this.client = new CloudClient({
      relayUrl: this.opts.relayUrl,
      deviceId: state.relay.deviceId,
      credentials: { accountToken: this.opts.accountToken },
      store: new MacClientStore(this.dir),
      secrets: new MacSecretSource(this),
      openSocket: this.opts.openSocket ?? openNodeSocket,
      mode: owner ? 'owner' : 'enrolled',
      // After approval, a host restart is resumed with no tap (sync, attest, audit).
      autoResume: !owner,
      ...(state.ownerSecret ? { ownerSecret: state.ownerSecret } : {}),
      ...(state.execKey ? { execKey: state.execKey } : {}),
      onEvent: (event) => {
        // A push the outbox finished, here or in the replay after a restart: record what the host stored.
        if (event.kind === 'op' && event.op.kind === 'push' && event.done.view === 'applied') {
          this.recordPushed((event.op.payload.refs ?? []) as SecretRef[], (event.done.outcome?.stored ?? []) as string[]);
        }
        if (event.kind === 'host-key-mismatch') {
          this.mismatch = true;
          this.relayKey = event.relayKey;
        }
        // The host restarted (an unset secret, a rotation, an upgrade): resume on our own.
        if (event.kind === 'host-online' && event.online) void this.reconnect();
        this.changed();
      },
    });
    try {
      await this.client.connect();
      if (owner) {
        await this.client.openSession();
        this.relayKey = this.client.hostKey;
      } else {
        await resumeSession(this.client);
        await this.syncSecrets();
        await this.rows();
      }
      this.error = null;
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
    }
    this.changed();
  }

  private reconnecting = false;
  private rowsTimer: ReturnType<typeof setInterval> | null = null;

  private rowsBusy = false;

  /**
   * Cloud workspace rows (S2d): catch up, then refetch, digest and keep archive copies (mac-rows.ts).
   * Every 5 s while connected, one pass at a time, and only with Settings → Advanced → Cloud workspaces on.
   */
  private async rows(): Promise<void> {
    // The poll runs from the first call whatever the switch says; each pass checks it, so turning it on starts polling (S2d review 15).
    this.rowsTimer ??= setInterval(() => void this.rows(), this.opts.rowsPollMs ?? 5000);
    this.rowsTimer.unref?.();
    const c = this.client;
    if (!c?.role || c.hold || this.rowsBusy || !cloudWorkspacesEnabled()) return;
    this.rowsBusy = true;
    try {
      await c.catchUp().catch(() => undefined);
      await processCloudRows(c, { dir: this.dir }).catch(() => undefined);
    } finally {
      this.rowsBusy = false;
    }
    this.changed();
  }

  /** Cloud workspaces for the board (archived ones gone), with "Answered on your phone at …" for asks another device answered. */
  cloudRows(): (CloudRow & { answered: Record<string, string> })[] {
    if (!cloudWorkspacesEnabled()) return [];
    return boardRows(this.client?.state.rows ?? {}, Object.fromEntries(this.clients().map((c) => [c.publicKey, c.label])), this.client?.device.publicKey ?? '');
  }

  /** Answer a cloud workspace's question from this Mac; "Already answered" comes back when another device was first. */
  async answerCloudAsk(workspaceId: string, chatId: string, askId: string, answer: string): Promise<{ ok: boolean; reason?: string }> {
    if (!cloudWorkspacesEnabled()) return { ok: false, reason: 'Cloud workspaces are off (Settings → Advanced).' };
    if (!this.client?.role) return { ok: false, reason: 'Your cloud host is not connected.' };
    const done = await answerWorkspaceAsk(this.client, workspaceId, chatId, askId, answer);
    return done.view === 'applied' ? { ok: true } : { ok: false, reason: done.reason ?? done.view };
  }

  private async reconnect(): Promise<void> {
    const client = this.client;
    if (!client || client.role || this.reconnecting || this.mismatch) return;
    this.reconnecting = true;
    try {
      const state = readMacCloudState(this.dir);
      if (state.ownerBound) {
        await resumeSession(client);
        await this.syncSecrets();
        await this.rows();
      } else {
        await client.openSession();
        this.relayKey = client.hostKey;
      }
      this.error = null;
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
    } finally {
      this.reconnecting = false;
      this.changed();
    }
  }

  stop(): void {
    if (this.watch) clearInterval(this.watch);
    this.watch = null;
    if (this.rowsTimer) clearInterval(this.rowsTimer);
    this.rowsTimer = null;
    this.client?.close();
    this.client = null;
  }

  /** Settings → Environment keys a project can take to the cloud. Names only. */
  candidates(): CloudCandidate[] {
    const pushed = (readMacCloudState(this.dir).stack?.pushed ?? {}) as Pushed;
    return listEnvKeys()
      .filter((k) => !k.ambiguous && !k.orphaned)
      .map((k) => {
        const id = `env:${k.repoPath ?? ''}:${k.key}`;
        return { id, key: k.key, project: k.repoPath ?? '', pushed: id in pushed, cloudOnly: pushed[id]?.cloudOnly === true };
      });
  }

  pushedState(): Pushed {
    return (readMacCloudState(this.dir).stack?.pushed ?? {}) as Pushed;
  }

  /** Marked cloud-only on the approval sheet (kept with the push record, never with a value). */
  private marking = new Set<string>();

  isCloudOnly(id: string): boolean {
    return this.marking.has(id) || this.pushedState()[id]?.cloudOnly === true;
  }

  /** References to the marked items whose local revision changed since their last push. */
  private refs(ids: string[], pushed: Pushed): SecretRef[] {
    const env = loadAppSettings().environment;
    const out: SecretRef[] = [];
    for (const c of this.candidates()) {
      if (!ids.includes(c.id) || !env[c.key]) continue;
      if (!envRevision(c.key)) stampEnvRevisions([c.key]);
      const revision = envRevision(c.key)!;
      if (pushed[c.id]?.revision === revision) continue;
      out.push({ itemId: c.id, localRevision: revision, scope: c.project });
    }
    return out;
  }

  private recordPushed(refs: SecretRef[], stored: string[], opts: { force?: boolean } = {}): void {
    updateMacCloudState((s) => {
      const pushed = { ...((s.stack?.pushed ?? {}) as Pushed) };
      // Idempotent by revision: the same push may be recorded from its reply and from its event.
      for (const ref of refs) {
        if (!stored.includes(ref.itemId) || (!opts.force && pushed[ref.itemId]?.revision === ref.localRevision)) continue;
        pushed[ref.itemId] = { version: (pushed[ref.itemId]?.version ?? 0) + 1, revision: ref.localRevision, cloudOnly: this.isCloudOnly(ref.itemId) };
      }
      return { ...s, stack: { ...(s.stack ?? {}), pushed } };
    }, this.dir);
  }

  /** Approve your cloud host: refused unless the key comparison matched. */
  async approve(ids: string[], cloudOnly: string[] = []): Promise<{ ok: boolean; message: string }> {
    const view = this.status().view;
    if (view.kind !== 'approve' || !this.client) return { ok: false, message: 'Approve is off: the cloud host key did not match, or the session is not open.' };
    const state = readMacCloudState(this.dir);
    this.marking = new Set(cloudOnly.filter((id) => ids.includes(id)));
    const refs = this.refs(ids, {});
    const result = await approveCloudHost(this.client, {
      ownerSecret: state.ownerSecret!,
      items: { refs },
      onCommitted: (entry) => recordOwnerCommit(entry, Date.now(), this.dir),
    });
    if (!result.ok) {
      this.error = result.message;
      this.changed();
      return { ok: false, message: result.message };
    }
    this.recordPushed(refs, result.stored);
    updateMacCloudState((s) => ({ ...s, approvedAt: Date.now() }), this.dir);
    this.changed();
    return { ok: true, message: `Approved. ${result.stored.length} item${result.stored.length === 1 ? '' : 's'} sent to your cloud host.` };
  }

  /** Where: Cloud (§9.4). The cloud host owns the create; a lost answer is retried by the outbox under the same opId. */
  async createWorkspace(spec: CloudWorkspaceSpec, opts: { prompt?: string } = {}): Promise<{ ok: true; workspaceId: string } | { ok: false; reason: string }> {
    if (!this.client?.role) return { ok: false, reason: 'Your cloud host is not connected.' };
    if (this.client.hold) return { ok: false, reason: 'Your cloud host is waiting for one of your devices.' };
    const done = await createCloudWorkspace(this.client, spec);
    if (done.view === 'applied' && done.workspaceId) {
      // The draft's prompt is the first send (it goes through the outbox, so a lost answer is retried).
      if (opts.prompt) await workspaceOp(this.client, done.workspaceId, 'send', { chatId: 'main', text: opts.prompt, title: spec.title });
      return { ok: true, workspaceId: done.workspaceId };
    }
    return { ok: false, reason: done.reason ?? (done.view === 'queued' ? 'Queued; it goes when your cloud host answers.' : 'Refused') };
  }

  /**
   * The person confirms pushed keys are separate keys used only in the cloud
   * (§2.5 condition 1). Each goes up again as a new version carrying that
   * confirmation; until then preview withholds it from every launch, which is
   * where keys S1 pushed stay (S1 marked them all cloud-only without asking).
   */
  async confirmCloudOnly(ids: string[]): Promise<string[]> {
    if (!this.client?.role || this.client.hold) return [];
    const pushed = this.pushedState();
    const chosen = ids.filter((id) => id in pushed);
    if (chosen.length === 0) return [];
    this.marking = new Set([...this.marking, ...chosen]);
    const refs = this.refs(chosen, {});
    const result = await pushSecrets(this.client, { refs }, this.opts.opTimeoutMs ? { timeoutMs: this.opts.opTimeoutMs } : {});
    this.recordPushed(refs, result.stored, { force: true });
    return result.stored;
  }

  /** Versioned sync: marked items whose value changed go up with the next version. */
  async syncSecrets(): Promise<string[]> {
    if (!this.client?.role || this.client.hold) return [];
    const pushed = this.pushedState();
    const refs = this.refs(Object.keys(pushed), pushed);
    if (refs.length === 0) return [];
    const result = await pushSecrets(this.client, { refs }, this.opts.opTimeoutMs ? { timeoutMs: this.opts.opTimeoutMs } : {});
    this.recordPushed(refs, result.stored);
    return result.stored;
  }

  /** The owner signs a phone onto the client list (§2.3). */
  /** The owner signs a phone onto the client list (§2.3). The phone gets the host key and the bootstrap anchor. */
  async enrollPhone(publicKey: string, label: string): Promise<{ deviceId: string; hostKey: string; bootstrapKey: string; label: string }> {
    const state = readMacCloudState(this.dir);
    if (!this.client || !state.ownerBound) throw new Error('This Mac is not the owner of an approved cloud host.');
    if (!this.client.role) await resumeSession(this.client);
    await addClient(this.client, publicKey, label);
    const bootstrapKey = this.client.state.bootstrapKey;
    if (!bootstrapKey) throw new Error('This Mac has no bootstrap anchor for its cloud host.');
    return { deviceId: state.relay!.deviceId, hostKey: this.client.hostKey ?? this.client.state.pinnedHostKey!, bootstrapKey, label };
  }

  /** Secrets this Mac pushed, with the state of any revoke it signed. Names only. */
  cloudSecrets(): { id: string; key: string; project: string; version: number; revoke: RevokeState | null; cloudOnly: boolean }[] {
    const pushed = (readMacCloudState(this.dir).stack?.pushed ?? {}) as Pushed;
    return this.candidates()
      .filter((c) => c.id in pushed)
      .map((c) => {
        const version = pushed[c.id]!.version;
        const state = this.revokeState(c.id, version);
        const signed = this.client?.state.log.some((e) => e.kind === 'revoke-secret' && (e.target as { secret: string }).secret === c.id);
        return { id: c.id, key: c.key, project: c.project, version, revoke: signed ? state : null, cloudOnly: pushed[c.id]!.cloudOnly === true };
      });
  }

  /** The client list as this Mac's log says (Settings → Remote → Cloud). */
  clients(): { publicKey: string; label: string; owner: boolean; removed: boolean }[] {
    const c = this.client;
    if (!c?.state.bootstrapKey) return [];
    const host = c.hostKey ?? c.state.pinnedHostKey ?? '';
    const st = computeLogState(c.state.log, { host, bootstrapKeys: new Set([c.state.bootstrapKey]), applied: new Set(c.state.applied) });
    return Object.entries(st.labels).map(([publicKey, label]) => ({ publicKey, label, owner: publicKey === st.owner, removed: st.removed.includes(publicKey) }));
  }

  /** Remove a lost phone: the owner signs the removal; the host cuts its live session at once. */
  async removeClient(publicKey: string): Promise<void> {
    if (!this.client) throw new Error('No cloud host on this Mac.');
    if (!this.client.role) await resumeSession(this.client).catch(() => undefined);
    await removeClient(this.client, publicKey);
    this.changed();
  }

  /** Revoke one pushed secret version. The answer is one of the three states, never merged (§2.7). */
  async revoke(secret: string, version: number): Promise<RevokeState> {
    if (!this.client) throw new Error('No cloud host on this Mac.');
    if (!this.client.attached) await this.client.reattach().catch(() => undefined);
    const result = await revokeSecret(this.client, secret, version, { hostTimeoutMs: 3000 });
    this.changed();
    return result.state;
  }

  /** The current state of a revoke this Mac signed, for the Settings row (and after a reconnect). */
  revokeState(secret: string, version: number): RevokeState {
    const c = this.client;
    const entry = c?.state.log.find((e) => e.kind === 'revoke-secret' && e.device === c.device.publicKey && (e.target as { secret: string; version: number }).secret === secret && (e.target as { version: number }).version === version);
    return c && entry ? revokeState(c.state, entry.id) : 'not-recorded';
  }

  /** Lock my cloud: the relay half never waits on a host handshake; timed from this call. */
  async lockMyCloud(): Promise<MacCloudStatus['lock']> {
    if (!this.client) throw new Error('No cloud host on this Mac.');
    const startedAt = Date.now();
    if (!this.client.isOpen()) await this.client.connect().catch(() => undefined);
    const result = await lockCloud(this.client, { startedAt });
    this.lock = { ...result, text: lockResultText(result) };
    this.changed();
    return this.lock;
  }
}
