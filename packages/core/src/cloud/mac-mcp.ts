import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { cloudSignInAddresses, localMcpItemReason, localMcpUrlReason, mcpAddressVerdict, type AddressVerdict } from './mcp-address.js';
import { signInMcpServerForCloud, type ConnectMcpServerOptions } from '../integrations/mcp-server-oauth.js';
import { loadAppSettings } from '../store/app-settings.js';
import { listMcpServers, onMcpServersChanged, resolveMcpServer, type McpServerRecord } from '../store/mcp-servers.js';
import { readSecureJson, writeSecureJson } from '../store/secure-file.js';
import type { PushItem } from './client/client-flows.js';
import type { SecretRef } from './client/client-state.js';
import { mcpItemId, parseCloudMcpPolicyChange, type CloudMcpPolicyChange, type CloudMcpPolicyView, type CloudMcpServerValue, type McpGrantSecrets } from './mcp-item.js';
import { setMcpPolicy } from './client/client-flows.js';
import { policyConfirmationMatches, type PolicyConfirmation } from './mcp-policy-widen.js';
import type { CloudClient } from './client/cloud-client.js';

/**
 * "Also in my cloud" for a registered remote MCP server, on the owner Mac
 * (docs/system/self-hosted-cloud.md §6.2, S3).
 *
 * - A server signed in with OAuth gets a **second, separate sign-in** for the
 *   cloud host ({@link prepareCloudMcpGrant}). That grant is kept on this Mac
 *   only until the cloud host stores it, sealed with the desktop vault key in
 *   `~/.sideboard/cloud/mcp-cloud-grants.json`, so the outbox can hold a
 *   reference rather than a value (§18.3, T12k). Once stored, this Mac
 *   forgets it: from then on only the cloud host refreshes it.
 * - The item is `mcp:<server id>`, owned by the server's project. A later push
 *   with no new sign-in (a changed header value) carries no grant, and the
 *   cloud host keeps its own.
 * - A reference's revision is `<config>|<grant revision>`. `<config>` names
 *   everything the cloud host gets besides the grant: the project scope, URL,
 *   name, header names and the version of their values (never a value, nor a
 *   hash of one: `secretsVersion` is a random id). Any change there is a new
 *   revision to sync, and a queued reference to the old one no longer
 *   resolves ("approve again"). A pushed item is recorded with an empty grant
 *   part, so a forgotten grant does not look like a change.
 */

type PendingGrants = Record<string, { revision: string; url: string; secrets: McpGrantSecrets }>;

function grantsPath(dir: string): string {
  return join(dir, 'mcp-cloud-grants.json');
}

function readGrants(dir: string): PendingGrants {
  return readSecureJson<PendingGrants>(grantsPath(dir)) ?? {};
}

function writeGrants(dir: string, grants: PendingGrants): void {
  writeSecureJson(grantsPath(dir), grants);
}

/**
 * Cloud workspaces are behind the preview switch until S5
 * (`advanced.cloudWorkspacesPreview`, §1). With it off, no MCP server is
 * offered, signed in for, or pushed to the cloud host, and a queued reference
 * to one does not resolve.
 */
export function cloudMcpPreviewOn(): boolean {
  return loadAppSettings().advanced?.cloudWorkspacesPreview === true;
}

/** URLs a lookup answered privately; only a public answer clears one. */
const privateHere = new Set<string>();
/** URLs whose latest lookup answered with public addresses: the only ones a push carries. */
const publicHere = new Set<string>();

function noteVerdict(url: string, verdict: AddressVerdict): void {
  if (verdict === 'public') privateHere.delete(url);
  if (verdict === 'private') privateHere.add(url);
  if (verdict === 'public') publicHere.add(url);
  else publicHere.delete(url);
}

export const cloudMcpConfirmed = (url: string): boolean => publicHere.has(url);

/**
 * Remote servers this Mac can take to the cloud: none while the preview switch
 * is off, and none at a local or private address (M1, §23.4). Those are
 * reachable only from this Mac, so they are never signed in for or pushed.
 */
export function cloudMcpServers(): McpServerRecord[] {
  if (!cloudMcpPreviewOn()) return [];
  return listMcpServers().filter((s) => s.transport === 'http' && s.url && !localMcpUrlReason(s.url) && !privateHere.has(s.url));
}

/** Resolve each remote server's name, so one that is private only by DNS stays here too. Returns the names that did. */
export async function checkCloudMcpAddresses(resolve: (url: string) => Promise<AddressVerdict> = mcpAddressVerdict): Promise<string[]> {
  if (!cloudMcpPreviewOn()) return [];
  const found: string[] = [];
  await Promise.all(
    listMcpServers()
      .filter((s) => s.transport === 'http' && s.url && !localMcpUrlReason(s.url))
      .map(async (s) => {
        noteVerdict(s.url!, await resolve(s.url!));
        if (privateHere.has(s.url!)) found.push(s.name);
      }),
  );
  return found.sort();
}

