import { createHash } from 'node:crypto';
import { listEnvKeys } from '../store/env-vars.js';
import { loadAppSettings } from '../store/app-settings.js';
import { cloudApprovalView, type CloudApprovalView } from './client/approval-view.js';
import { addClient, approveCloudHost, lockCloud, pushSecrets, removeClient, resumeSession, revokeSecret, type PushItem } from './client/client-flows.js';
import { computeLogState } from './revocation-log.js';
import { lockResultText, revokeState, type LockResult, type RevokeState } from './client/client-state.js';
import { CloudClient, type WebSocketLike } from './client/cloud-client.js';
import { openNodeSocket } from './client/node-socket.js';
import { MacClientStore, macCloudDir, readMacCloudState, recordOwnerCommit, updateMacCloudState } from './mac-state.js';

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

export type CloudCandidate = { id: string; key: string; project: string; pushed: boolean };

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

type Pushed = Record<string, { version: number; hash: string }>;

function valueHash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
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
  async start(): Promise<void> {
    const state = readMacCloudState(this.dir);
    if (!state.relay?.deviceId || !this.opts.accountToken) return;
    const owner = !state.ownerBound && Boolean(state.ownerSecret && state.execKey);
    this.client = new CloudClient({
      relayUrl: this.opts.relayUrl,
      deviceId: state.relay.deviceId,
      credentials: { accountToken: this.opts.accountToken },
      store: new MacClientStore(this.dir),
      openSocket: this.opts.openSocket ?? openNodeSocket,
      mode: owner ? 'owner' : 'enrolled',
      // After approval, a host restart is resumed with no tap (sync, attest, audit).
      autoResume: !owner,
      ...(state.ownerSecret ? { ownerSecret: state.ownerSecret } : {}),
      ...(state.execKey ? { execKey: state.execKey } : {}),
      onEvent: (event) => {
        if (event.kind === 'host-key-mismatch') {
          this.mismatch = true;
          this.relayKey = event.relayKey;
        }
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
      }
      this.error = null;
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
    }
    this.changed();
  }

  stop(): void {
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
        return { id, key: k.key, project: k.repoPath ?? '', pushed: id in pushed };
      });
  }

  private items(ids: string[], pushed: Pushed): PushItem[] {
    const env = loadAppSettings().environment;
    const out: PushItem[] = [];
    for (const c of this.candidates()) {
      if (!ids.includes(c.id)) continue;
      const value = env[c.key];
      if (!value) continue;
      const prior = pushed[c.id];
      const hash = valueHash(value);
      if (prior && prior.hash === hash) continue;
      out.push({ id: c.id, project: c.project, name: c.key, kind: 'env', version: (prior?.version ?? 0) + 1, value, cloudOnly: true });
    }
    return out;
  }

  private recordPushed(items: PushItem[], stored: string[]): void {
    updateMacCloudState((s) => {
      const pushed = { ...((s.stack?.pushed ?? {}) as Pushed) };
      for (const item of items) if (stored.includes(item.id)) pushed[item.id] = { version: item.version, hash: valueHash(item.value) };
      return { ...s, stack: { ...(s.stack ?? {}), pushed } };
    }, this.dir);
  }

  /** Approve your cloud host: refused unless the key comparison matched. */
  async approve(ids: string[]): Promise<{ ok: boolean; message: string }> {
    const view = this.status().view;
    if (view.kind !== 'approve' || !this.client) return { ok: false, message: 'Approve is off: the cloud host key did not match, or the session is not open.' };
    const state = readMacCloudState(this.dir);
    const items = this.items(ids, {});
    const result = await approveCloudHost(this.client, {
      ownerSecret: state.ownerSecret!,
      items,
      onCommitted: (entry) => recordOwnerCommit(entry, Date.now(), this.dir),
    });
    if (!result.ok) {
      this.error = result.message;
      this.changed();
      return { ok: false, message: result.message };
    }
    this.recordPushed(items, result.stored);
    this.changed();
    return { ok: true, message: `Approved. ${result.stored.length} item${result.stored.length === 1 ? '' : 's'} sent to your cloud host.` };
  }

  /** Versioned sync: marked items whose value changed go up with the next version. */
  async syncSecrets(): Promise<string[]> {
    if (!this.client?.role || this.client.hold) return [];
    const pushed = (readMacCloudState(this.dir).stack?.pushed ?? {}) as Pushed;
    const items = this.items(Object.keys(pushed), pushed);
    if (items.length === 0) return [];
    const result = await pushSecrets(this.client, items);
    this.recordPushed(items, result.stored);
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
  cloudSecrets(): { id: string; key: string; project: string; version: number; revoke: RevokeState | null }[] {
    const pushed = (readMacCloudState(this.dir).stack?.pushed ?? {}) as Pushed;
    return this.candidates()
      .filter((c) => c.id in pushed)
      .map((c) => {
        const version = pushed[c.id]!.version;
        const state = this.revokeState(c.id, version);
        const signed = this.client?.state.log.some((e) => e.kind === 'revoke-secret' && (e.target as { secret: string }).secret === c.id);
        return { id: c.id, key: c.key, project: c.project, version, revoke: signed ? state : null };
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
