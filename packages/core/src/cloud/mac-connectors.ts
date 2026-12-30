import { onOptionalServicesChanged, OPTIONAL_SERVICE_IDS, type OptionalServiceId } from '../integrations/optional-services.js';
import { readConnectorCloudChoices, updateConnectorCloudChoices } from '../store/connector-cloud-choices.js';
import { envRevision, stampEnvRevisions } from '../store/env-revisions.js';
import { toggled } from '../store/mcp-cloud-choices.js';
import type { PushItem } from './client/client-flows.js';
import type { SecretRef } from './client/client-state.js';
import type { CloudClient } from './client/cloud-client.js';
import { CONNECTIONS_FEATURE, connectionEnvName, connectionItemId, connectionServiceOf, isConnectionItem } from './connection-item.js';
import {
  connectionCannotMove,
  connectionHeld,
  connectionsListed,
  noteConnectionsListed,
  readConnectionTokens,
  releaseConnection,
  sharedConnectionToken,
  type ConnectionTokens,
} from './connection-tokens.js';
import { unsharePushed } from './mac-mcp-unshare.js';
import type { McpShare } from './mac-mcp-share.js';
import type { MacPushes } from './mac-pushed.js';
import { readPushed, revokedPushes, setPushed, type PushedEntry, type UnshareReason } from './mac-pushed-state.js';
import { cloudHostApproved, cloudHostDeployed, readMacCloudState, updateMacCloudState } from './mac-state.js';

/**
 * Sharing the person's connected Vercel and Supabase tokens with their cloud,
 * on the owner Mac (docs/system/self-hosted-cloud.md §28), the way MCP servers
 * are shared (§23): shared unless marked This Mac only, sent as a `connector`
 * item only to a host that lists `connections`, taken back with a signed
 * revoke, and on a host approved earlier not sent before Got it.
 *
 * A reference's revision is a random id stamped at each Connect and Disconnect
 * (env-revisions.ts). Never a value, nor a hash of one (T12k).
 */

/** What a connection's card says: the states of an MCP server's row that apply to a token. */
export type ConnectionShare = Pick<McpShare, 'state' | 'reason' | 'fixed'>;
/** `rows`: connected services, empty unless the host takes connections. `notice`: not yet told they are shared. */
export type ConnectionShareView = { rows: Partial<Record<OptionalServiceId, ConnectionShare>>; notice: boolean };

export const CONNECTION_HELD = 'Waiting for Got it in Needs you.';
export const CONNECTION_REMOVED = 'You removed it from your cloud.';
export const CONNECTION_CHOICES_UNREADABLE = 'Sideboard cannot read your sharing choices, so nothing is sent.';
export const CONNECTION_WITHHELD = 'It is a GitHub, Fly or Sprites token, which never goes to the cloud.';

/** The reference for one connection, or null when it does not go or nothing changed since `pushedRevision`. */
export function connectionRef(itemId: string, dir: string, pushedRevision: string | undefined): SecretRef | null {
  const service = connectionServiceOf(itemId);
  if (!service || !sharedConnectionToken(service, dir)) return null;
  if (!envRevision(itemId)) stampEnvRevisions([itemId]);
  const revision = envRevision(itemId)!;
  return pushedRevision === revision ? null : { itemId, localRevision: revision, scope: '' };
}

/** Rebuild the item at send time; null when it no longer goes, or the token changed since the reference (stale). */
export function resolveConnectionRef(ref: SecretRef, version: number, dir: string): PushItem | null {
  const service = connectionServiceOf(ref.itemId);
  const value = service ? sharedConnectionToken(service, dir) : null;
  if (!service || !value || ref.scope !== '' || envRevision(ref.itemId) !== ref.localRevision) return null;
  return { id: ref.itemId, project: '', name: connectionEnvName(service), kind: 'connector', version, value, cloudOnly: false };
}

/** What goes with Approve: every connection not held back. */
export const connectionIdsAtApproval = (dir: string): string[] => OPTIONAL_SERVICE_IDS.filter((id) => sharedConnectionToken(id, dir)).map(connectionItemId);

/** Items to push now: every shared connection, once the host is approved. */
export const sharedConnectionIds = (dir: string): string[] => (cloudHostApproved(dir) ? connectionIdsAtApproval(dir) : []);

/**
 * Removals the person signed, on the phone or in Settings → Cloud, marked so
 * the token is not sent again. Each entry counts once, so Share stays.
 */
