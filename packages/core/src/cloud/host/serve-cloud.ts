import { CloudHost, type CrashPoint } from './cloud-host.js';
import { CloudHostStore, parseVaultKey } from './host-store.js';
import { HostWorkspaces } from './host-workspaces.js';
import { WorkspacePoolManager, type PoolConfig, type PoolLimits } from './host-pool.js';
import { FlyHttp } from '../fly/fly-http.js';
import { isWorkspaceSize, type WorkspaceFlyApi } from '../fly/fly-workspaces.js';
import { ROUTER_PORT } from '../workspace/wire.js';
import { ADOPT_ENV, parseAdoptEnv } from './pool-adopt.js';
import { parseSpritesEnv, SPRITES_SECRET_ENV, startSpritesPool, type SpritesServe } from '../sprites/serve-sprites.js';
import type { SpritesApi } from '../sprites/sprites-api.js';
import { ConnectorRunner, directLauncher, isolatedLauncher, isolatedLauncherAvailable } from './connector-launch.js';

/**
 * `sideboard serve --cloud`: the cloud host process (docs/system/self-hosted-cloud.md
 * §1, §6.1). Headless and Linux-first: no caffeinate, no Keychain, no desktop
 * store. Its only outbound connection is the relay; it opens no port.
 *
 * Env (Fly secrets on the host app, set by `deploy`):
 *   SIDEBOARD_CLOUD_VAULT_KEY      32 bytes, hex or base64. Encrypts the vault, identity key, relay secret.
 *   SIDEBOARD_CLOUD_VAULT_KEY_<n>  a newer generation set by `rotate vault-key`; the highest is used.
 *   SIDEBOARD_CLOUD_RELAY_URL      wss://<relay>/remote (the deploying Mac's relay)
 *   SIDEBOARD_CLOUD_DEVICE_ID      cloud-… from `device_enroll`
 *   SIDEBOARD_CLOUD_ENROLL_TOKEN   one-time; spent on the first `host_register`
 *   SIDEBOARD_CLOUD_OWNER_SECRET   one-time; unset by the CLI after the owner commit
 *   SIDEBOARD_CLOUD_DATA_DIR       the volume (default /data)
 *   SIDEBOARD_CLOUD_LABEL          name shown in Settings → Remote
 *
 * S2b (set by `deploy` once the workspaces app exists):
 *   SIDEBOARD_CLOUD_FLY_TOKEN      the workspaces-app deploy token (a Fly secret on the host app only)
 *   SIDEBOARD_CLOUD_WORKSPACES     JSON PoolConfig without secrets: app, region, image digest, size, limits
 *   SIDEBOARD_CLOUD_ADOPT          JSON adoption list after deploy --recover (pool-adopt.ts): machine ids and token hashes only
 * With both, the host listens on 8791 (the router) and runs the pool; without them it keeps S1's no-listener posture.
 *
 * Sprites (§21, sprites/serve-sprites.ts): SIDEBOARD_CLOUD_SPRITES and its two tokens run
 * the pool on Sprites instead, with the router on loopback behind the one public route.
 * S3b (assistants, off until the person turns them on):
 *   SIDEBOARD_CONNECTOR_ENTRY      the child's entry (default /app/dist/connector-child.js); the isolated
 *                                  launcher script runs that path, this one is for the direct launcher
 *   SIDEBOARD_CONNECTOR_LAUNCH     `direct` only with SIDEBOARD_CLOUD_TEST_HOOKS=1 (tests, a Mac e2e); otherwise
 *                                  the isolated launcher (connector-launch.ts), or the connector does not start
 * The connector adds no listener: the child dials out to the edge.
 *
 * Every secret is read once and removed from `process.env`.
 */

const SECRET_ENV = ['SIDEBOARD_CLOUD_ENROLL_TOKEN', 'SIDEBOARD_CLOUD_OWNER_SECRET', 'SIDEBOARD_CLOUD_FLY_TOKEN', ...SPRITES_SECRET_ENV] as const;

export type WorkspacesEnv = { config: PoolConfig; limits: PoolLimits };

