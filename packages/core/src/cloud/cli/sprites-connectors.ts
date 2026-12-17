import { loadAppSettings } from '../../store/app-settings.js';
import { envRevision, stampEnvRevisions } from '../../store/env-revisions.js';
import { readMacCloudState, updateMacCloudState } from '../mac-state.js';
import { CONNECTOR_KEY_NAMES, connectorItemId, connectProjectKey, type ConnectorKind, type ProjectConnector } from '../sprites/connectors.js';
import { isNotFound } from '../sprites/sprites-api.js';
import { readStackConfig } from '../stack-config.js';
import { withOrgToken, type SpritesMacDeps } from './sprites-mac.js';

/**
 * API keys as Sprites Connectors, from the Mac's approval (docs/system/self-hosted-cloud.md
 * §21.6, §21.23; SP-d). On a Sprites stack, an approved Anthropic or OpenAI key never goes to the
 * cloud host's vault: the Mac, with the person's Fly login, puts it in a `custom_api` connection
 * scoped by label (the project's, or the stack's for a key with no project), and records the
 * connection here. `deploy --workspaces` then gives each such project its labeled template, lists
 * those templates in the fork token, and hands the host the connection ids (ids only).
 *
 * A key whose value changes is rotated in place (`PUT …/custom_api/{id}`), with no deploy: the
 * gateway uses the new value on its next call.
 */

export type RecordedConnector = ProjectConnector & { key: string; revision: string };
export type ConnectKey = { project: string; key: string; value: string; revision: string };

/** project (`''`: the stack's) → its connectors, as recorded on this Mac. */
export function recordedConnectors(dir: string): Record<string, RecordedConnector[]> {
  return ((readMacCloudState(dir).stack?.sprites as { connectors?: Record<string, RecordedConnector[]> } | undefined)?.connectors ?? {}) as Record<string, RecordedConnector[]>;
}

/** Whether a key goes to a Connector on this stack (Sprites, and a key a connector kind takes). */
export function connectorKindFor(dir: string, key: string): ConnectorKind | null {
  const config = readStackConfig(dir);
  return config?.workspaces.provider === 'sprites' ? (CONNECTOR_KEY_NAMES[key] ?? null) : null;
}

/**
 * Create (or rotate) the connector for each key. `needsDeploy`: a new connector exists that the
 * host does not know yet (its id, and for a project its labeled template, reach the host by
 * `deploy --workspaces`). Throws if any connector could not be made; what was made is recorded.
 */
export async function connectSpritesKeys(dir: string, deps: SpritesMacDeps, keys: ConnectKey[], mode: 'approve' | 'rotate' = 'approve'): Promise<{ connected: string[]; rotated: string[]; needsDeploy: boolean }> {
  const config = readStackConfig(dir);
  if (!config || config.workspaces.provider !== 'sprites' || !config.sprites.org) throw new Error('This stack does not run its workspaces on Sprites.');
  // Lock is final (second review, 3): no connector is created or rotated after it, until a new deploy.
  if (spritesLockedAt(dir)) throw new Error('Your cloud was locked: no key goes to a Sprites Connector until you deploy again.');
  const wanted = keys.filter((k) => CONNECTOR_KEY_NAMES[k.key]);
  if (wanted.length === 0) return { connected: [], rotated: [], needsDeploy: false };
  return withOrgToken(deps, config, 'connect', async (admin) => {
    const connected: string[] = [];
    const rotated: string[] = [];
    const live = new Set((await admin.listConnections()).map((c) => c.id));
    for (const k of wanted) {
      const kind = CONNECTOR_KEY_NAMES[k.key]!;
      const prior = (recordedConnectors(dir)[k.project] ?? []).find((c) => c.kind === kind && live.has(c.id));
      let id: string;
      if (prior) {
        await admin.replaceConnectionCredential(prior.id, k.value);
        id = prior.id;
        rotated.push(k.key);
      } else if (mode === 'rotate') {
        // A sync only rotates a connector that is still live; it never creates one (that takes an approval).
        continue;
      } else {
        id = (await connectProjectKey(admin, { stack: config.name, project: k.project, kind, credential: k.value })).id;
        connected.push(k.key);
      }
      const entry: RecordedConnector = { kind, id, key: k.key, revision: k.revision };
      updateMacCloudState((st) => {
        const sprites = (st.stack?.sprites ?? {}) as { connectors?: Record<string, RecordedConnector[]>; needsDeploy?: boolean };
        const map = { ...(sprites.connectors ?? {}) };
        map[k.project] = [...(map[k.project] ?? []).filter((c) => c.kind !== kind), entry];
        return { ...st, stack: { ...(st.stack ?? {}), sprites: { ...sprites, connectors: map, needsDeploy: sprites.needsDeploy || !prior } } };
      }, dir);
    }
    return { connected, rotated, needsDeploy: connected.length > 0 };
  });
}

/** Recorded keys whose value changed on this Mac since it went to its connector (by env revision). */
export function changedConnectorKeys(dir: string, revisionOf: (key: string) => string | null | undefined): { project: string; key: string }[] {
  const out: { project: string; key: string }[] = [];
  for (const [project, list] of Object.entries(recordedConnectors(dir))) for (const c of list) if (revisionOf(c.key) && revisionOf(c.key) !== c.revision) out.push({ project, key: c.key });
  return out;
}

