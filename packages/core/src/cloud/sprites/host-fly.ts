import { randomBytes } from 'node:crypto';
import { hostAppName, stackNetworkName, STACK_LABEL, type FlyApi, type FlyExecResult, type FlyMachine, type FlyMachineSpec, type FlyMachineState, type FlyVolume } from '../fly/fly-api.js';
import { ensureLinkGrant, hostEnvTool, hostSetupScript, HOST_SPRITE_CONFIG, linkGrant, linkService, parseLinkDescription } from './host-sprite.js';
import { hostSpriteName, HOST_LINK_SERVICE } from './naming.js';
import { isNotFound, type SpritesApi } from './sprites-api.js';
import { bundleDigest, uploadBundle } from './template-setup.js';

/**
 * A Sprites stack's cloud host behind the `FlyApi` the host's `deploy`,
 * `status`, `rotate` and `destroy` already drive (docs/system/self-hosted-cloud.md
 * §21.24), so one converge serves both providers. The "app" `<stack>-host` and
 * its one "machine" are the Sprite `<stack>-host`:
 *
 * | FlyApi                         | On the host Sprite                                                         |
 * |--------------------------------|----------------------------------------------------------------------------|
 * | createApp                      | create it: `auto_idle: false`, URL sprite/admins, its spend limit, no labels |
 * | set/unset/listSecrets          | `/etc/sideboard/host-env.json` (0400 root), through the root-only env tool  |
 * | createVolume / listVolumes     | its own disk (`/data`, 0700 `sideboard`): nothing to create                    |
 * | createMachine                  | upload the host bundle, check its SHA-256 against the image digest, set up, start `link` |
 * | restartMachine / waitMachine   | restart `link` (the env file is read at each start)                         |
 * | exec                           | the exec API, as root                                                        |
 * | listIps                        | none: the host has no route at all                                          |
 * | deleteApp                      | delete the link grant and the Sprite (its disk and checkpoints go with it)  |
 *
 * The image a release names is `sideboard-cloud-host-bundle@sha256:<hex>`, the
 * digest of the bundle `hostBundle` returns (T10: the same pin as an image).
 * Calls use one org token minted from the person's Fly login, revoked by `close()`.
 */

export const HOST_BUNDLE_IMAGE = 'sideboard-cloud-host-bundle';
const BUNDLE_PATH = '/tmp/sideboard-cloud-host.tgz';
const SETUP_PATH = '/tmp/sideboard-host-setup.sh';
/** The description of the short-lived org token this adapter holds; `status`'s token audit knows it. */
export const hostAccessDescription = (stack: string) => `sideboard ${stack} host access`;

export const hostBundleImage = (bytes: Buffer) => `${HOST_BUNDLE_IMAGE}@sha256:${bundleDigest(bytes)}`;

export type SpritesHostFlyDeps = {
  stack: string;
  flyOrg: string;
  spendLimitCents: number;
  /** An org-login client for the Sprites org, and how to revoke it when done (`close`). */
  admin(): Promise<{ api: SpritesApi; revoke(): Promise<void> }>;
  /** The `apps/cloud-host` bundle (.tgz) for a release. */
  hostBundle(release: string): Promise<Buffer>;
  sleep?: (ms: number) => Promise<void>;
};

export class SpritesHostFly implements FlyApi {
  private session: Promise<{ api: SpritesApi; revoke(): Promise<void> }> | null = null;
  constructor(private readonly d: SpritesHostFlyDeps) {}

  private get name(): string {
    return hostSpriteName(this.d.stack);
  }

  private async api(): Promise<SpritesApi> {
    this.session ??= this.d.admin();
    return (await this.session).api;
  }

  /** Revoke this adapter's org token. Every CLI command that built one calls this before it returns. */
  async close(): Promise<void> {
    const s = this.session;
    this.session = null;
    if (s) await (await s).revoke();
  }

  private own(app: string): void {
    if (app !== hostAppName(this.d.stack)) throw new Error(`Sprites stack ${this.d.stack}: no app ${app} (only ${hostAppName(this.d.stack)}, the host Sprite)`);
  }

