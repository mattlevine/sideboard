import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { listMcpServers, mcpServersPath } from '../store/mcp-servers.js';
import type { CloudClient } from './client/cloud-client.js';
import { cloudHostApproved, readMacCloudState, updateMacCloudState } from './mac-state.js';
import { mcpItemId } from './mcp-item.js';

/**
 * What this Mac's `state.json` records about what it pushed to the cloud host
 * (docs/system/self-hosted-cloud.md §6.2, §23). Never a value, nor a hash of
 * one (T12k).
 */

/**
 * Why this Mac took an MCP server back out of the cloud (§23.1). Its own
 * revoke, so sharing it again pushes a newer version; `again`: the person
 * asked to share one they had removed.
 */
export type UnshareReason = 'mac-only' | 'off' | 'removed' | 'removed-by-person' | 'cannot-move' | 'disconnected' | 'moved' | 'one-sign-in' | 'again';

/**
 * `localRevision` is the exact reference recorded (an MCP push's includes its
 * one-off grant part), so the reply and the outbox event record it once.
 * MCP only: `signedIn` names the URL the host's own sign-in is for ('' none;
 * absent: recorded before §23), and `unshared` says this Mac revoked it.
 * `revoking`: the version whose removal is being signed; kept until it is.
 */
export type PushedEntry = { version: number; revision: string; localRevision?: string; cloudOnly?: boolean; signedIn?: string; unshared?: UnshareReason; revoking?: number };
export type Pushed = Record<string, PushedEntry>;

/** A URL's short name, for {@link PushedEntry.signedIn}: URLs stay in the MCP server list only. */
export const mcpUrlMark = (url: string): string => createHash('sha256').update(url).digest('hex').slice(0, 16);

export function readPushed(dir?: string): Pushed {
  return (readMacCloudState(dir).stack?.pushed ?? {}) as Pushed;
}

export function setPushed(id: string, entry: PushedEntry, dir: string): void {
  updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), pushed: { ...((s.stack?.pushed ?? {}) as Pushed), [id]: entry } } }), dir);
}

/**
 * On a host approved before servers were shared by default, a server already
 * registered then is not sent until the person has read the notice (§23.3).
 * One the host already has keeps its updates.
 */
export function uploadHeld(serverId: string, dir: string): boolean {
  const stack = readMacCloudState(dir).stack;
  if (!cloudHostApproved(dir) || stack?.mcpNoticeAt) return false;
  const entry = readPushed(dir)[mcpItemId(serverId)];
  if (entry && !entry.unshared) return false;
  let held = stack?.mcpHeld as string[] | undefined;
  if (!held) {
    held = listMcpServers().map((s) => s.id);
    // A list that reads as empty may only be unreadable just now: look again next time.
    if (held.length > 0 || !existsSync(mcpServersPath())) setHeld(dir, held);
  }
  return held.includes(serverId);
}

/** The person chose this one themselves (Share, This Mac only off): it need not wait. */
export function releaseUpload(serverId: string, dir: string): void {
  if (uploadHeld(serverId, dir)) setHeld(dir, ((readMacCloudState(dir).stack?.mcpHeld ?? []) as string[]).filter((id) => id !== serverId));
}

function setHeld(dir: string, ids: string[]): void {
  updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), mcpHeld: ids } }), dir);
}

/**
 * What the host last said about the MCP servers it holds (§23.1), by item id:
 * `off`, switched off in Settings → Cloud; `signIn`, its sign-in there stopped working.
 */
export type HostMcpState = { off: string[]; signIn: string[] };

export function readHostMcp(dir?: string): HostMcpState {
  const stack = readMacCloudState(dir).stack;
  return { off: (stack?.mcpOff ?? []) as string[], signIn: (stack?.mcpNeedsSignIn ?? []) as string[] };
}

export function setHostMcp(dir: string, next: (state: HostMcpState) => HostMcpState): void {
  updateMacCloudState((s) => {
    const { off, signIn } = next({ off: (s.stack?.mcpOff ?? []) as string[], signIn: (s.stack?.mcpNeedsSignIn ?? []) as string[] });
    return { ...s, stack: { ...(s.stack ?? {}), mcpOff: off, mcpNeedsSignIn: signIn } };
  }, dir);
}

/** MCP servers whose push is waiting for a public lookup. Ids only, kept across restarts. */
export function readWaiting(dir?: string): string[] {
  return (readMacCloudState(dir).stack?.waitingMcp ?? []) as string[];
}

export function setWaiting(dir: string, next: (ids: string[]) => string[]): void {
  updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), waitingMcp: [...new Set(next((s.stack?.waitingMcp ?? []) as string[]))] } }), dir);
}

/**
 * Items whose pushed version the person revoked, from this Mac or a phone (the
 * signed `revoke-secret` entries this device holds for this cloud host). They
 * never sync back: a new local value under the same name is not this key, and
 * goes up only by a new approval or "Share", which pushes a newer version.
 * A revoke this Mac signed to unshare an MCP server is not one of them.
 */
export function revokedPushes(client: CloudClient | null, pushed: Pushed): Set<string> {
  const out = new Set<string>();
  const host = client ? (client.hostKey ?? client.state.pinnedHostKey) : null;
  for (const e of client?.state.log ?? []) {
    const t = e.target as { secret?: unknown; version?: unknown };
    if (e.kind !== 'revoke-secret' || e.host !== host || typeof t.secret !== 'string') continue;
    const entry = pushed[t.secret];
    if (entry && !entry.unshared && Number(t.version) >= entry.version) out.add(t.secret);
  }
  return out;
}
