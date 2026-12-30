import { loadAppSettings } from '../store/app-settings.js';
import { listMcpServers } from '../store/mcp-servers.js';
import { getDefaultAutonomy } from '../store/thread-option-defaults.js';
import type { Autonomy } from '../types/thread.js';
import { envRevision, stampEnvRevisions } from '../store/env-revisions.js';
import { isWithheldFromCloud } from './github/credentials.js';
import { pushSecrets, setMacDefaults, type PushItem } from './client/client-flows.js';
import type { SecretSource } from './client/client-outbox.js';
import type { SecretRef } from './client/client-state.js';
import type { CloudClient } from './client/cloud-client.js';
import type { CloudCandidate } from './mac-agent.js';
import { isConnectionItem, connectionEnvName, connectionServiceOf } from './connection-item.js';
import { withheldConnectionTokens } from './connection-tokens.js';
import { connectionRef, noteConnectionRemovals, resolveConnectionRef, sharedConnectionIds, unshareStaleConnections } from './mac-connectors.js';
import { optionalServiceSpec } from '../integrations/optional-services.js';
import { cloudMcpRef, checkCloudMcpAddresses, cloudMcpConfirmed, cloudMcpServers, cloudMcpStaysHere, forgetCloudMcpGrant, resolveCloudMcpRef, staysHereNote, steadyMcpRevision, watchCloudMcpServers } from './mac-mcp.js';
import { cloudHostApproved, updateMacCloudState } from './mac-state.js';
import { mcpItemId } from './mcp-item.js';
import { noteRemovals, unsharePushed, unshareStaleMcp } from './mac-mcp-unshare.js';
import { mcpUrlMark, readHostMcp, readPushed, readWaiting, revokedPushes, setHostMcp, setWaiting, uploadHeld, type Pushed, type PushedEntry, type UnshareReason } from './mac-pushed-state.js';
import { SerialSync, settlePushes, syncUntilSettled } from './serial-sync.js';

export { readPushed, readWaiting, revokedPushes, type Pushed };

/** Which URL the host's sign-in is for after storing `ref`: the one this push carried, else the one it already had. */
function signedInAfter(ref: SecretRef, prior: PushedEntry | undefined): string {
  const record = listMcpServers().find((s) => mcpItemId(s.id) === ref.itemId);
  if (ref.localRevision.split('|')[1]) return record?.url ? mcpUrlMark(record.url) : '';
  if (!prior || prior.unshared) return '';
  return prior.signedIn ?? (record?.oauth && record.url ? mcpUrlMark(record.url) : '');
}

/**
 * Record what the host stored from one push. Idempotent by revision: the same
 * push may be recorded from its reply and from its event. `force`: a re-push
 * of the same revision (S2b's cloud-only confirmation) is a new version.
 * `cloudOnly`: the person's §2.5 mark, kept with the record.
 */
export function recordPushed(refs: SecretRef[], stored: string[], dir: string, opts: { force?: boolean; cloudOnly?: (id: string) => boolean } = {}): void {
  updateMacCloudState((s) => {
    const pushed = { ...((s.stack?.pushed ?? {}) as Pushed) };
    for (const ref of refs) {
      // An MCP server is recorded without its grant part: the Mac forgets the cloud's grant once stored.
      const revision = ref.itemId.startsWith('mcp:') ? steadyMcpRevision(ref.localRevision) : ref.localRevision;
      if (!stored.includes(ref.itemId) || (!opts.force && (pushed[ref.itemId]?.localRevision ?? pushed[ref.itemId]?.revision) === ref.localRevision)) continue;
      const signedIn = ref.itemId.startsWith('mcp:') ? signedInAfter(ref, pushed[ref.itemId]) : undefined;
      pushed[ref.itemId] = { version: (pushed[ref.itemId]?.version ?? 0) + 1, revision, localRevision: ref.localRevision, cloudOnly: opts.cloudOnly?.(ref.itemId) === true, ...(signedIn !== undefined ? { signedIn } : {}) };
    }
    return { ...s, stack: { ...(s.stack ?? {}), pushed } };
  }, dir);
  for (const ref of refs) if (ref.itemId.startsWith('mcp:') && stored.includes(ref.itemId)) forgetCloudMcpGrant(ref, dir);
  const signedInAgain = refs.filter((r) => r.itemId.startsWith('mcp:') && stored.includes(r.itemId) && r.localRevision.split('|')[1]).map((r) => r.itemId);
  if (readHostMcp(dir).signIn.some((id) => signedInAgain.includes(id))) setHostMcp(dir, (s) => ({ ...s, signIn: s.signIn.filter((id) => !signedInAgain.includes(id)) }));
  if (readWaiting(dir).some((id) => stored.includes(id))) setWaiting(dir, (ids) => ids.filter((id) => !stored.includes(id)));
}