export function noteConnectionRemovals(client: CloudClient, dir: string): void {
  const choices = readConnectorCloudChoices();
  if (!choices) return;
  const host = client.hostKey ?? client.state.pinnedHostKey;
  const me = client.state.device?.publicKey;
  const seen = new Set(choices.seenRevokes);
  const theirs = client.state.log.flatMap((e) => {
    const { secret } = e.target as { secret?: unknown };
    const counted = e.kind === 'revoke-secret' && e.host === host && e.device !== me && !seen.has(e.id);
    const service = counted && typeof secret === 'string' ? connectionServiceOf(secret) : null;
    return service ? [{ entry: e.id, service }] : [];
  });
  const here = [...revokedPushes(client, readPushed(dir))].flatMap((id) => connectionServiceOf(id) ?? []);
  if (theirs.length === 0 && here.every((id) => choices.removed.includes(id))) return;
  updateConnectorCloudChoices((c) => ({
    ...c,
    removed: toggled(c.removed, [...here, ...theirs.map((t) => t.service)], true),
    seenRevokes: toggled(c.seenRevokes, theirs.map((t) => t.entry), true),
  }));
}

/** Why what the host holds must go; null when it may stay. */
function unshareReason(service: OptionalServiceId, tokens: ConnectionTokens, choices: { macOnly: string[]; removed: string[] }): UnshareReason | null {
  if (choices.removed.includes(service)) return 'removed-by-person';
  const token = tokens[service];
  if (!token) return 'removed';
  if (choices.macOnly.includes(service)) return 'mac-only';
  return connectionCannotMove(token) ? 'cannot-move' : null;
}

/** Every connected token the host holds, or is being sent, that may no longer be there. */
export async function unshareStaleConnections(client: CloudClient | null, dir: string): Promise<void> {
  // No host key yet: nothing was ever sent, and nothing can be signed.
  if (!client || !(client.hostKey ?? client.state.pinnedHostKey)) return;
  // Settings or choices that cannot be read say nothing: not a Disconnect.
  const tokens = readConnectionTokens();
  if (!tokens || !readConnectorCloudChoices()) return;
  noteConnectionRemovals(client, dir);
  const choices = readConnectorCloudChoices()!;
  const pushed = readPushed(dir);
  const sending = client.state.ops.flatMap((o) => (o.op.kind === 'push' ? ((o.op.payload.refs ?? []) as SecretRef[]).map((r) => r.itemId) : []));
  for (const id of new Set([...Object.keys(pushed), ...sending].filter(isConnectionItem))) {
    const service = connectionServiceOf(id);
    const entry: PushedEntry | undefined = pushed[id];
    const reason = (service ? unshareReason(service, tokens, choices) : null) ?? (entry?.revoking ? entry.unshared : null);
    if (reason) await unsharePushed(client, dir, id, reason);
  }
}

export function ackConnectionsNotice(dir: string, now = Date.now()): void {
  updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), connectionsNoticeAt: s.stack?.connectionsNoticeAt ?? now } }), dir);
}

type ShareContext = {
  client: () => CloudClient | null;
  dir: () => string;
  pushes: MacPushes;
  changed: () => void;
  /** What is left out or starred just changed: what is already copied is looked at again. */
  recopy: () => void;
};

export class MacConnectionShare {
  private unwatch: (() => void) | null = null;

  constructor(private readonly ctx: ShareContext) {}

  /** Connect and Disconnect are sent or taken back at once, while the cloud client runs. */
  watch(): void {
    this.unwatch ??= onOptionalServicesChanged(() => this.changed());
  }

  stop(): void {
    this.unwatch?.();
    this.unwatch = null;
  }

  /** What a session's `welcome` listed, noted before anything is sent or copied over it. */
  hostSaid(lists: readonly string[]): void {
    noteConnectionsListed(lists.includes(CONNECTIONS_FEATURE), this.ctx.dir());
  }

  /** Approve's sheet said what is shared, so no notice follows. Only where the host takes connections. */
  approved(): void {
    if (connectionsListed(this.ctx.dir())) ackConnectionsNotice(this.ctx.dir());
  }