/** The keys' current values and revisions, for their connectors (read from Settings → Environment on this Mac, sent only to Sprites). */
export function connectorKeys(cands: { project: string; key: string }[]): ConnectKey[] {
  const env = loadAppSettings().environment;
  stampEnvRevisions(cands.map((c) => c.key).filter((k) => !envRevision(k)));
  return cands.filter((c) => env[c.key]).map((c) => ({ project: c.project, key: c.key, value: env[c.key]!, revision: envRevision(c.key)! }));
}

/** On a sync: each recorded key whose value changed here since it went to its connector is rotated in place (no deploy). */
export async function rotateChangedConnectors(dir: string, deps: SpritesMacDeps, candidates: { kind?: string; project: string; key: string }[]): Promise<void> {
  const changed = changedConnectorKeys(dir, envRevision);
  if (changed.length === 0) return;
  const cands = candidates.filter((c) => c.kind === 'env' && changed.some((x) => x.key === c.key && x.project === c.project));
  if (spritesLockedAt(dir)) return; // locked: nothing to rotate, and nothing to create
  await connectSpritesKeys(dir, deps, connectorKeys(cands), 'rotate');
}

const spritesLockedAt = (dir: string): number | undefined => (readMacCloudState(dir).stack?.sprites as { lockedAt?: number } | undefined)?.lockedAt;

const dropRecord = (dir: string, connectionId: string) =>
  updateMacCloudState((st) => {
    const sprites = (st.stack?.sprites ?? {}) as { connectors?: Record<string, RecordedConnector[]> };
    const map = Object.fromEntries(Object.entries(sprites.connectors ?? {}).map(([p, list]) => [p, list.filter((c) => c.id !== connectionId)]).filter(([, list]) => (list as RecordedConnector[]).length > 0));
    return { ...st, stack: { ...(st.stack ?? {}), sprites: { ...sprites, connectors: map } } };
  }, dir);

/**
 * Revoke one connector key (second review, 2): the connection is deleted with a short-lived org token (the gateway
 * then answers 404 at once, measured) and the record dropped. A connection already gone counts as done.
 */
export async function deleteConnectorKey(dir: string, deps: SpritesMacDeps, connectionId: string): Promise<void> {
  const config = readStackConfig(dir, { teardown: true }); // a revoke never depends on deploy-only settings (third review, 3)
  if (!config || config.workspaces.provider !== 'sprites' || !config.sprites.org) throw new Error('This stack does not run its workspaces on Sprites.');
  await withOrgToken(deps, config, 'revoke', async (admin) => {
    await admin.deleteConnection(connectionId).catch((err: unknown) => {
      if (!isNotFound(err)) throw err;
    });
  });
  dropRecord(dir, connectionId);
}

/** The connector keys as cloud-secret rows (Settings → Cloud), each revocable on its own. */
export function connectorSecretRows(dir: string): { id: string; key: string; project: string; version: number }[] {
  return Object.entries(recordedConnectors(dir)).flatMap(([project, list]) => list.map((c) => ({ id: connectorItemId(c.id), key: c.key, project, version: 1 })));
}

/** The connection id a cloud-secret id names, or null for a pushed secret. */
export const connectionOfItem = (secret: string): string | null => (secret.startsWith('sprites:') ? secret.slice('sprites:'.length) : null);

/**
 * A connector key revoked on another device (the phone signs `revoke-secret` for `sprites:<id>`; it has no Fly
 * login): while any connector is recorded, this Mac syncs the log on its poll, and deletes the connection of each
 * revoked key it finds. Returns the ids it deleted.
 */
export async function followConnectorRevokes(dir: string, deps: SpritesMacDeps, client: { role: unknown; hold: boolean; state: { log: { kind: string; target: unknown }[] }; sync(): Promise<unknown> } | null): Promise<string[]> {
  const recorded = new Set(Object.values(recordedConnectors(dir)).flatMap((l) => l.map((c) => c.id)));
  if (!client || recorded.size === 0) return [];
  if (client.role && !client.hold) await client.sync().catch(() => undefined);
  const log = client.state.log;
  const ids = [...new Set(log.filter((e) => e.kind === 'revoke-secret').map((e) => connectionOfItem(String((e.target as { secret?: unknown }).secret ?? ''))).filter((id): id is string => Boolean(id && recorded.has(id))))];
  for (const id of ids) await deleteConnectorKey(dir, deps, id);
  return ids;
}

/**
 * Approval and "Also in my cloud" alike (second review): on a Sprites stack, an Anthropic or OpenAI key goes to a
 * Connector, never to the host's vault. Returns the ids still to push, and a line for the person.
 */
export async function routeConnectorKeys(dir: string, deps: SpritesMacDeps, candidates: { id: string; key: string; project: string; kind?: string }[], ids: string[]): Promise<{ pushIds: string[]; note: string }> {
  const toConnector = candidates.filter((c) => ids.includes(c.id) && c.kind === 'env' && connectorKindFor(dir, c.key));
  const pushIds = ids.filter((id) => !toConnector.some((c) => c.id === id));
  if (toConnector.length === 0) return { pushIds, note: '' };
  const done = await connectSpritesKeys(dir, deps, connectorKeys(toConnector));
  const n = toConnector.length;
  return { pushIds, note: ` ${n} key${n === 1 ? '' : 's'} went to Sprites Connectors (never to the host).${done.needsDeploy ? ' Run sideboard cloud deploy --workspaces to give your cloud host the new connector.' : ''}` };
}
