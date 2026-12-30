import { existsSync, readFileSync } from 'node:fs';
import { readMcpCloudChoices, toggled, updateMcpCloudChoices } from '../store/mcp-cloud-choices.js';
import { listMcpServers, mcpServersPath, type McpServerRecord } from '../store/mcp-servers.js';
import { revokeSecret } from './client/client-flows.js';
import type { SecretRef } from './client/client-state.js';
import type { CloudClient } from './client/cloud-client.js';
import { localMcpUrlReason } from './mcp-address.js';
import { configRevision, dropCloudMcpGrant, mcpFoundPrivate, mcpLeftOutReason, pendingCloudGrantIds } from './mac-mcp.js';
import { mcpUrlMark, readPushed, readWaiting, revokedPushes, setPushed, setWaiting, type PushedEntry, type UnshareReason } from './mac-pushed-state.js';
import { mcpItemId } from './mcp-item.js';

/**
 * Taking an MCP server back out of the cloud (docs/system/self-hosted-cloud.md
 * §23.1): it leaves this Mac's outbox, and the host's copy is revoked with a
 * signed `revoke-secret` entry, which reaches the host through the relay even
 * while the host is off and ends the host's sign-in. A connected token leaves
 * the same way ({@link unsharePushed}, mac-connectors.ts).
 */

/** Why what the host holds (`entry`) must go, going by the server as it is now; null when it may stay. */
export function unshareReason(record: McpServerRecord | undefined, entry: PushedEntry | undefined): UnshareReason | null {
  if (!record) return 'removed';
  if (!record.enabled) return 'off';
  if (record.macOnly) return 'mac-only';
  if (record.transport !== 'http' || !record.url || localMcpUrlReason(record.url) || mcpLeftOutReason(record)) return 'cannot-move';
  if (!entry || entry.unshared) return null;
  // A private answer alone may be this network (a VPN): only an edit to such an address takes the old one back.
  if (mcpFoundPrivate(record.url) && entry.revision !== `${configRevision(record)}|`) return 'cannot-move';
  if (!entry.signedIn) return null;
  if (entry.signedIn !== mcpUrlMark(record.url)) return 'moved';
  return record.oauth ? null : 'disconnected';
}

/**
 * Removals the person signed, from the log this Mac holds, marked so nothing
 * sends those servers again (§23.1). From another device (the phone): each
 * entry is counted once, so Share stays. One an older build added again
 * afterwards (its record has no `signedIn`, and a newer version) is not
 * removed. This Mac's own entries are its
 * unsharing, except one for a record it never marked unshared: that was
 * Settings → Cloud, here.
 */
export function noteRemovals(client: CloudClient, dir: string): void {
  const host = client.hostKey ?? client.state.pinnedHostKey;
  const me = client.state.device?.publicKey;
  const seen = new Set(readMcpCloudChoices()?.seenRevokes);
  const pushed = readPushed(dir);
  const found = client.state.log.flatMap((e) => {
    const { secret, version } = e.target as { secret?: unknown; version?: unknown };
    const theirs = e.kind === 'revoke-secret' && e.host === host && e.device !== me && !seen.has(e.id);
    if (!theirs || typeof secret !== 'string' || !secret.startsWith('mcp:')) return [];
    const entry = pushed[secret];
    const addedSince = Boolean(entry && !entry.unshared && entry.signedIn === undefined && entry.version > Number(version));
    return [{ entry: e.id, server: addedSince ? null : secret.slice(4) }];
  });
  const here = [...revokedPushes(client, pushed)].filter((id) => id.startsWith('mcp:')).map((id) => id.slice(4));
  const choices = readMcpCloudChoices();
  if (!choices || (found.length === 0 && here.every((id) => choices.removed.includes(id)))) return;
  updateMcpCloudChoices((c) => ({ ...c, removed: toggled(c.removed, [...here, ...found.flatMap((f) => f.server ?? [])], true), seenRevokes: toggled(c.seenRevokes, found.map((f) => f.entry), true) }));
}