/** SIDEBOARD_CLOUD_WORKSPACES, checked: a bad value starts no pool rather than a wrong one. */
export function parseWorkspacesEnv(raw: string | undefined): WorkspacesEnv | null {
  if (!raw?.trim()) return null;
  const v = JSON.parse(raw) as Partial<PoolConfig> & { limits?: Partial<PoolLimits> };
  const str = (x: unknown) => (typeof x === 'string' && x.trim() ? x.trim() : null);
  const int = (x: unknown, min: number, max: number) => (typeof x === 'number' && Number.isInteger(x) && x >= min && x <= max ? x : null);
  const app = str(v.app);
  const image = str(v.image);
  if (!app || !image || !/@sha256:[0-9a-f]{64}$/.test(image)) throw new Error('SIDEBOARD_CLOUD_WORKSPACES needs an app and an image pinned by digest');
  const size = str(v.size) ?? 'large';
  if (!isWorkspaceSize(size)) throw new Error(`SIDEBOARD_CLOUD_WORKSPACES: size ${size} is not allowed`);
  const l = v.limits ?? {};
  return {
    config: {
      stack: str(v.stack) ?? app.replace(/-workspaces$/, ''),
      app,
      region: str(v.region) ?? 'sjc',
      image,
      size,
      volumeGb: int(v.volumeGb, 1, 500) ?? 10,
      idleStopMs: int(v.idleStopMs, 60_000, 24 * 3_600_000) ?? 15 * 60_000,
      hostAddress: str(v.hostAddress) ?? `${app.replace(/-workspaces$/, '')}-host.internal`,
      hostPort: ROUTER_PORT,
      egressAllow: Array.isArray(v.egressAllow) ? v.egressAllow.filter((h): h is string => typeof h === 'string') : [],
      // Preview until S5: cloud-only keys, no snapshots, no suspend (§1).
      preview: true,
    },
    limits: {
      maxRunning: int(l.maxRunning, 1, 20) ?? 3,
      maxMachines: int(l.maxMachines, 1, 50) ?? 10,
      sizes: Array.isArray(l.sizes) ? l.sizes.filter((x): x is string => typeof x === 'string' && isWorkspaceSize(x)) : ['medium', 'large'],
      maxMachineHours: int(l.maxMachineHours, 1, 5000) ?? 300,
      maxCreatesPerHour: int(l.maxCreatesPerHour, 1, 60) ?? 6,
    },
  };
}

/** Vault keys by generation: `SIDEBOARD_CLOUD_VAULT_KEY` is 0, `SIDEBOARD_CLOUD_VAULT_KEY_<n>` is n. */
export function vaultKeysFromEnv(env: NodeJS.ProcessEnv): { generation: number; key: Buffer; name: string }[] {
  const out: { generation: number; key: Buffer; name: string }[] = [];
  for (const [name, value] of Object.entries(env)) {
    const m = /^SIDEBOARD_CLOUD_VAULT_KEY(?:_(\d+))?$/.exec(name);
    if (!m || !value?.trim()) continue;
    out.push({ generation: m[1] ? Number(m[1]) : 0, key: parseVaultKey(value), name });
  }
  return out.sort((a, b) => a.generation - b.generation);
}

export type CloudServeHandle = { host: CloudHost; pool: WorkspacePoolManager | null; connector: ConnectorRunner | null; stop: () => void };

export type ServeOptions = {
  /** Tests: the Machines API for the workspaces app (default: FlyHttp with the token). */
  flyFor?: (token: string) => WorkspaceFlyApi;
  router?: { port: number; host: string };
  /** Tests: the Sprites API for a token (default: SpritesHttp). */
  spritesFor?: (token: string) => SpritesApi;
};