/** A pushed item's name and project from its id (`env:<project>:<KEY>`, `mcp:<id>`), for a row whose local copy is gone. */
export function pushedItemName(id: string): { key: string; project: string } {
  const server = id.startsWith('mcp:') ? listMcpServers().find((s) => mcpItemId(s.id) === id) : undefined;
  if (server) return { key: server.name, project: server.scope.kind === 'project' ? server.scope.repo : '' };
  const service = connectionServiceOf(id);
  if (service) return { key: `${optionalServiceSpec(service).label} connection (${connectionEnvName(service)})`, project: '' };
  if (!id.startsWith('env:')) return { key: id, project: '' };
  const rest = id.slice(4);
  const at = rest.lastIndexOf(':');
  return { key: rest.slice(at + 1), project: rest.slice(0, Math.max(at, 0)) };
}

/**
 * What the owner Mac pushes and how (S3): the references to push, one push
 * at a time, settled with the host before a version is assigned, and the
 * record of what the host stored, with S2b's cloud-only marks (§2.5).
 */
export class MacPushes {
  private readonly serial = new SerialSync();
  /** Marked cloud-only on the approval sheet (kept with the push record, never with a value). */
  private marking = new Set<string>();
  /** The default permission mode the host has been told on this connection. */
  private told: Autonomy | null = null;
  private telling = false;

  constructor(
    private readonly ctx: {
      client: () => CloudClient | null;
      dir: () => string;
      candidates: () => CloudCandidate[];
      timeoutMs: () => number | undefined;
    },
  ) {}

  pushed = (): Pushed => readPushed(this.ctx.dir());

  isCloudOnly(id: string): boolean {
    return this.marking.has(id) || this.pushed()[id]?.cloudOnly === true;
  }

  /** The person's cloud-only marks: replaced (the approval sheet) or added to (a confirmation). */
  mark(ids: string[], add = false): void {
    this.marking = new Set([...(add ? this.marking : []), ...ids]);
  }

  /** References to the marked items whose local revision changed since their last push. */
  refs(ids: string[], pushed: Pushed): SecretRef[] {
    const env = loadAppSettings().environment;
    const checkable = withheldConnectionTokens(this.ctx.dir()) !== null; // §28
    const out: SecretRef[] = [];
    for (const id of ids.filter(isConnectionItem)) {
      // One this Mac unshared is new to the host again, whatever its revision.
      const ref = connectionRef(id, this.ctx.dir(), pushed[id]?.unshared ? undefined : pushed[id]?.revision);
      if (ref) out.push(ref);
    }
    for (const c of this.ctx.candidates()) {
      if (!ids.includes(c.id)) continue;
      if (c.kind === 'mcp') {
        if (c.leftOut) continue; // a GitHub, Fly or Sprites token in its URL or headers
        const record = cloudMcpServers(this.ctx.dir()).find((s) => mcpItemId(s.id) === c.id); // never one the person removed
        if (record && uploadHeld(record.id, this.ctx.dir())) continue;
        // One this Mac unshared is new to the host again: a server that signs in needs a new sign-in.
        const ref = record ? cloudMcpRef(record, this.ctx.dir(), pushed[c.id]?.unshared ? undefined : pushed[c.id]?.revision) : null;
        // Only a public answer sends it: with a private one or none, it waits.
        if (ref && !cloudMcpConfirmed(record!.url!)) this.hold(c.id);
        else if (ref) out.push(ref);
        continue;
      }
      if (!checkable || !env[c.key] || c.leftOut) continue; // a GitHub, Fly or Sprites token is never sent, nor a shared connection's
      if (!envRevision(c.key)) stampEnvRevisions([c.key]);
      const revision = envRevision(c.key)!;
      if (pushed[c.id]?.revision === revision) continue;
      out.push({ itemId: c.id, localRevision: revision, scope: c.project });
    }
    return out;
  }

  record = (refs: SecretRef[], stored: string[], opts: { force?: boolean; cloudOnly?: string[] } = {}) =>
    recordPushed(refs, stored, this.ctx.dir(), { force: opts.force, cloudOnly: (id) => opts.cloudOnly?.includes(id) === true || this.isCloudOnly(id) });

  /**
   * A push operation finished, by whichever path (its reply, a late reply, a
   * replay after a restart): record it with the bookkeeping it was queued
   * with. The only place a push is recorded, so a forced re-push counts once.
   */
  recordOp(payload: Record<string, unknown>, stored: string[]): void {
    const rec = (payload.record ?? {}) as { forced?: unknown; cloudOnly?: unknown };
    const cloudOnly = Array.isArray(rec.cloudOnly) ? rec.cloudOnly.filter((x): x is string => typeof x === 'string') : [];
    this.record((payload.refs ?? []) as SecretRef[], stored, { force: rec.forced === true, cloudOnly });
  }