  private async root(argv: string[], timeoutMs = 60_000): Promise<FlyExecResult> {
    const r = await (await this.api()).exec(this.name, argv, { user: 'root', timeoutMs });
    return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode };
  }

  private async envTool<T>(cmd: 'names' | 'env' | 'apply', patch?: object): Promise<T> {
    let arg: string | undefined;
    if (patch) {
      arg = `/tmp/sb-host-patch-${randomBytes(8).toString('hex')}.json`;
      await (await this.api()).writeFile(this.name, arg, JSON.stringify(patch), '0600');
    }
    const r = await this.root(hostEnvTool(cmd, arg));
    if (r.exitCode !== 0) throw new Error(`the host's env tool failed (${cmd}): ${r.stderr.slice(0, 200)}`);
    return JSON.parse(r.stdout) as T;
  }

  async whoami(): Promise<{ orgs: string[] }> {
    return { orgs: [this.d.flyOrg] };
  }

  async getApp(name: string): Promise<{ name: string; org: string; network: string } | null> {
    if (name !== hostAppName(this.d.stack)) return null;
    return (await (await this.api()).getSprite(this.name)) ? { name, org: this.d.flyOrg, network: stackNetworkName(this.d.stack) } : null;
  }

  async createApp(input: { name: string; org: string; network: string }): Promise<void> {
    this.own(input.name);
    const api = await this.api();
    if (!(await api.getSprite(this.name))) await api.createSprite({ name: this.name, config: HOST_SPRITE_CONFIG });
    // Two updates: the platform refuses a spend limit with any other field (measured, 400 `spend_limit_cannot_be_combined_with_other_fields`).
    await api.updateSprite(this.name, { url: { auth: 'sprite', privateAccess: 'admins' } });
    await api.updateSprite(this.name, { spendLimitCents: this.d.spendLimitCents });
  }

  async deleteApp(name: string): Promise<void> {
    this.own(name);
    const api = await this.api();
    const g = linkGrant(this.d.stack);
    await api.deleteGrant(g.service, g.id).catch((err: unknown) => {
      if (!isNotFound(err)) throw err;
    });
    await api.destroySprite(this.name).catch((err: unknown) => {
      if (!isNotFound(err)) throw err;
    });
  }

  async listSecrets(app: string): Promise<string[]> {
    this.own(app);
    return (await this.envTool<{ names: string[] }>('names')).names;
  }

  async setSecrets(app: string, values: Record<string, string>): Promise<number> {
    this.own(app);
    return (await this.envTool<{ version: number }>('apply', { secrets: values })).version;
  }

  async unsetSecrets(app: string, names: string[]): Promise<number> {
    this.own(app);
    return (await this.envTool<{ version: number }>('apply', { unset: names })).version;
  }

  private disk(): FlyVolume {
    return { id: `${this.name}-disk`, name: 'host_data', region: 'iad', sizeGb: 100, autoBackupEnabled: false, snapshotRetention: 0 };
  }

  async listVolumes(app: string): Promise<FlyVolume[]> {
    this.own(app);
    return (await (await this.api()).getSprite(this.name)) ? [this.disk()] : [];
  }

  async createVolume(app: string): Promise<FlyVolume> {
    this.own(app);
    return this.disk();
  }

  async listMachines(app: string): Promise<FlyMachine[]> {
    if (app !== hostAppName(this.d.stack)) return [];
    const api = await this.api();
    const sprite = await api.getSprite(this.name);
    if (!sprite) return [];
    const link = (await api.listServices(this.name)).find((s) => s.name === HOST_LINK_SERVICE);
    if (!link) return [];
    const installed = parseLinkDescription(await this.linkDescriptionOf(api));
    const state: FlyMachineState = sprite.status === 'running' ? 'started' : 'stopped';
    return [{ id: this.name, state, image: installed?.image ?? '', region: 'iad', metadata: { [STACK_LABEL]: this.d.stack, 'sideboard-role': 'host', ...(installed ? { 'sideboard-release': installed.release } : {}) } }];
  }

  /** What `createMachine` recorded on the `link` service (the API keeps the definition while the Sprite sleeps). */
  private async linkDescriptionOf(api: SpritesApi): Promise<string | undefined> {
    return (await api.listServices(this.name)).find((s) => s.name === HOST_LINK_SERVICE)?.description;
  }

  async createMachine(app: string, spec: FlyMachineSpec): Promise<FlyMachine> {
    this.own(app);
    const release = spec.metadata['sideboard-release'];
    if (!release) throw new Error('the host spec names no release');
    const bytes = await this.d.hostBundle(release);
    // T10: the bundle on the Sprite is the one the release pins, or nothing runs.
    if (hostBundleImage(bytes) !== spec.image) throw new Error(`the host bundle for ${release} is ${hostBundleImage(bytes)}, not the pinned ${spec.image}`);
    const api = await this.api();
    const sha256 = await uploadBundle(api, this.name, bytes, BUNDLE_PATH);
    // Through a file: the exec API refuses any argument over 8,192 bytes (measured, 400 `invalid_argv`). No secret is in it.
    await api.writeFile(this.name, SETUP_PATH, hostSetupScript({ path: BUNDLE_PATH, sha256 }), '0700');
    const r = await this.root(['sh', SETUP_PATH], 600_000);
    if (r.exitCode !== 0 || !r.stdout.includes('host-ready')) throw new Error(`the host setup failed: ${(r.stderr || r.stdout).slice(-300)}`);
    await this.envTool('apply', { env: spec.env });
    await api.putService(this.name, HOST_LINK_SERVICE, linkService(release, spec.image));
    await api.restartService(this.name, HOST_LINK_SERVICE);
    return { id: this.name, state: 'started', image: spec.image, region: 'iad', metadata: { ...spec.metadata } };
  }

  async restartMachine(app: string, id: string, _minSecretsVersion?: number, env?: Record<string, string>): Promise<string | undefined> {
    this.own(app);
    if (id !== this.name) throw new Error(`no machine ${id}`);
    const version = env ? (await this.envTool<{ version: number }>('apply', { env })).version : (await this.envTool<{ version: number }>('names')).version;
    await (await this.api()).restartService(this.name, HOST_LINK_SERVICE);
    return String(version);
  }

  async getMachineEnv(app: string): Promise<Record<string, string>> {
    this.own(app);
    return (await this.envTool<{ env: Record<string, string> }>('env')).env;
  }

  async waitMachine(app: string, id: string, state: FlyMachineState, timeoutSeconds: number): Promise<void> {
    this.own(app);
    const api = await this.api();
    const deadline = Date.now() + timeoutSeconds * 1000;
    for (;;) {
      const sprite = await api.getSprite(id);
      const running = sprite?.status === 'running' && (await api.listServices(id)).some((s) => s.name === HOST_LINK_SERVICE && s.running);
      if ((state === 'started') === running) return;
      if (Date.now() > deadline) throw new Error(`the host Sprite did not reach ${state} in ${timeoutSeconds} s`);
      await (this.d.sleep ?? ((ms) => new Promise((res) => setTimeout(res, ms))))(1000);
    }
  }

  async exec(app: string, id: string, cmd: string[]): Promise<FlyExecResult> {
    this.own(app);
    if (id !== this.name) throw new Error(`no machine ${id}`);
    return this.root(cmd);
  }

  async listIps(app: string): Promise<{ address: string; type: string }[]> {
    this.own(app);
    return [];
  }

  /** The workspaces' way in (§21.24): the one grant to `link` on this host. */
  async ensureLinkGrant(): Promise<'created' | 'replaced' | 'kept'> {
    return ensureLinkGrant(await this.api(), this.d.stack);
  }
}

/**
 * An org-login client and its revoke, for one CLI command. `mintOrgToken` returns no id, so the revoke finds this
 * command's tokens by description and revokes the newest (the one in use) last: after it, the next call is 401.
 */
export function orgSession(token: string, api: (token: string) => SpritesApi, description: string): { api: SpritesApi; revoke(): Promise<void> } {
  const a = api(token);
  return {
    api: a,
    revoke: async () => {
      const mine = (await a.listTokens()).filter((t) => t.description === description && !t.revoked).sort((x, y) => x.createdAt.localeCompare(y.createdAt));
      for (const t of mine) await a.revokeToken(t.id).catch(() => {});
    },
  };
}
