import { join } from 'node:path';
import type { CloudHost } from '../host/cloud-host.js';
import { WorkspacePoolManager, type PoolConfig, type PoolLimits } from '../host/host-pool.js';
import type { HostWorkspaces } from '../host/host-workspaces.js';
import { connectAutomationRuns } from '../host/host-automation-path.js';
import { startAutomations } from '../host/host-automation-run.js';
import type { AutomationUpstream } from '../host/automation-inject.js';
import { DEFAULT_AUTOMATION_MONTHLY_CENTS } from '../host/pool-automation.js';
import { DEFAULT_MAX_RUNNING, MAX_RUNNING_CEILING } from '../pool-limits.js';
import { ROUTER_PORT } from '../workspace/wire.js';
import { ChangeWatcher } from './changefeed.js';
import { applyConnectors, connectorItemId, connectorLaunchEnv, connectorsFor, type ConnectorKind, type ProjectConnector } from './connectors.js';
import { assertStackName, automationTemplateName, hostLinkAddress, templateName } from './naming.js';
import { pinHooks } from './pin-hooks.js';
import type { SpritesApi } from './sprites-api.js';
import { SpritesHttp } from './sprites-http.js';
import { SpritesMetaStore } from './sprites-meta.js';
import { SpritesWorkspaceApi } from './sprites-workspaces.js';

/**
 * The cloud host's Sprites side (docs/system/self-hosted-cloud.md §21.3,
 * §21.24), started by `serve --cloud` when `deploy` set:
 *
 *   SIDEBOARD_CLOUD_SPRITES_HOST_TOKEN  the host token (`<stack>-ws-`), in the host Sprite's root-only env file
 *   SIDEBOARD_CLOUD_SPRITES_FORK_TOKEN  the fork token (the release template only)
 *   SIDEBOARD_CLOUD_SPRITES_USAGE_TOKEN the usage token (`usage.read`): the dollar budget
 *   SIDEBOARD_CLOUD_SPRITES             JSON, no secrets: stack, release, templateCheckpoint, projectTemplates
 *                                       (project → {name, checkpoint}: its labeled template, §21.6),
 *                                       limits, and
 *                                       connectors: project → [{kind, id}] (ids only; the keys stay at the gateway)
 *
 * The pool is the same one Machines use, over SpritesWorkspaceApi, with rows
 * bound to per-boot keys. The router listens on 8791, the host Sprite's `link`
 * service: workspaces reach it at `link--<stack>-host--default.sprite.internal`
 * through the stack's one grant, and nothing else can (§21.24). There is no
 * public route.
 */

export const SPRITES_SECRET_ENV = ['SIDEBOARD_CLOUD_SPRITES_HOST_TOKEN', 'SIDEBOARD_CLOUD_SPRITES_FORK_TOKEN', 'SIDEBOARD_CLOUD_SPRITES_USAGE_TOKEN'] as const;
/** The automations' token, when `deploy` set one up (cloud-automations-sandbox.md). A secret like the three above. */
export const AUTOMATION_SECRET_ENV = 'SIDEBOARD_CLOUD_SPRITES_AUTOMATION_TOKEN';

export type SpritesEnv = { stack: string; release: string; templateCheckpoint: string; connectors: Record<string, ProjectConnector[]>; projectTemplates: Record<string, { name: string; checkpoint: string }>; config: PoolConfig; limits: PoolLimits; automations?: AutomationsEnv };

/** Cloud automations: their template and their own budget; absent until `deploy` built them. */
export type AutomationsEnv = { template: string; checkpoint: string; maxMonthlyCents: number; maxSpriteCents?: number };