/**
 * As a queued push is about to be sent: does this server stay here now? Its
 * name is resolved again, since it may answer differently than when queued.
 * A server goes only on a public answer: private and no answer both hold it.
 */
export async function cloudMcpStaysHere(itemId: string): Promise<boolean> {
  const url = listMcpServers().find((s) => mcpItemId(s.id) === itemId)?.url;
  if (!url) return false; // gone: the reference no longer resolves
  if (localMcpUrlReason(url)) return true;
  noteVerdict(url, await mcpAddressVerdict(url));
  return !publicHere.has(url);
}

/** What approval says about servers the address check kept here, and about chosen ones still waiting for a lookup. */
export function staysHereNote(privateNames: string[], waitingIds: string[] = []): string {
  const waiting = listMcpServers().filter((s) => waitingIds.includes(mcpItemId(s.id)) && !privateNames.includes(s.name)).map((s) => s.name);
  return `${privateNames.length ? ` Stays on this Mac (private address): ${privateNames.join(', ')}.` : ''}${waiting.length ? ` Not sent yet (its name did not resolve): ${waiting.join(', ')}. This Mac sends it once it does.` : ''}`;
}

/** Run the second sign-in for the cloud host and keep its grant sealed until pushed. */
export async function prepareCloudMcpGrant(serverId: string, opts: ConnectMcpServerOptions, dir: string): Promise<void> {
  if (!cloudMcpPreviewOn()) throw new Error('Cloud workspaces are a preview that is not turned on.');
  const local = 'it is at a local or private address, which only this Mac can reach';
  // Before the browser opens: nothing is signed in for a server that cannot move.
  const record = listMcpServers().find((s) => s.id === serverId);
  if (record && !cloudMcpServers().some((s) => s.id === serverId)) throw new Error(`${record.name} stays on this Mac: ${local}.`);
  if (record?.url) {
    const verdict = await mcpAddressVerdict(record.url);
    noteVerdict(record.url, verdict);
    if (verdict !== 'public') throw new Error(`${record.name} stays on this Mac: ${verdict === 'private' ? local : 'its name did not resolve, so try again'}.`);
  }
  const { url, secrets } = await signInMcpServerForCloud(serverId, opts, cloudSignInAddresses);
  const why = localMcpItemReason({ v: 1, serverId, name: record?.name ?? serverId, url, grant: secrets as McpGrantSecrets });
  if (why) throw new Error(`${record?.name ?? serverId} stays on this Mac: ${why}.`);
  writeGrants(dir, { ...readGrants(dir), [serverId]: { revision: randomBytes(8).toString('hex'), url, secrets: secrets as McpGrantSecrets } });
}

/** Does this server need a cloud sign-in before it can be pushed? */
export function needsCloudGrant(record: McpServerRecord, dir: string, alreadyPushed: boolean): boolean {
  return Boolean(record.oauth) && !alreadyPushed && !readGrants(dir)[record.id];
}

/** What the cloud host gets for this server besides the grant, as a short name (see above). */
function configRevision(record: McpServerRecord): string {
  const config = {
    scope: record.scope.kind === 'project' ? record.scope.repo : '',
    url: record.url ?? '',
    name: record.name,
    headerKeys: [...(record.headerKeys ?? [])].sort(),
    secretsVersion: record.secretsVersion ?? '',
  };
  return createHash('sha256').update(JSON.stringify(config)).digest('hex').slice(0, 16);
}

const steady = (record: McpServerRecord) => `${configRevision(record)}|`;

/** The reference for one server, or null when nothing changed since `pushedRevision`. */
export function cloudMcpRef(record: McpServerRecord, dir: string, pushedRevision: string | undefined): SecretRef | null {
  const grant = readGrants(dir)[record.id];
  const revision = grant && grant.url === record.url ? `${steady(record)}${grant.revision}` : steady(record);
  if (pushedRevision === revision) return null;
  // A server that signs in is never pushed without the cloud host's own grant the first time.
  if (record.oauth && !grant && pushedRevision === undefined) return null;
  return { itemId: mcpItemId(record.id), localRevision: revision, scope: record.scope.kind === 'project' ? record.scope.repo : '' };
}

/** The revision a stored push is recorded under (the grant part dropped, since the Mac forgets it). */
export function steadyMcpRevision(localRevision: string): string {
  return `${localRevision.split('|')[0] ?? ''}|`;
}