/** A list that cannot be read must not look like every server was removed. */
function serversReadable(): boolean {
  if (!existsSync(mcpServersPath()) || !readMcpCloudChoices()) return false;
  try {
    return Array.isArray((JSON.parse(readFileSync(mcpServersPath(), 'utf8')) as { servers?: unknown }).servers);
  } catch {
    return false;
  }
}

const refsOf = (payload: Record<string, unknown>) => (payload.refs ?? []) as SecretRef[];

/** Take one server, or connected token, out of the outbox and the host. Safe to repeat. */
export async function unsharePushed(client: CloudClient, dir: string, id: string, reason: UnshareReason): Promise<void> {
  let inFlight = false;
  for (const item of [...client.state.ops]) {
    if (item.op.kind !== 'push' || !refsOf(item.op.payload).some((r) => r.itemId === id)) continue;
    // Already sent: its opId keeps its payload until the host answers. It is never sent again with this server.
    if (item.transmitted) inFlight = true;
    else {
      const refs = refsOf(item.op.payload).filter((r) => r.itemId !== id);
      item.op.payload = { ...item.op.payload, refs };
      if (refs.length === 0) client.state.ops = client.state.ops.filter((o) => o !== item);
      client.save();
    }
  }
  if (reason !== 'moved') await dropCloudMcpGrant(id.replace(/^mcp:/, ''), dir);
  if (readWaiting(dir).includes(id)) setWaiting(dir, (ids) => ids.filter((x) => x !== id));
  const entry = readPushed(dir)[id];
  // `revoking` outlives a stop between the mark and the signature, so it is signed again.
  // The person's own removal of what the host holds is already signed: note it gone, sign nothing.
  const signed = revokedPushes(client, readPushed(dir)).has(id);
  const held = !entry || signed ? 0 : entry.unshared ? (entry.revoking ?? 0) : entry.version;
  if (!held && !inFlight && !signed) return;
  const next = inFlight ? (entry?.version ?? 0) + 1 : 0;
  const gone = { version: Math.max(entry?.version ?? 0, next), revision: '', signedIn: '', unshared: reason };
  // Marked before it is signed: nothing may read this Mac's own removal as the person's.
  setPushed(id, { ...gone, revoking: Math.max(held, next) }, dir);
  for (const version of [held, next]) if (version) await revokeSecret(client, id, version, { hostTimeoutMs: 3000 });
  setPushed(id, gone, dir);
}

/** Every server the host holds, or is being sent, that may no longer be there. */
export async function unshareStaleMcp(client: CloudClient | null, dir: string): Promise<void> {
  // No host key yet: nothing was ever sent, and nothing can be signed.
  if (!client || !(client.hostKey ?? client.state.pinnedHostKey) || !serversReadable()) return;
  noteRemovals(client, dir);
  const removed = new Set(readMcpCloudChoices()?.removed);
  const pushed = readPushed(dir);
  const sending = client.state.ops.flatMap((o) => (o.op.kind === 'push' ? refsOf(o.op.payload).map((r) => r.itemId) : []));
  const servers = new Map(listMcpServers().map((s) => [mcpItemId(s.id), s]));
  for (const id of new Set([...Object.keys(pushed), ...sending, ...readWaiting(dir), ...pendingCloudGrantIds(dir)])) {
    if (!id.startsWith('mcp:')) continue;
    const record = servers.get(id);
    const entry = pushed[id];
    const theirs = record && removed.has(record.id) ? 'removed-by-person' : null;
    const reason = theirs ?? unshareReason(record, entry) ?? (entry?.revoking ? entry.unshared : null);
    if (reason) await unsharePushed(client, dir, id, reason);
    // Recorded before §23: a server that signs in was pushed with a sign-in, so a later Disconnect is seen.
    else if (entry && !entry.unshared && entry.signedIn === undefined && record?.oauth) setPushed(id, { ...entry, signedIn: mcpUrlMark(record.url!) }, dir);
  }
}