export function parseSpritesEnv(raw: string | undefined): SpritesEnv | null {
  if (!raw?.trim()) return null;
  const v = JSON.parse(raw) as Record<string, unknown> & { limits?: Partial<PoolLimits> };
  const str = (x: unknown) => (typeof x === 'string' && x.trim() ? x.trim() : null);
  const int = (x: unknown, min: number, max: number) => (typeof x === 'number' && Number.isInteger(x) && x >= min && x <= max ? x : null);
  const stack = str(v.stack);
  const release = str(v.release);
  const templateCheckpoint = str(v.templateCheckpoint);
  if (!stack || !release || !templateCheckpoint) throw new Error('SIDEBOARD_CLOUD_SPRITES needs stack, release and templateCheckpoint');
  assertStackName(stack);
  const l = v.limits ?? {};
  const connectors: Record<string, ProjectConnector[]> = {};
  for (const [project, list] of Object.entries((v.connectors ?? {}) as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    connectors[project] = list
      .filter((c): c is ProjectConnector => !!c && typeof c === 'object' && ['anthropic', 'openai'].includes((c as { kind?: string }).kind as ConnectorKind) && /^[A-Za-z0-9_-]{1,64}$/.test(String((c as { id?: string }).id)))
      .map((c) => ({ kind: c.kind, id: c.id, ...(typeof c.key === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(c.key) ? { key: c.key } : {}) }));
  }
  // project → its labeled template (§21.6): names only under this release's template, checkpoints as `deploy` recorded them.
  const projectTemplates: SpritesEnv['projectTemplates'] = {};
  for (const [project, t] of Object.entries((v.projectTemplates ?? {}) as Record<string, { name?: unknown; checkpoint?: unknown }>)) {
    if (typeof t?.name === 'string' && t.name.startsWith(`${templateName(stack, release)}-`) && typeof t.checkpoint === 'string' && t.checkpoint) projectTemplates[project] = { name: t.name, checkpoint: t.checkpoint };
  }
  const a = (v.automations ?? null) as { template?: unknown; checkpoint?: unknown; maxMonthlyCents?: unknown; maxSpriteCents?: unknown } | null;
  const automations: AutomationsEnv | null =
    a && str(a.template) === automationTemplateName(stack, release) && str(a.checkpoint)
      ? {
          template: automationTemplateName(stack, release),
          checkpoint: str(a.checkpoint)!,
          maxMonthlyCents: int(a.maxMonthlyCents, 100, 10_000_000) ?? DEFAULT_AUTOMATION_MONTHLY_CENTS,
          ...(int(a.maxSpriteCents, 100, 10_000_000) !== null ? { maxSpriteCents: int(a.maxSpriteCents, 100, 10_000_000)! } : {}),
        }
      : null;
  return {
    stack,
    ...(automations ? { automations } : {}),
    connectors,
    projectTemplates,
    release,
    templateCheckpoint,
    config: {
      stack,
      app: stack,
      region: 'iad',
      image: templateName(stack, release),
      size: 'large',
      volumeGb: 100,
      // An open link keeps a workspace awake (§21.24), so the pool, not the platform, stops an idle one: as soon as its hold would have lapsed.
      idleStopMs: int(v.idleStopMs, 60_000, 24 * 3_600_000) ?? 6 * 60_000,
      hostAddress: hostLinkAddress(stack),
      hostPort: ROUTER_PORT,
      preview: true,
      channelKeys: true,
      // The gateway list per project, the stack-wide keys included (connectorsFor); `''` covers a project with none of its own.
      connectors: Object.fromEntries([...new Set([...Object.keys(connectors), ''])].map((p) => [p, connectorLaunchEnv(connectorsFor(connectors, p)).gateway])),
    },
    limits: {
      maxRunning: int(l.maxRunning, 1, MAX_RUNNING_CEILING.sprites) ?? DEFAULT_MAX_RUNNING,
      maxMachines: int(l.maxMachines, 1, 50) ?? 10,
      sizes: ['large'],
      maxMachineHours: int(l.maxMachineHours, 1, 5000) ?? 300,
      maxCreatesPerHour: int(l.maxCreatesPerHour, 1, 60) ?? 6,
      maxMonthlyCents: int(l.maxMonthlyCents, 100, 10_000_000) ?? 3000,
      // None from a Mac that predates it: then only the cap Fly enforces, which the Mac sets (§21.9).
      ...(int(l.maxWorkspaceCents, 100, 10_000_000) !== null ? { maxWorkspaceCents: int(l.maxWorkspaceCents, 100, 10_000_000)! } : {}),
    },
  };
}

export type SpritesServe = { pool: WorkspacePoolManager; watcher: ChangeWatcher };

/** A peer that has not finished TLS this long after connecting is dropped: an open connection keeps its Sprite awake (§21.24). */
export const LINK_HANDSHAKE_TIMEOUT_MS = 10_000;

export function startSpritesPool(
  host: CloudHost,
  workspaces: HostWorkspaces,
  env: SpritesEnv,
  tokens: { host: string; fork: string; usage?: string; automation?: string },
  log: (line: string) => void,
  opts: {
    api?: (token: string) => SpritesApi;
    routerPort?: number;
    routerHost?: string;
    /** Tests: fake vendors, a temp home folder, quick polls. */
    automations?: { vendors?: AutomationUpstream; checkHome?: (home: string) => void; pollMs?: number; responder?: import('../host/host-automation-respond.js').ResponderSeams };
  } = {},
): SpritesServe {
  const api = opts.api ?? ((t: string) => new SpritesHttp(t));
  const hooks = pinHooks({ machines: host.machines, router: host.router, audit: (event, data) => host.audit(event, data) });
  const hostApi = api(tokens.host);
  const forkApi = api(tokens.fork);
  const usageApi = tokens.usage ? api(tokens.usage) : undefined;
  const compute = new SpritesWorkspaceApi({
    stack: env.stack,
    release: env.release,
    templateCheckpoint: env.templateCheckpoint,
    projectTemplates: env.projectTemplates,
    host: hostApi,
    fork: forkApi,
    ...(usageApi ? { usage: usageApi } : {}),
    meta: new SpritesMetaStore(join(host.store.dir, 'sprites')),
    hooks,
    // Preview (§1, §7): every launch carries raw credentials, so every workspace is tainted.
    tainted: () => true,
  });
  installSpritesConnectors(host, env.connectors);
  // Stops the host did not make (idle, a spend limit, the self-stop, a suspend) forget the pin too (§21.3).
  const watcher = new ChangeWatcher({ api: hostApi, stack: env.stack, onStopped: (sprite, status) => hooks.onInvalidate(sprite, null, `changefeed ${status}`) });
  const sync = () => void watcher.sync().catch(() => {});
  sync();
  setInterval(sync, 60_000).unref?.();
  host.spritesStack = true;
  const pool = new WorkspacePoolManager(host, workspaces, compute, env.config, env.limits);
  pool.start();
  // Beside the pool, not in it: its own token, Sprites and budget. Nothing starts unless the host lists the feature.
  if (env.automations && tokens.automation) {
    const { vendors, responder, ...test } = opts.automations ?? {};
    const runner = startAutomations(host, { stack: env.stack, ...env.automations, ...test, api: api(tokens.automation), fork: forkApi, ...(usageApi ? { usage: usageApi } : {}) });
    if (runner) connectAutomationRuns(host, { runner, stack: env.stack, link: { host: hostLinkAddress(env.stack), port: ROUTER_PORT }, ...(vendors ? { upstream: vendors } : {}), ...(responder ? { responder } : {}) });
  }
  // The `link` service's endpoint (§21.24): the grant decides who may connect; the per-boot key decides who a peer is.
  void host.router.listen({ port: opts.routerPort ?? ROUTER_PORT, host: opts.routerHost ?? '::', handshakeTimeoutMs: LINK_HANDSHAKE_TIMEOUT_MS }).then(
    ({ port }) => log(`workspace link on :${port} (${hostLinkAddress(env.stack)})`),
    (err: unknown) => log(`workspace router did not start: ${err instanceof Error ? err.message : String(err)}`),
  );
  return { pool, watcher };
}

/**
 * API keys as Connectors on the host (§21.6, §21.23): each connector key is a revocable item
 * (`sprites:<connection id>`, listed in `status`), and every launch of a project gets its connectors'
 * gateway address and placeholder in place of the raw key. A key revoked from any device is withheld
 * from every later launch; its project's running launches end (host-effects.ts), Mac online or not.
 */
export function installSpritesConnectors(host: CloudHost, connectors: Record<string, ProjectConnector[]>): void {
  host.connectorItems = Object.entries(connectors).flatMap(([project, list]) => list.map((c) => ({ id: connectorItemId(c.id), name: c.key ?? `${c.kind} key`, project })));
  const release = host.launchEnvProvider;
  if (!release) return;
  host.launchEnvProvider = async (machine, req, launchId) => {
    const r = await release(machine, req, launchId);
    if ('refused' in r) return r;
    const revoked = new Set(host.state.revoked);
    const list = connectorsFor(connectors, machine.project).filter((c) => !revoked.has(`${connectorItemId(c.id)}@1`));
    return list.length ? { ...r, ...applyConnectors(r, list) } : r;
  };
}