/** Rebuild the item at send time; null when the server or its grant changed since the reference (stale). */
export function resolveCloudMcpRef(ref: SecretRef, version: number, dir: string): PushItem | null {
  const serverId = ref.itemId.replace(/^mcp:/, '');
  const record = cloudMcpServers().find((s) => s.id === serverId);
  if (!record) return null;
  const [config, grantRevision] = ref.localRevision.split('|');
  // The scope, URL, name or header values changed since this reference: it is stale, never sent as the new config.
  if (configRevision(record) !== config) return null;
  if (ref.scope !== (record.scope.kind === 'project' ? record.scope.repo : '')) return null;
  const grant = grantRevision ? readGrants(dir)[serverId] : undefined;
  if (grantRevision && (!grant || grant.revision !== grantRevision || grant.url !== record.url)) return null;
  const headers = resolveMcpServer(record).headers;
  const value: CloudMcpServerValue = {
    v: 1,
    serverId,
    name: record.name,
    url: record.url!,
    ...(headers && Object.keys(headers).length ? { headers } : {}),
    ...(grant ? { grant: grant.secrets } : {}),
  };
  return {
    id: ref.itemId,
    project: record.scope.kind === 'project' ? record.scope.repo : '',
    name: record.name,
    kind: 'mcp',
    version,
    value: JSON.stringify(value),
    cloudOnly: true,
  };
}

/** The cloud host stored this push: forget the grant it carried (only that revision). */
export function forgetCloudMcpGrant(ref: SecretRef, dir: string): void {
  const serverId = ref.itemId.replace(/^mcp:/, '');
  const grantRevision = ref.localRevision.split('|')[1];
  const grants = readGrants(dir);
  if (!grantRevision || grants[serverId]?.revision !== grantRevision) return;
  delete grants[serverId];
  writeGrants(dir, grants);
}

/**
 * While connected, a change to a registered server (its scope, URL, name or
 * header values) is synced at once, not only at the next start or reconnect:
 * a re-scoped server must stop reaching its old project in the cloud (#600
 * review). Debounced, so an edit that writes the list twice pushes once.
 */
export function watchCloudMcpServers(sync: () => void, debounceMs = 300): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const off = onMcpServersChanged(() => {
    if (!cloudMcpPreviewOn()) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      sync();
    }, debounceMs);
    timer.unref?.();
  });
  return () => {
    if (timer) clearTimeout(timer);
    off();
  };
}

/** Settings → Cloud: the broker's policy and the tools each server last listed, from the host's status. Null with the preview off or no session. */
export async function readCloudMcpPolicy(client: CloudClient | null): Promise<CloudMcpPolicyView | null> {
  if (!cloudMcpPreviewOn() || !client?.role) return null;
  const status = await client.request({ type: 'status' }, ['status']);
  return (status.mcp as CloudMcpPolicyView | undefined) ?? null;
}

/** What Settings → Cloud shows when a change was reviewed against a policy that has moved since. */
export const POLICY_CHANGED = 'Policy changed, review again.';

/**
 * Settings → Cloud: one policy change, as an operation with a receipt
 * (`setMcpPolicy`). Checked here, in the main process, not in the renderer
 * (third review of #600): this reads the host's current policy, computes what
 * the change would newly allow, and sends it only when `confirmed` names
 * exactly that list against exactly that policy version. The operation
 * carries the version as its `base`, so the host refuses it if the policy
 * moved before it landed.
 */
export async function changeCloudMcpPolicy(
  client: CloudClient | null,
  change: CloudMcpPolicyChange,
  confirmed?: PolicyConfirmation | null,
): Promise<{ ok: boolean; message: string; review?: true }> {
  if (!cloudMcpPreviewOn()) return { ok: false, message: 'Cloud workspaces are a preview that is not turned on.' };
  if (!client?.role) return { ok: false, message: 'Your cloud host is not connected.' };
  const parsed = parseCloudMcpPolicyChange(change);
  if (!parsed || parsed.base !== undefined) return { ok: false, message: 'That change is not valid.' };
  const view = await readCloudMcpPolicy(client).catch(() => null);
  if (!view) return { ok: false, message: 'Your cloud host did not answer. Try again.' };
  if (!policyConfirmationMatches(view, parsed, confirmed)) return { ok: false, message: POLICY_CHANGED, review: true };
  const done = await setMcpPolicy(client, { ...parsed, base: view.version });
  if (done.view === 'applied') return { ok: true, message: 'Saved.' };
  if (done.view === 'queued') return { ok: false, message: 'Not sent yet; it goes when your cloud host is back.' };
  if (done.reason === 'policy changed, review again') return { ok: false, message: POLICY_CHANGED, review: true };
  return { ok: false, message: `Your cloud host refused it (${done.reason ?? done.view}).` };
}