export function startCloudHostFromEnv(env: NodeJS.ProcessEnv = process.env, log: (line: string) => void = console.log, serve: ServeOptions = {}): CloudServeHandle {
  const need = (key: string) => {
    const value = env[key]?.trim();
    if (!value) throw new Error(`${key} is required for sideboard serve --cloud`);
    return value;
  };
  const keys = vaultKeysFromEnv(env);
  if (keys.length === 0) throw new Error('SIDEBOARD_CLOUD_VAULT_KEY is required for sideboard serve --cloud');
  const current = keys[keys.length - 1]!;
  const relayUrl = need('SIDEBOARD_CLOUD_RELAY_URL');
  const deviceId = need('SIDEBOARD_CLOUD_DEVICE_ID');
  const enrollToken = env.SIDEBOARD_CLOUD_ENROLL_TOKEN?.trim() || undefined;
  const ownerSecret = env.SIDEBOARD_CLOUD_OWNER_SECRET?.trim() || undefined;
  const testCrash = env.SIDEBOARD_CLOUD_TEST_HOOKS === '1' ? (env.SIDEBOARD_CLOUD_TEST_CRASH?.trim() as CrashPoint | undefined) : undefined;
  const flyToken = env.SIDEBOARD_CLOUD_FLY_TOKEN?.trim() || undefined;
  const workspacesEnv = parseWorkspacesEnv(env.SIDEBOARD_CLOUD_WORKSPACES);
  const adopt = parseAdoptEnv(env[ADOPT_ENV]);
  const spritesEnv = parseSpritesEnv(env.SIDEBOARD_CLOUD_SPRITES);
  const spritesTokens = { host: env.SIDEBOARD_CLOUD_SPRITES_HOST_TOKEN?.trim() || '', fork: env.SIDEBOARD_CLOUD_SPRITES_FORK_TOKEN?.trim() || '', usage: env.SIDEBOARD_CLOUD_SPRITES_USAGE_TOKEN?.trim() || undefined };
  for (const key of SECRET_ENV) delete env[key];
  for (const k of keys) delete env[k.name];

  const store = new CloudHostStore(env.SIDEBOARD_CLOUD_DATA_DIR?.trim() || '/data', current.key);
  // `rotate vault-key`: use the newest generation; re-encrypt what an older one still holds.
  store.adoptOlderKeys(keys.slice(0, -1).map((k) => k.key));
  store.publishKeyId(current.generation);
  const host = new CloudHost({
    store,
    relayUrl,
    deviceId,
    ...(enrollToken ? { enrollToken } : {}),
    ...(ownerSecret ? { ownerSecret } : {}),
    label: env.SIDEBOARD_CLOUD_LABEL?.trim() || 'Cloud',
    log,
    ...(testCrash ? { crashAt: testCrash } : {}),
  });
  log(`cloud host ${host.identity.publicKey} (${host.binding}${host.locked ? ', locked' : ''}); connecting to the relay`);
  host.start();
  let pool: WorkspacePoolManager | null = null;
  let workspaces: HostWorkspaces | null = null;
  let sprites: SpritesServe | null = null;
  if (spritesEnv && spritesTokens.host && spritesTokens.fork && !host.locked) {
    workspaces = new HostWorkspaces(host);
    sprites = startSpritesPool(host, workspaces, spritesEnv, spritesTokens, log, serve.spritesFor ? { api: serve.spritesFor } : {});
    pool = sprites.pool;
  } else if (flyToken && workspacesEnv && !host.locked) {
    workspaces = new HostWorkspaces(host);
    pool = new WorkspacePoolManager(host, workspaces, serve.flyFor ? serve.flyFor(flyToken) : new FlyHttp(flyToken), workspacesEnv.config, workspacesEnv.limits, { adopt });
    pool.start();
    // The only listener, on the private network (§2.4).
    const at = serve.router ?? { port: ROUTER_PORT, host: '::' };
    void host.router.listen(at).then(
      ({ port }) => log(`workspace router on :${port}`),
      (err: unknown) => log(`workspace router did not start: ${err instanceof Error ? err.message : String(err)}`),
    );
  }
  // S3b: the assistant connector's child, started only when the person turns Assistants on (connector-launch.ts).
  let connector: ConnectorRunner | null = null;
  if (!host.locked) {
    const testHooks = env.SIDEBOARD_CLOUD_TEST_HOOKS === '1';
    const launcher =
      testHooks && env.SIDEBOARD_CONNECTOR_LAUNCH === 'direct'
        ? directLauncher(env.SIDEBOARD_CONNECTOR_ENTRY?.trim() || '/app/dist/connector-child.js')
        : isolatedLauncherAvailable()
          ? isolatedLauncher()
          : null;
    if (launcher) {
      const u = new URL(relayUrl);
      connector = new ConnectorRunner(host, { launcher, relayOrigin: `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}`, log });
      connector.start();
    } else {
      host.connector.launchBlocked = 'this cloud host image has no isolated launcher for the connector; redeploy the host';
    }
  }
  return {
    host,
    pool,
    connector,
    stop: () => {
      void sprites?.route.close();
      sprites?.watcher.close();
      connector?.close();
      pool?.close();
      workspaces?.close();
      host.stop();
    },
  };
}
