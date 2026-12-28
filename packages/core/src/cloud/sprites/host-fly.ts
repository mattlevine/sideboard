import { randomBytes } from 'node:crypto';
import { hostAppName, stackNetworkName, STACK_LABEL, type FlyApi, type FlyExecResult, type FlyMachine, type FlyMachineSpec, type FlyMachineState, type FlyVolume, type HostCode } from '../fly/fly-api.js';
import { birthOf, deleteLinkGrant, ensureLinkGrant, hostEnvBootstrapScript, hostEnvCheckScript, stackOwnership, type HostBirth, hostEnvTool, hostRevertScript, hostSetupScript, hostStageScript, hostSwitchScript, HOST_SPRITE_CONFIG, linkGrant, linkService, parseLinkDescription } from './host-sprite.js';
import { hostSpriteName, HOST_LINK_SERVICE } from './naming.js';
import { openOrgSession } from './org-session.js';
import { isNotFound, SpritesApiError, type Sprite, type SpritesApi } from './sprites-api.js';
import { bundleDigest, uploadBundle } from './template-setup.js';
import { refuseOtherRelease } from '../bundle-release.js';

/**
 * A Sprites stack's cloud host behind the `FlyApi` the host's `deploy`,
 * `status`, `rotate` and `destroy` already drive (docs/system/self-hosted-cloud.md
 * §21.24), so one converge serves both providers. The "app" `<stack>-host` and
 * its one "machine" are the Sprite `<stack>-host`:
 *
 * | FlyApi                         | On the host Sprite                                                         |
 * |--------------------------------|----------------------------------------------------------------------------|
 * | getApp                         | the Sprite, only if it is the one this Mac created (its birth record)        |
 * | createApp                      | create it: `auto_idle: false`, URL sprite/admins, its spend limit, no labels; record its birth; install the env tool |
 * | set/unset/listSecrets          | `/etc/sideboard/host-env.json` (0400 root), through the root-only env tool  |
 * | createVolume / listVolumes     | its own disk (`/data`, 0700 `sideboard`): nothing to create                    |
 * | createMachine                  | upload the host bundle, check its SHA-256 against the image digest, set up, start `link` |
 * | restartMachine / waitMachine   | restart `link` (the env file is read at each start)                         |
 * | exec                           | the exec API, as root                                                        |
 * | listIps                        | none: the host has no route at all                                          |
 * | deleteApp                      | delete the link grant and the Sprite (its disk and checkpoints go with it), only if it is ours |
 *
 * **Reads never wake the host** (`listSecrets`, `getMachineEnv`, `exec`): on a Sprite that is not running they
 * answer 412, as Fly exec does on a stopped Machine, because an exec would start a locked host (review 9).
 *
 * **Ownership** (review 2): the name alone proves nothing (anyone in the org can create `<stack>-host`). At
 * create, the Mac records what the platform assigned that Sprite and no later one can match: its creation time
 * and its `*.sprites.app` URL (whose suffix is random). `getApp` reports any other Sprite of that name as not
 * this stack's, so `deploy` and `destroy` refuse it, and `deleteApp` refuses it again itself.
 * The image a release names is `sideboard-cloud-host-bundle@sha256:<hex>`, the
 * digest of the bundle `hostBundle` returns (T10: the same pin as an image).
 * Calls use one org token minted from the person's Fly login, revoked by `close()`.
 */

export const HOST_BUNDLE_IMAGE = 'sideboard-cloud-host-bundle';
/** Each poll of `waitMachine` is several requests (the Sprite, the list, each service's record). */
const WAIT_POLL_MS = 3000;
const BUNDLE_PATH = '/tmp/sideboard-cloud-host.tgz';
const SETUP_PATH = '/tmp/sideboard-host-setup.sh';
/** The description of the short-lived org token this adapter holds; `status`'s token audit knows it. */
export const hostAccessDescription = (stack: string) => `sideboard ${stack} host access`;

export const hostBundleImage = (bytes: Buffer) => `${HOST_BUNDLE_IMAGE}@sha256:${bundleDigest(bytes)}`;
const digestOf = (image: string) => image.slice(image.indexOf('@sha256:') + '@sha256:'.length);

export type HostBirthRecord = { read(): HostBirth | undefined; write(b: HostBirth | undefined): void };
/** For the fixture and tests: a record in memory. */
export function memoryBirthRecord(): HostBirthRecord {
  let b: HostBirth | undefined;
  return { read: () => b, write: (x) => void (b = x) };
}
export const NOT_OURS_NETWORK = '(a Sprite this Mac did not create)';
/** The error code a read gets from a host whose setup an interrupted create left incomplete. */
export const HOST_SETUP_INCOMPLETE = 'host_setup_incomplete';

