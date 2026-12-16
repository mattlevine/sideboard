import { join } from 'node:path';
import type { CloudHost } from '../host/cloud-host.js';
import { WorkspacePoolManager, type PoolConfig, type PoolLimits } from '../host/host-pool.js';
import type { HostWorkspaces } from '../host/host-workspaces.js';
import { PublicRoute, PUBLIC_ROUTE_PATH } from '../host/public-route.js';
import { ROUTER_PORT } from '../workspace/wire.js';
import { assertStackName, templateName } from './naming.js';
import { pinHooks } from './pin-hooks.js';
import type { SpritesApi } from './sprites-api.js';
import { SpritesHttp } from './sprites-http.js';
import { SpritesMetaStore } from './sprites-meta.js';
import { SpritesWorkspaceApi } from './sprites-workspaces.js';

/**
 * The cloud host's Sprites side (docs/system/self-hosted-cloud.md §21.3,
 * §21.4), started by `serve --cloud` when `deploy` set:
 *
 *   SIDEBOARD_CLOUD_SPRITES_HOST_TOKEN  the host token (`<stack>-ws-w-`), a Fly secret on the host app only
 *   SIDEBOARD_CLOUD_SPRITES_FORK_TOKEN  the fork token (the release template only)
 *   SIDEBOARD_CLOUD_SPRITES             JSON, no secrets: stack, release, templateCheckpoint,
 *                                       hostUrl (`wss://<stack>-host.fly.dev/v1/ws`), limits
 *
 * The pool is the same one Machines use, over SpritesWorkspaceApi, with rows
 * bound to per-boot keys. The router keeps its TLS listener (loopback only
 * here) and the public route hands it the streams from the outer WebSocket.
 */

export const SPRITES_SECRET_ENV = ['SIDEBOARD_CLOUD_SPRITES_HOST_TOKEN', 'SIDEBOARD_CLOUD_SPRITES_FORK_TOKEN'] as const;

export type SpritesEnv = { stack: string; release: string; templateCheckpoint: string; hostUrl: string; routePort: number; config: PoolConfig; limits: PoolLimits };

export function parseSpritesEnv(raw: string | undefined): SpritesEnv | null {
  if (!raw?.trim()) return null;
  const v = JSON.parse(raw) as Record<string, unknown> & { limits?: Partial<PoolLimits> };
  const str = (x: unknown) => (typeof x === 'string' && x.trim() ? x.trim() : null);
  const int = (x: unknown, min: number, max: number) => (typeof x === 'number' && Number.isInteger(x) && x >= min && x <= max ? x : null);
  const stack = str(v.stack);
  const release = str(v.release);
  const templateCheckpoint = str(v.templateCheckpoint);
  const hostUrl = str(v.hostUrl);
  if (!stack || !release || !templateCheckpoint || !hostUrl) throw new Error('SIDEBOARD_CLOUD_SPRITES needs stack, release, templateCheckpoint and hostUrl');
  assertStackName(stack);
  const url = new URL(hostUrl);
  if (url.protocol !== 'wss:' || url.pathname !== PUBLIC_ROUTE_PATH) throw new Error(`SIDEBOARD_CLOUD_SPRITES hostUrl must be wss://…${PUBLIC_ROUTE_PATH}`);
  const l = v.limits ?? {};
  return {
    stack,
    release,
    templateCheckpoint,
    hostUrl,
    routePort: int(v.routePort, 1, 65535) ?? 8080,
    config: {
      stack,
      app: stack,
      region: 'iad',
      image: templateName(stack, release),
      size: 'large',
      volumeGb: 100,
      idleStopMs: int(v.idleStopMs, 60_000, 24 * 3_600_000) ?? 15 * 60_000,
      hostAddress: '',
      hostPort: ROUTER_PORT,
      hostUrl,
      egressAllow: Array.isArray(v.egressAllow) ? v.egressAllow.filter((h): h is string => typeof h === 'string') : [],
      preview: true,
      channelKeys: true,
    },
    limits: {
      maxRunning: int(l.maxRunning, 1, 10) ?? 3,
      maxMachines: int(l.maxMachines, 1, 50) ?? 10,
      sizes: ['large'],
      maxMachineHours: int(l.maxMachineHours, 1, 5000) ?? 300,
      maxCreatesPerHour: int(l.maxCreatesPerHour, 1, 60) ?? 6,
    },
  };
}

export type SpritesServe = { pool: WorkspacePoolManager; route: PublicRoute };

export function startSpritesPool(
  host: CloudHost,
  workspaces: HostWorkspaces,
  env: SpritesEnv,
  tokens: { host: string; fork: string },
  log: (line: string) => void,
  opts: { api?: (token: string) => SpritesApi; routerPort?: number } = {},
): SpritesServe {
  const api = opts.api ?? ((t: string) => new SpritesHttp(t));
  const compute = new SpritesWorkspaceApi({
    stack: env.stack,
    release: env.release,
    templateCheckpoint: env.templateCheckpoint,
    host: api(tokens.host),
    fork: api(tokens.fork),
    meta: new SpritesMetaStore(join(host.store.dir, 'sprites')),
    hooks: pinHooks({ machines: host.machines, router: host.router, audit: (event, data) => host.audit(event, data) }),
  });
  const pool = new WorkspacePoolManager(host, workspaces, compute, env.config, env.limits);
  pool.start();
  const route = new PublicRoute({ accept: (s) => host.router.acceptStream(s), audit: (event, data) => host.audit(event, data) });
  // The router's own TLS listener stays on loopback; workspaces reach it only through the route (§21.4).
  void host.router.listen({ port: opts.routerPort ?? ROUTER_PORT, host: '127.0.0.1' }).then(
    () => route.listen({ port: env.routePort }).then(({ port }) => log(`workspace route on :${port}${PUBLIC_ROUTE_PATH}`)),
    (err: unknown) => log(`workspace router did not start: ${err instanceof Error ? err.message : String(err)}`),
  );
  return { pool, route };
}