  view(): ConnectionShareView {
    const dir = this.ctx.dir();
    if (!cloudHostDeployed(dir) || !connectionsListed(dir)) return { rows: {}, notice: false };
    const tokens = readConnectionTokens() ?? {};
    const pushed = readPushed(dir);
    const removed = revokedPushes(this.ctx.client(), pushed);
    const rows: ConnectionShareView['rows'] = {};
    let shareable = false;
    for (const id of OPTIONAL_SERVICE_IDS) {
      const token = tokens[id];
      if (!token) continue;
      const row = this.rowOf(id, token, pushed[connectionItemId(id)], removed.has(connectionItemId(id)));
      rows[id] = row;
      shareable ||= row.state === 'shared' || row.state === 'pending';
    }
    const told = Boolean(readMacCloudState(dir).stack?.connectionsNoticeAt);
    return { rows, notice: cloudHostApproved(dir) && !told && shareable };
  }

  private rowOf(id: OptionalServiceId, token: string, entry: PushedEntry | undefined, removedHere: boolean): ConnectionShare {
    if (connectionCannotMove(token)) return { state: 'mac-only', fixed: true, reason: CONNECTION_WITHHELD };
    const choices = readConnectorCloudChoices();
    if (!choices) return { state: 'mac-only', fixed: true, reason: CONNECTION_CHOICES_UNREADABLE };
    if (choices.macOnly.includes(id)) return { state: 'mac-only' };
    if (removedHere || choices.removed.includes(id)) return { state: 'not-shared', reason: CONNECTION_REMOVED };
    if (connectionHeld(id, this.ctx.dir())) return { state: 'pending', reason: CONNECTION_HELD };
    const current = entry && !entry.unshared && entry.revision === envRevision(connectionItemId(id));
    return { state: current ? 'shared' : 'pending' };
  }

  /** Connect or Disconnect happened, or a choice did: send or take back now. */
  changed(): void {
    this.ctx.pushes.resync();
    this.ctx.recopy();
    this.ctx.changed();
  }

  /** The This Mac only switch. On is stored before this returns; off first counts removals made elsewhere. */
  async setMacOnly(service: OptionalServiceId, macOnly: boolean): Promise<void> {
    if (!macOnly) await this.ctx.pushes.removals();
    setConnectionMacOnly(service, macOnly);
    if (!macOnly) {
      this.clearRevoked(service);
      releaseConnection(service, this.ctx.dir());
    }
    this.changed();
  }

  /** "Share": one the person removed from their cloud. */
  async share(service: OptionalServiceId): Promise<void> {
    const dir = this.ctx.dir();
    if (!cloudHostApproved(dir)) return;
    await this.ctx.pushes.removals(); // counted first, so this Share is what clears them
    updateConnectorCloudChoices((c) => ({ ...c, removed: toggled(c.removed, [service], false) }));
    this.clearRevoked(service);
    releaseConnection(service, dir);
    this.changed();
  }

  /** A removal signed for the version the host held: forget that revision, so the next push is a newer one. */
  private clearRevoked(service: OptionalServiceId): void {
    const dir = this.ctx.dir();
    const id = connectionItemId(service);
    const entry = readPushed(dir)[id];
    if (entry && revokedPushes(this.ctx.client(), readPushed(dir)).has(id)) setPushed(id, { version: entry.version, revision: '', unshared: 'again' }, dir);
  }

  /** Got it, on the notice. */
  ackNotice(): void {
    ackConnectionsNotice(this.ctx.dir());
    this.changed(); // what waited for the notice goes now
  }

  /** True once, across launches: the desktop's one notification about the default. */
  claimNotification(): boolean {
    const dir = this.ctx.dir();
    if (readMacCloudState(dir).stack?.connectionsNotifiedAt || !this.view().notice) return false;
    updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), connectionsNotifiedAt: Date.now() } }), dir);
    return true;
  }

  /** Settings → Cloud on this Mac removed an item: a connection stays out until Share. */
  removedByPerson(itemId: string): void {
    const service = connectionServiceOf(itemId);
    if (service) updateConnectorCloudChoices((c) => ({ ...c, removed: toggled(c.removed, [service], true) }));
  }
}

/** The switch with no cloud client running. On: it stops being shared at the next sync, before anything is sent. */
export function setConnectionMacOnly(service: OptionalServiceId, macOnly: boolean): void {
  updateConnectorCloudChoices((c) => ({ ...c, macOnly: toggled(c.macOnly, [service], macOnly), removed: macOnly ? c.removed : toggled(c.removed, [service], false) }));
}