export type SpritesHostFlyDeps = {
  stack: string;
  /** The host Sprite's birth record on this Mac (ownership, review 2). */
  birth: HostBirthRecord;
  /** The Sprites org the stack lives in: every ownership proof names it (fifth review). */
  spritesOrg: string;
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
  /** Whether this session has seen the env tool in place (or installed it). */
  private envReady = false;
  /** Set by `end()`: no token is minted again. */
  private ended = false;
  /** The revoke still in flight, so a second `close` (an interrupt during the last one) waits for it. */
  private closing: Promise<void> | null = null;
  constructor(private readonly d: SpritesHostFlyDeps) {}

  private get name(): string {
    return hostSpriteName(this.d.stack);
  }

  private async api(): Promise<SpritesApi> {
    if (this.ended) throw new Error('this command was interrupted');
    this.session ??= this.d.admin();
    return (await this.session).api;
  }

  /** `close`, for an interrupted command: whatever is still running can mint no new token before the process exits. */
  async end(): Promise<void> {
    this.ended = true;
    await this.close();
  }

  /** Revoke this adapter's org token. Every CLI command that built one calls this before it returns. */
  close(): Promise<void> {
    const s = this.session;
    if (!s) return this.closing ?? Promise.resolve();
    this.session = null;
    const closing: Promise<void> = s.then((x) => x.revoke()).finally(() => {
      if (this.closing === closing) this.closing = null;
    });
    return (this.closing = closing);
  }

  private own(app: string): void {
    if (app !== hostAppName(this.d.stack)) throw new Error(`Sprites stack ${this.d.stack}: no app ${app} (only ${hostAppName(this.d.stack)}, the host Sprite)`);
  }

  /** The host Sprite, and whether `stackOwnership` (host-sprite.ts) lets this Mac change it. */
  private async ours(api: SpritesApi): Promise<{ sprite: Sprite | null; ours: boolean }> {
    const sprite = await api.getSprite(this.name);
    return { sprite, ours: !!sprite && stackOwnership({ stack: this.d.stack, org: this.d.spritesOrg }, { birth: this.d.birth.read() }, sprite).may };
  }

  /**
   * The gate in front of every guest access (second review, 2): the host Sprite exists and is the one this Mac
   * created, or nothing on it is read, run or changed. A replacement of the same name is refused here.
   */
  private async mine(): Promise<{ api: SpritesApi; sprite: Sprite }> {
    const api = await this.api();
    const { sprite, ours } = await this.ours(api);
    if (!sprite) throw new SpritesApiError(404, 'not_found', `the host Sprite ${this.name} does not exist`);
    if (!ours) throw new Error(`${this.name} is not the Sprite this Mac created (its creation time or URL differ); nothing on it was read or changed.`);
    return { api, sprite };
  }

  /** Reads never wake it (review 9): 412 unless it is running, like Fly exec on a stopped Machine. Ours first. */
  private async awake(): Promise<void> {
    const { sprite } = await this.mine();
    if (sprite.status !== 'running') throw new SpritesApiError(412, 'host_not_running', `the host Sprite ${this.name} is ${sprite.status}; a read does not wake it`);
  }

  /**
   * What `createApp` sets up after the create, idempotent: the URL, the spend limit, then the env tool and its file
   * (last, so a tool in place means the rest is done). A create interrupted part-way is finished by `deploy`'s next
   * run through `prepareApp` (second review, 4), never by a read-only command (third review, 4).
   */
  private async converge(api: SpritesApi): Promise<void> {
    // Two updates: the platform refuses a spend limit with any other field (measured, 400 `spend_limit_cannot_be_combined_with_other_fields`).
    await api.updateSprite(this.name, { url: { auth: 'sprite', privateAccess: 'admins' } });
    await api.updateSprite(this.name, { spendLimitCents: this.d.spendLimitCents });
    // The env tool and its empty file, as a Fly app has its secrets store from the start: `deploy` sets the
    // vault key and owner secret before it creates the machine (review 1).
    const r = await this.root(['sh', '-c', hostEnvBootstrapScript()], 120_000);
    if (r.exitCode !== 0 || !r.stdout.includes('env-ready')) throw new Error(`the host's env tool could not be installed: ${(r.stderr || r.stdout).slice(-300)}`);
    this.envReady = true;
  }

  /**
   * Once per session, before the env tool's first use: is it there? A read-only check. If not, the host's setup is
   * incomplete, and that is reported (409 `host_setup_incomplete`) rather than repaired: `plan` and `status` change
   * nothing (§9.1, third review, 4), and `deploy` finishes it first through `prepareApp`.
   */
  private async ensureEnvTool(): Promise<void> {
    if (this.envReady) return;
    await this.mine();
    const r = await this.root(['sh', '-c', hostEnvCheckScript()]);
    if (r.exitCode !== 0 || !r.stdout.includes('env-present')) throw new SpritesApiError(409, HOST_SETUP_INCOMPLETE, `the host Sprite ${this.name}'s setup is incomplete; run sideboard cloud deploy`);
    this.envReady = true;
  }

  /** `deploy` only, for a host that already exists: finish a setup an earlier `createApp` left incomplete. Ours only. */
  async prepareApp(name: string): Promise<void> {
    this.own(name);
    const { api, sprite } = await this.mine();
    if (this.envReady) return;
    if (sprite.status === 'running') {
      const r = await this.root(['sh', '-c', hostEnvCheckScript()]);
      if (r.exitCode === 0 && r.stdout.includes('env-present')) return void (this.envReady = true);
    }
    await this.converge(api);
  }

  private async root(argv: string[], timeoutMs = 60_000): Promise<FlyExecResult> {
    const r = await (await this.api()).exec(this.name, argv, { user: 'root', timeoutMs });
    return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode };
  }

  private async envTool<T>(cmd: 'names' | 'env' | 'apply', patch?: object): Promise<T> {
    await this.ensureEnvTool();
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
    const { sprite, ours } = await this.ours(await this.api());
    if (!sprite) return null;
    return { name, org: this.d.flyOrg, network: ours ? stackNetworkName(this.d.stack) : NOT_OURS_NETWORK };
  }

  async createApp(input: { name: string; org: string; network: string }): Promise<void> {
    this.own(input.name);
    const api = await this.api();
    const have = await this.ours(api);
    if (have.sprite && !have.ours) throw new Error(`A Sprite named ${this.name} exists that this Mac did not create; nothing was changed. Delete it in the Sprites dashboard if it is yours, or pick another stack name.`);
    if (!have.sprite) {
      await api.createSprite({ name: this.name, config: HOST_SPRITE_CONFIG });
      const created = await api.getSprite(this.name);
      if (!created || created.createdAt <= 0) throw new Error(`the platform did not list ${this.name} with its creation time after creating it`);
      this.d.birth.write({ ...birthOf(created), stack: this.d.stack, org: this.d.spritesOrg });
    }
    await this.converge(api);
  }

  async deleteApp(name: string): Promise<void> {
    this.own(name);
    const api = await this.api();
    const have = await this.ours(api);
    if (have.sprite && !have.ours) throw new Error(`${this.name} is not the Sprite this Mac created (its creation time or URL differ); nothing was deleted.`);
    // Only a grant that names this host (fifth review, 3): a same-id grant to another Sprite is left.
    if (!(await deleteLinkGrant(api, this.d.stack))) throw new Error(`the link grant ${linkGrant(this.d.stack).id} could not be read or deleted; nothing else was deleted`);
    if (have.sprite)
      await api.destroySprite(this.name).catch((err: unknown) => {
        if (!isNotFound(err)) throw err;
      });
    this.d.birth.write(undefined);
  }

  async listSecrets(app: string): Promise<string[]> {
    this.own(app);
    await this.awake();
    return (await this.envTool<{ names: string[] }>('names')).names;
  }

  async setSecrets(app: string, values: Record<string, string>): Promise<number> {
    this.own(app);
    await this.mine();
    return (await this.envTool<{ version: number }>('apply', { secrets: values })).version;
  }

  async unsetSecrets(app: string, names: string[]): Promise<number> {
    this.own(app);
    await this.mine();
    return (await this.envTool<{ version: number }>('apply', { unset: names })).version;
  }

  private disk(): FlyVolume {
    return { id: `${this.name}-disk`, name: 'host_data', region: 'iad', sizeGb: 100, autoBackupEnabled: false, snapshotRetention: 0 };
  }

  async listVolumes(app: string): Promise<FlyVolume[]> {
    this.own(app);
    return (await this.ours(await this.api())).ours ? [this.disk()] : [];
  }

  async createVolume(app: string): Promise<FlyVolume> {
    this.own(app);
    return this.disk();
  }

  async listMachines(app: string): Promise<FlyMachine[]> {
    if (app !== hostAppName(this.d.stack)) return [];
    const api = await this.api();
    // No machine unless the Sprite is the one this Mac created: nothing upstream may treat a replacement as the host (second review, 2).
    const { sprite, ours } = await this.ours(api);
    if (!sprite || !ours) return [];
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
    const { api, sha256 } = await this.upload(release, spec.image);
    await this.runSetup(api, hostSetupScript({ path: BUNDLE_PATH, sha256 }), 'host-ready');
    await this.envTool('apply', { env: spec.env });
    await this.startLink(api, release, spec.image);
    return { id: this.name, state: 'started', image: spec.image, region: 'iad', metadata: { ...spec.metadata } };
  }

  /** The release's bundle on the host Sprite, only if it is the one the release pins (T10). */
  private async upload(release: string, image: string): Promise<{ api: SpritesApi; sha256: string }> {
    const bytes = await this.d.hostBundle(release);
    if (hostBundleImage(bytes) !== image) throw new Error(`the host bundle for ${release} is ${hostBundleImage(bytes)}, not the pinned ${image}`);
    const { api } = await this.mine();
    return { api, sha256: await uploadBundle(api, this.name, bytes, BUNDLE_PATH) };
  }

  /** Through a file: the exec API refuses any argument over 8,192 bytes (measured, 400 `invalid_argv`). No secret is in it. */
  private async runSetup(api: SpritesApi, script: string, done: string): Promise<void> {
    await api.writeFile(this.name, SETUP_PATH, script, '0700');
    const r = await this.root(['sh', SETUP_PATH], 600_000);
    if (r.exitCode !== 0 || !r.stdout.includes(done)) throw new Error(`the host setup failed: ${(r.stderr || r.stdout).slice(-300)}`);
  }

  private async startLink(api: SpritesApi, release: string, image: string): Promise<void> {
    await api.putService(this.name, HOST_LINK_SERVICE, linkService(release, image));
    await api.restartService(this.name, HOST_LINK_SERVICE);
  }

  private machine(app: string, id: string): void {
    this.own(app);
    if (id !== this.name) throw new Error(`no machine ${id}`);
  }

  async stageHost(app: string, id: string, to: HostCode): Promise<void> {
    this.machine(app, id);
    refuseOtherRelease('cloud host', await this.d.hostBundle(to.release), to.release);
    const { api, sha256 } = await this.upload(to.release, to.image);
    await this.runSetup(api, hostStageScript({ path: BUNDLE_PATH, sha256 }), 'host-staged');
  }

  /** The env file stays as it is: same vault key, device id and tokens. */
  async switchHost(app: string, id: string, to: HostCode): Promise<string | undefined> {
    this.machine(app, id);
    const { api } = await this.mine();
    await this.runSetup(api, hostSwitchScript(digestOf(to.image)), 'host-active');
    await this.startLink(api, to.release, to.image);
    return undefined;
  }

  async revertHost(app: string, id: string, from: HostCode, to: HostCode): Promise<string | undefined> {
    this.machine(app, id);
    const { api } = await this.mine();
    await this.runSetup(api, hostRevertScript(digestOf(to.image)), 'host-reverted');
    await this.startLink(api, from.release, from.image);
    return undefined;
  }

  async restartMachine(app: string, id: string, _minSecretsVersion?: number, env?: Record<string, string>): Promise<string | undefined> {
    this.own(app);
    if (id !== this.name) throw new Error(`no machine ${id}`);
    await this.mine();
    const version = env ? (await this.envTool<{ version: number }>('apply', { env })).version : (await this.envTool<{ version: number }>('names')).version;
    await (await this.api()).restartService(this.name, HOST_LINK_SERVICE);
    return String(version);
  }

  async getMachineEnv(app: string): Promise<Record<string, string>> {
    this.own(app);
    await this.awake();
    return (await this.envTool<{ env: Record<string, string> }>('env')).env;
  }

  async waitMachine(app: string, id: string, state: FlyMachineState, timeoutSeconds: number): Promise<void> {
    this.own(app);
    const { api } = await this.mine();
    const deadline = Date.now() + timeoutSeconds * 1000;
    for (;;) {
      const sprite = await api.getSprite(id);
      const running = sprite?.status === 'running' && (await api.listServices(id)).some((s) => s.name === HOST_LINK_SERVICE && s.running);
      if ((state === 'started') === running) return;
      if (Date.now() > deadline) throw new Error(`the host Sprite did not reach ${state} in ${timeoutSeconds} s`);
      await (this.d.sleep ?? ((ms) => new Promise((res) => setTimeout(res, ms))))(WAIT_POLL_MS);
    }
  }

  async exec(app: string, id: string, cmd: string[]): Promise<FlyExecResult> {
    this.own(app);
    if (id !== this.name) throw new Error(`no machine ${id}`);
    await this.awake();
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

/** An org-login session for one CLI command (org-session.ts): its own token, revoked alone by `close()`, and a failed revoke thrown. */
export async function orgSession(mint: (description: string) => Promise<string>, api: (token: string) => SpritesApi, base: string): Promise<{ api: SpritesApi; revoke(): Promise<void> }> {
  const s = await openOrgSession(mint, api, base);
  return { api: s.api, revoke: () => s.close() };
}
