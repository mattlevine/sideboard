import { createHash } from 'node:crypto';
import { listEnvKeys } from '../store/env-vars.js';
import { loadAppSettings } from '../store/app-settings.js';
import { cloudApprovalView, type CloudApprovalView } from './client/approval-view.js';
import { addClient, approveCloudHost, lockCloud, pushSecrets, resumeSession, type PushItem } from './client/client-flows.js';
import { lockResultText, type LockResult } from './client/client-state.js';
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
  async enrollPhone(publicKey: string, label: string): Promise<{ deviceId: string; hostKey: string; label: string }> {
    const state = readMacCloudState(this.dir);
    if (!this.client || !state.ownerBound) throw new Error('This Mac is not the owner of an approved cloud host.');
    if (!this.client.role) await resumeSession(this.client);
    await addClient(this.client, publicKey, label);
    return { deviceId: state.relay!.deviceId, hostKey: this.client.hostKey ?? this.client.state.pinnedHostKey!, label };
  }

  async lockMyCloud(): Promise<MacCloudStatus['lock']> {
    if (!this.client) throw new Error('No cloud host on this Mac.');
    if (!this.client.attached) await this.client.connect();
    if (!this.client.role) {
      try {
        await this.client.openSession(4000);
      } catch {
        // Lock does not need the host; the relay half still runs.
      }
    }
    const result = await lockCloud(this.client);
    this.lock = { ...result, text: lockResultText(result) };
    this.changed();
    return this.lock;
  }
}