  /**
   * Versioned sync: marked items whose value changed go up with the next version, one push at a time, until settled.
   * Runs at each connect and reconnect, so it tells the host the default mode again.
   */
  sync = (): Promise<string[]> =>
    this.serial.run(async () => {
      this.told = null;
      await this.tellDefaults();
      return this.untilSettled();
    });
  readonly resync = () => void this.serial.run(this.untilSettled).catch(() => undefined);
  private untilSettled = () => syncUntilSettled(() => this.once());

  /** Record what approval's push stored, and tell the newly approved host the default at once. */
  approved = async (refs: SecretRef[], stored: string[]): Promise<void> => {
    this.record(refs, stored);
    await this.tellDefaults();
  };

  /** Keep the host current while connected: a changed server is pushed, a changed default mode is told. */
  watch(pollMs = 5000, onServers?: () => void): () => void {
    const unwatch = watchCloudMcpServers(() => (onServers?.(), this.resync()));
    const timer = setInterval(() => void this.tellDefaults(), pollMs);
    timer.unref?.();
    return () => {
      unwatch();
      clearInterval(timer);
    };
  }

  /**
   * This Mac's default permission mode, for workspaces the host makes without
   * it (§8.1). The app's default only: one create's own choice is never sent.
   */
  private async tellDefaults(): Promise<void> {
    const client = this.ctx.client();
    if (!client?.role || client.hold || client.restricted || this.telling || !cloudHostApproved(this.ctx.dir())) return;
    const autonomy = getDefaultAutonomy();
    if (autonomy === this.told) return;
    this.telling = true;
    try {
      await setMacDefaults(client, { autonomy }, { timeoutMs: this.ctx.timeoutMs() });
      this.told = autonomy;
    } catch {
      // Not sent: the next tick tries again.
    } finally {
      this.telling = false;
    }
  }

  /** This server is chosen but cannot go yet: remember it, and look again later. */
  hold(id: string): void {
    setWaiting(this.ctx.dir(), (ids) => [...ids, id]);
    this.serial.retryLater(this.resync);
  }

  /** What approval says about servers that did not go. */
  note = (privateNames: string[]): string => staysHereNote(privateNames, readWaiting(this.ctx.dir()));

  /** "Also in my cloud": these items, in turn with every other push. */
  add = (ids: string[]) => this.serial.run(() => this.pushRefs(() => this.refs(ids, this.pushed())));

  /** S2b's cloud-only confirmation: the chosen keys again, each as a new version. */
  confirm = async (ids: string[]) => (await this.serial.run(() => this.pushRefs(() => this.refs(ids, {}), { force: true }))).stored;

  /** A push finished (a late reply): run a waiting retry now. */
  kick = () => this.serial.kick();
  stop = () => this.serial.stop();

  /** Take one MCP server out of the cloud, in turn with every push. */
  unshare = (id: string, reason: UnshareReason) =>
    this.serial.run(async () => {
      const client = this.ctx.client();
      if (client) await unsharePushed(client, this.ctx.dir(), id, reason);
    });

  /**
   * Read the relay's copy of the signed log first, so a server removed on the
   * phone is known before anything is sent or signed in for it. The relay, not
   * the host: it has a removal first, and the host's session is left alone.
   */
  removals = async (): Promise<void> => {
    const client = this.ctx.client();
    // Nothing that can be removed elsewhere: no MCP server registered, and no connection shared.
    if (!client || (listMcpServers().length === 0 && !Object.keys(this.pushed()).some(isConnectionItem) && sharedConnectionIds(this.ctx.dir()).length === 0)) return;
    if (client.isOpen() && client.sendRelay({ type: 'cloud_log_fetch' })) {
      const reply = await client.waitRelay('cloud_log', 3000);
      if (Array.isArray(reply?.entries)) {
        client.mergeLog(reply.entries); // each entry's signature is checked
        client.save();
      }
    }
    this.noteRemovals();
  };

  /** As a queued push is about to go: the reconnect synced the log on the way here. */
  noteRemovals = () => {
    const client = this.ctx.client();
    if (!client) return;
    noteRemovals(client, this.ctx.dir());
    noteConnectionRemovals(client, this.ctx.dir());
  };

