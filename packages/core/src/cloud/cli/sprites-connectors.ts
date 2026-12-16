import { loadAppSettings } from '../../store/app-settings.js';
import { envRevision, stampEnvRevisions } from '../../store/env-revisions.js';
import { readMacCloudState, updateMacCloudState } from '../mac-state.js';
import { CONNECTOR_KEY_NAMES, connectProjectKey, type ConnectorKind, type ProjectConnector } from '../sprites/connectors.js';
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
export async function connectSpritesKeys(dir: string, deps: SpritesMacDeps, keys: ConnectKey[]): Promise<{ connected: string[]; rotated: string[]; needsDeploy: boolean }> {
  const config = readStackConfig(dir);
  if (!config || config.workspaces.provider !== 'sprites' || !config.sprites.org) throw new Error('This stack does not run its workspaces on Sprites.');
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
  await connectSpritesKeys(dir, deps, connectorKeys(cands));
}
