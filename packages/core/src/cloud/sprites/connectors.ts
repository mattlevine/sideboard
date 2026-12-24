import { GATEWAY_ROUTE } from '../workspace/gateway-route.js';
import { projectLabel, stackLabel } from './naming.js';
import type { Connection, CustomApiConnection, SpritesApi } from './sprites-api.js';

/**
 * API keys as Sprites Connectors (docs/system/self-hosted-cloud.md §21.6, S4 on
 * Sprites). The key never enters a workspace: the Mac, with the person's org
 * login, puts it in a `custom_api` connection whose access policy is the
 * project's label (`projectLabel`), which only Sprites forked from the
 * project's template carry (provision.ts ensureProjectTemplate), so only that
 * project's Sprites reach it. A launch
 * gets the gateway's address (through `sbgw`, 127.10.0.2) and a placeholder;
 * the raw value is withheld from the launch env.
 *
 * The gateway **injects** its one credential on every request a permitted
 * Sprite sends through the connection, and strips `Authorization` and
 * `Cookie` (measured): the placeholder is never a capability, and S4 check 7
 * becomes "the real value is in no field but the configured one".
 */

export type ConnectorKind = 'anthropic' | 'openai';

export const CONNECTOR_KINDS: Record<ConnectorKind, { baseApiUrl: string; auth: CustomApiConnection['auth']; env: { base: string; key: string; alias?: string }; basePath: string }> = {
  anthropic: { baseApiUrl: 'https://api.anthropic.com', auth: { method: 'custom_header', header: 'x-api-key' }, env: { base: 'ANTHROPIC_BASE_URL', key: 'ANTHROPIC_API_KEY' }, basePath: '' },
  openai: { baseApiUrl: 'https://api.openai.com', auth: { method: 'header', prefix: 'Bearer' }, env: { base: 'OPENAI_BASE_URL', key: 'OPENAI_API_KEY', alias: 'CODEX_API_KEY' }, basePath: '/v1' },
};

/** What the harness holds where the key used to be. Never a credential: the gateway overwrites whatever is sent. */
export const CONNECTOR_PLACEHOLDER = 'sbx_connector_placeholder';

export type ProjectConnector = { kind: ConnectorKind; id: string; key?: string };

/** Where a connector's gateway address begins, and ends for this kind. */
const routeBase = `http://${GATEWAY_ROUTE.host}/v1/gateway/custom_api/`;

/**
 * Is this exactly an address {@link connectorLaunchEnv} writes? A base URL can
 * also be a project's own value, which may carry a credential.
 */
export function isConnectorRoute(kind: ConnectorKind, url: string): boolean {
  const { basePath } = CONNECTOR_KINDS[kind];
  return url.startsWith(routeBase) && url.endsWith(basePath) && /^[A-Za-z0-9_-]{1,64}$/.test(url.slice(routeBase.length, url.length - basePath.length));
}

/** A connector key as a revocable item: one connection, one id (a re-approved key is a new connection, never hidden by an old revoke). */
export const connectorItemId = (connectionId: string): string => `sprites:${connectionId}`;

export async function connectProjectKey(admin: SpritesApi, o: { stack: string; project: string; kind: ConnectorKind; credential: string; baseApiUrl?: string }): Promise<Connection> {
  const k = CONNECTOR_KINDS[o.kind];
  return admin.createCustomApiConnection({
    name: `sideboard ${o.stack} ${o.kind}`,
    baseApiUrl: o.baseApiUrl ?? k.baseApiUrl,
    credential: o.credential,
    auth: k.auth,
    // Labels, never a name prefix: a prefix would cover the project's workspace names, and the host's fork token could then create none (measured).
    // A key with no project (`''`) is the stack's: every workspace carries the stack's label (SP-d).
    accessPolicy: { spriteLabels: [o.project ? projectLabel(o.stack, o.project) : stackLabel(o.stack)] },
  });
}

/**
 * The launch env for a project's connectors, and what it withholds: for each
 * kind, the gateway address replaces the vendor's, and the key is the
 * placeholder. `gateway` is what `sbgw` may forward (WorkspaceBoot.gateway).
 */
export function connectorLaunchEnv(connectors: ProjectConnector[]): { env: Record<string, string>; withhold: string[]; gateway: string[] } {
  const env: Record<string, string> = {};
  const withhold: string[] = [];
  const gateway: string[] = [];
  for (const c of connectors) {
    const k = CONNECTOR_KINDS[c.kind];
    if (!k || !/^[A-Za-z0-9_-]{1,64}$/.test(c.id)) continue;
    env[k.env.base] = `${routeBase}${c.id}${k.basePath}`;
    // `alias`: the name another harness reads the same key from (Codex). The raw value is withheld under both.
    for (const name of [k.env.key, ...(k.env.alias ? [k.env.alias] : [])]) {
      env[name] = CONNECTOR_PLACEHOLDER;
      withhold.push(name);
    }
    gateway.push(`custom_api/${c.id}`);
  }
  return { env, withhold, gateway };
}

/** A launch env with the project's connectors applied: raw keys for those kinds never reach the workspace. */
export function applyConnectors(released: { env: Record<string, string>; released: string[] }, connectors: ProjectConnector[]): { env: Record<string, string>; released: string[] } {
  const c = connectorLaunchEnv(connectors);
  const env = { ...released.env };
  for (const name of c.withhold) delete env[name];
  Object.assign(env, c.env);
  return { env, released: [...new Set([...released.released.filter((n) => !c.withhold.includes(n)), ...Object.keys(c.env)])] };
}

/** The connectors a project's launches use: its own, then the stack's (`''`) for any kind it has none of. */
export function connectorsFor(map: Record<string, ProjectConnector[]>, project: string): ProjectConnector[] {
  const own = map[project] ?? [];
  const shared = project ? (map[''] ?? []).filter((c) => !own.some((o) => o.kind === c.kind)) : [];
  return [...own, ...shared];
}

/** The env var name each connector kind takes the key from (Settings → Environment). */
export const CONNECTOR_KEY_NAMES: Record<string, ConnectorKind> = { ANTHROPIC_API_KEY: 'anthropic', OPENAI_API_KEY: 'openai' };

/** Lock and `destroy`, from the Mac: every connection scoped under this stack, deleted. Returns the ids that failed. */
export async function deleteStackConnectors(admin: SpritesApi, stack: string): Promise<{ deleted: string[]; failed: string[] }> {
  const mine = (await admin.listConnections()).filter((c) => c.name.startsWith(`sideboard ${stack} `) || (c.accessPolicy.spriteLabels ?? []).some((l) => isStackLabel(stack, l)));
  const deleted: string[] = [];
  const failed: string[] = [];
  for (const c of mine) await admin.deleteConnection(c.id).then(() => deleted.push(c.id), () => failed.push(c.id));
  return { deleted, failed };
}

/**
 * This stack's own labels, exactly: `<stack>-all`, or `<stack>-p-` and an 8-character project id (naming.ts).
 * A prefix match would also take another stack's (stack `foo` would catch `foo-p`'s `foo-p-all`).
 */
export function isStackLabel(stack: string, label: string): boolean {
  return label === stackLabel(stack) || new RegExp(`^${stack.replace(/[^a-z0-9]/g, (c) => `\\${c}`)}-p-[a-z2-7]{8}$`).test(label);
}