  private async once(): Promise<string[]> {
    const client = this.ctx.client();
    // First, and even while the host is away: the relay takes the revoke.
    await unshareStaleMcp(client, this.ctx.dir()).catch(() => this.serial.retryLater(this.resync));
    await unshareStaleConnections(client, this.ctx.dir()).catch(() => this.serial.retryLater(this.resync));
    if (!client?.role || client.hold) return [];
    const pushed = this.pushed();
    const revoked = revokedPushes(client, pushed);
    if (readWaiting(this.ctx.dir()).some((id) => revoked.has(id))) setWaiting(this.ctx.dir(), (ids) => ids.filter((id) => !revoked.has(id)));
    // §23.1: MCP servers are shared with an approved host without being chosen. A disconnected one waits for Connect.
    const shared = cloudHostApproved(this.ctx.dir()) ? cloudMcpServers(this.ctx.dir()).filter((s) => s.oauth || pushed[mcpItemId(s.id)]?.unshared !== 'disconnected').map((s) => mcpItemId(s.id)) : [];
    const env = Object.keys(pushed).filter((id) => !id.startsWith('mcp:') && !isConnectionItem(id));
    const ids = [...new Set([...env, ...shared, ...sharedConnectionIds(this.ctx.dir()), ...readWaiting(this.ctx.dir())])].filter((id) => !revoked.has(id));
    return (await this.pushRefs(() => this.refs(ids, this.pushed()))).stored;
  }

  /** Third review of #600: refs are read, and a version assigned, only once every earlier push is settled with the host. */
  private async pushRefs(read: () => SecretRef[], opts: { force?: boolean } = {}): Promise<{ stored: string[]; refused: { id: string; reason: string }[]; queued?: string }> {
    const client = this.ctx.client()!;
    const timeoutMs = this.ctx.timeoutMs();
    await this.removals();
    const settled = await settlePushes(client, timeoutMs);
    await checkCloudMcpAddresses(undefined, this.ctx.dir()); // M1: a server that is private here is never referred to
    const pending = client.state.ops.find((o) => o.op.kind === 'push')?.op.opId;
    const refs = settled ? read() : [];
    const record = { ...(opts.force ? { forced: true } : {}), cloudOnly: refs.map((r) => r.itemId).filter((id) => !id.startsWith('mcp:') && !isConnectionItem(id) && this.isCloudOnly(id)) };
    // Recorded from the operation's finish event (`recordOp`), whichever path finishes it.
    const done = refs.length ? await pushSecrets(client, { refs }, { ...(timeoutMs ? { timeoutMs } : {}), record }) : null;
    // A waiting server that is still registered is looked up again, with the same backoff as an unknown push.
    const waiting = readWaiting(this.ctx.dir());
    if (!settled || done?.queued || listMcpServers().some((m) => waiting.includes(mcpItemId(m.id)))) this.serial.retryLater(this.resync);
    else this.serial.settled();
    return done ?? { stored: [], refused: [], ...(settled ? {} : { queued: pending ?? 'unsettled' }) };
  }
}

/**
 * The Mac's protected store for the cloud outbox (§18.3): Settings →
 * Environment, behind the Keychain-held key. A reference resolves only while
 * the key's local revision is the one the person approved.
 */
export class MacSecretSource implements SecretSource {
  constructor(private readonly pushes: MacPushes, private readonly ctx: { dir: () => string; candidates: () => CloudCandidate[] }) {}
  async withheld(ref: SecretRef): Promise<boolean> {
    // Marked This Mac only, disconnected or removed since it was queued: it stays here.
    if (isConnectionItem(ref.itemId)) {
      this.pushes.noteRemovals();
      return !resolveConnectionRef(ref, 1, this.ctx.dir());
    }
    if (ref.itemId.startsWith('mcp:')) this.pushes.noteRemovals();
    const held = ref.itemId.startsWith('mcp:') && (await cloudMcpStaysHere(ref.itemId));
    if (held === 'address') this.pushes.hold(ref.itemId); // looked up again later
    return Boolean(held);
  }
  resolve(ref: SecretRef): PushItem | null {
    const next = (this.pushes.pushed()[ref.itemId]?.version ?? 0) + 1;
    if (ref.itemId.startsWith('mcp:')) return resolveCloudMcpRef(ref, next, this.ctx.dir());
    if (isConnectionItem(ref.itemId)) return resolveConnectionRef(ref, next, this.ctx.dir());
    const c = this.ctx.candidates().find((x) => x.id === ref.itemId);
    const value = c ? loadAppSettings().environment[c.key] : undefined;
    if (!c || !value || envRevision(c.key) !== ref.localRevision || isWithheldFromCloud(c.key, value)) return null;
    // Queued before the host took connections, or before this token was one: it goes as its connection or not at all.
    const tokens = withheldConnectionTokens(this.ctx.dir());
    if (!tokens || tokens.some((token) => value.includes(token))) return null;
    const prior = this.pushes.pushed()[c.id];
    // Shared with this Mac unless the person marked it cloud-only (S1 marked every key cloud-only; S2 asks).
    const cloudOnly = this.pushes.isCloudOnly(c.id);
    return { id: c.id, project: c.project, name: c.key, kind: 'env', version: (prior?.version ?? 0) + 1, value, cloudOnly, ...(cloudOnly ? { cloudOnlyConfirmed: true } : {}) };
  }
}
