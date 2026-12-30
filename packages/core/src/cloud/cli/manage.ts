import { randomBytes } from 'node:crypto';
import { forgetRemoteCloudHost, listRemoteCloudHosts } from '../../relay/cloud-http.js';
import { pairingCode } from '../keys.js';
import { macCloudDir, readMacCloudState, updateMacCloudState, type MacCloudState } from '../mac-state.js';
import { automationStatus, type AutomationStatus } from './automation-status.js';
import { defaultSpritesMacDeps, destroySpritesStack } from './sprites-mac.js';
import { vaultKeyId } from '../host/host-store.js';
import { forgetRetiredConnectionTokens } from '../../store/secret-vault.js';
import { defaultStackConfig, readStackConfig, writeStackConfig, type StackConfig } from '../stack-config.js';
import { hostAppName, stackNetworkName, STACK_LABEL } from '../fly/fly-api.js';
import { detectSpritesOrg, resolveFlyOrg, type FlyIdentity } from './init-orgs.js';
import { checkRelay, finishBootstrap, hostMachine, isVaultKeyName, OWNER_SECRET_ENV, readIdentityKey, requireConfig, restartWithPending, VAULT_KEY_ENV, type CloudCliDeps } from './deploy.js';

/**
 * `sideboard cloud init | plan | status | destroy | rotate vault-key`
 * (docs/system/self-hosted-cloud.md §9.1). `deploy`, `rotate` and `destroy`
 * are human-only: the CLI wiring refuses them without a TTY.
 */

export const HOST_MONTHLY_USD = 2.34;
/** A Sprites stack's host is a Sprite that never sleeps: $12.19 a month measured quiet, $13.89–15.79 with setup (§21.24c). */
export const HOST_SPRITE_MONTHLY_USD = { low: 12, high: 16 } as const;

/** How to find the slug `--sprites-org` takes, for the messages that ask for it. */
export const SPRITES_ORG_HOW = '`fly sprites api -o <fly-org> /v1/sprites` shows it as org.name';

export async function init(
  deps: CloudCliDeps & { identity?: FlyIdentity },
  input: { name: string; org?: string; region?: string; release: string; spritesOrg?: string },
): Promise<StackConfig> {
  // The Sprites org slug is not always the Fly org's name; `deploy --workspaces` needs it (§21.3).
  if (input.spritesOrg !== undefined && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(input.spritesOrg)) throw new Error(`"${input.spritesOrg}" is not a Sprites org slug.`);
  await checkRelay(deps);
  // `identity`: the Fly login itself. `deps.fly` answers for an existing Sprites stack's one org only.
  const { org, personal } = await resolveFlyOrg(deps.identity ?? deps.fly, input.org);
  if (org !== input.org) deps.out(`Fly org: ${org}.`);
  // T3d: a deploy token can manage the org's WireGuard tunnels. A dedicated org holds only the stack.
  const risk = 'A stolen host token might reach its WireGuard network (T3d). A dedicated Fly org for the stack is recommended.';
  if (personal) deps.out(`Warning: "personal" is a shared org. ${risk}`);
  // The lookup failed: it may be the personal org under its real slug, so warn rather than say nothing.
  else if (personal === null) deps.out(`Warning: could not check whether "${org}" is your personal org, which is a shared one. If it is: ${risk}`);
  let spritesOrg = input.spritesOrg;
  if (!spritesOrg && deps.sprites) {
    spritesOrg = (await detectSpritesOrg(deps.sprites, org, input.name, deps.out)) ?? undefined;
    if (spritesOrg) deps.out(`Sprites org: ${spritesOrg}.`);
  }
  const config = defaultStackConfig({ ...input, org, spritesOrg });
  writeStackConfig(config, deps.dir);
  deps.out(`Wrote ~/.sideboard/cloud/stack.toml for ${input.name}.`);
  await plan(deps);
  deps.out(config.sprites.org ? 'Next: sideboard cloud deploy --workspaces, then approve in Needs you on this Mac.' : `Next: run init again with --sprites-org <slug> (${SPRITES_ORG_HOW}), then sideboard cloud deploy --workspaces.`);
  return config;
}

export type PlanRow = { step: string; done: boolean };

export async function plan(deps: CloudCliDeps): Promise<PlanRow[]> {
  const config = requireConfig(deps);
  const app = hostAppName(config.name);
  const exists = await deps.fly.getApp(app);
  const state = readMacCloudState(deps.dir);
  // Read-only (§9.1). A stopped host Sprite answers a read with 412 rather than wake (review 9), and a host whose
  // create was interrupted answers 409 rather than be repaired here (third review, 4): its secrets are unknown here.
  let setupIncomplete = false;
  const ours = exists !== null && exists.org === config.fly.org && exists.network === stackNetworkName(config.name);
  const secrets = ours
    ? await deps.fly.listSecrets(app).catch((err: unknown) => {
        const status = (err as { status?: unknown }).status;
        if (status === 409) setupIncomplete = true;
        return status === 412 || status === 409 ? [] : Promise.reject(err);
      })
    : [];
  const volumes = ours ? await deps.fly.listVolumes(app) : [];
  const machine = ours ? await hostMachine(deps, config) : null;
  const rows: PlanRow[] = [
    { step: `App ${app} on network ${stackNetworkName(config.name)}`, done: ours },
    { step: 'Relay enrollment (cloud device)', done: Boolean(state.relay?.deviceId) },
    { step: 'Vault key (Fly secret)', done: secrets.some(isVaultKeyName) },
    { step: 'Volume host_data (1 GB, no scheduled snapshots)', done: volumes.some((v) => v.name === 'host_data') },
    { step: `Cloud host machine (${config.host.size}, release ${config.release}, no public port)`, done: Boolean(machine) },
    { step: 'Approved from this Mac', done: Boolean(state.ownerBound) },
  ];
  for (const row of rows) deps.out(`${row.done ? '✓' : '·'} ${row.step}`);
  if (exists && !ours) deps.out(`${app} exists in org "${exists.org}" on network "${exists.network}", not this stack's. Plan read nothing from it.`);
  if (setupIncomplete) deps.out(`The cloud host's setup is incomplete (an earlier deploy stopped part-way); run sideboard cloud deploy to finish it.`);
  deps.out('Web egress: open. A cloud agent can reach any public website, and can send it anything the agent can read: keys, sign-ins and code.');
  for (const note of config.notices) deps.out(note);
  if (config.workspaces.provider === 'sprites') deps.out(`Estimate: $${HOST_SPRITE_MONTHLY_USD.low}–${HOST_SPRITE_MONTHLY_USD.high} a month for the cloud host Sprite (always on, billed on use), plus workspaces while they run.`);
  else deps.out(`Estimate: $${HOST_MONTHLY_USD.toFixed(2)} a month for the cloud host (shared-cpu-1x 256 MB and its volume).`);
  return rows;
}

export type CloudStatus = {
  name: string;
  release: string;
  /** What the host runs, when it says: behind `release` or this CLI until `upgrade`. */
  hostRelease: string | null;
  app: string;
  machine: { id: string; state: string; image: string } | null;
  publicIps: string[];
  relay: { deviceId: string; online: boolean; ownerBound: boolean } | null;
  code: string | null;
  keyMatches: boolean | null;
  ownerSecret: 'set' | 'consumed' | 'none';
  vaultKeyId: string | null;
  /** Whether cloud automations were set up, and why not. */
  automations: AutomationStatus;
  problems: string[];
};

/** Health and pairing, from Fly and the relay. Also finishes an interrupted bootstrap (§2.3). */
export async function status(deps: CloudCliDeps): Promise<CloudStatus> {
  const config = requireConfig(deps);
  const app = hostAppName(config.name);
  const problems: string[] = [];
  const existing = await deps.fly.getApp(app);
  // An app (or host Sprite) of this name that is not this stack's is reported, and nothing on it is touched: no exec,
  // no bootstrap, no restart (second review, 2). On Sprites the adapter also refuses any guest access to it.
  const foreign = existing !== null && (existing.org !== config.fly.org || existing.network !== stackNetworkName(config.name));
  if (foreign) problems.push(`${app} exists in org "${existing.org}" on network "${existing.network}", not this stack's. Status read nothing from it and changed nothing.`);
  const machine = existing && !foreign ? await hostMachine(deps, config) : null;
  const ips = machine ? await deps.fly.listIps(app) : [];
  const publicIps = ips.filter((ip) => !/private/i.test(ip.type)).map((ip) => ip.address);
  // On Sprites the host has one route, on the shared IPv4 (§21.4, T6); anything else public is a problem.
  const sprites = config.workspaces.provider === 'sprites';
  const unexpectedIps = ips.filter((ip) => !/private/i.test(ip.type) && !(sprites && /shared/i.test(ip.type))).map((ip) => ip.address);
  if (unexpectedIps.length > 0) problems.push(`${app} has public IPs (${unexpectedIps.join(', ')}); the cloud host must have ${sprites ? 'only its shared route' : 'none'}.`);
  let code: string | null = null;
  let keyMatches: boolean | null = null;
  let keyId: string | null = null;
  const before = readMacCloudState(deps.dir);
  if (machine && machine.state !== 'started') {
    // Exec needs a running machine (Fly answers 412): report the state instead of failing.
    problems.push(`The cloud host machine is ${machine.state}. Its identity key can be read once it is started again.`);
  } else if (machine) {
    try {
      const key = await readIdentityKey(deps, app, machine.id, 3);
      code = pairingCode(key);
      keyMatches = before.execKey ? before.execKey === key : null;
      if (keyMatches === false) problems.push(`The identity key read through Fly exec (${code}) is not the one this Mac pinned (${pairingCode(before.execKey!)}).`);
      const id = await deps.fly.exec(app, machine.id, ['cat', '/data/vault-key-id']);
      keyId = id.exitCode === 0 ? id.stdout.trim() : null;
    } catch (err) {
      if ((err as { status?: unknown }).status !== 412) throw err;
      problems.push('The cloud host machine is restarting (Fly exec answered 412). Run sideboard cloud status again in a moment.');
    }
  }
  let relay: CloudStatus['relay'] = null;
  if (before.relay?.deviceId) {
    const rows = await listRemoteCloudHosts({ accountToken: deps.relay.accountToken, origin: deps.relay.origin, fetchImpl: deps.relay.fetchImpl });
    const row = rows.find((r) => r.deviceId === before.relay!.deviceId);
    relay = row ? { deviceId: row.deviceId, online: row.online, ownerBound: row.ownerBound } : null;
    if (!row) problems.push('The relay no longer lists this cloud host (locked or destroyed).');
  }
  // A stopped host Sprite is left stopped (review 9): finishing a bootstrap reads its env and may restart it, either of
  // which would wake a host that Lock stopped. A Machine is converged as before.
  const asleep = sprites && machine !== null && machine.state !== 'started';
  if (machine && !asleep && (await finishBootstrap(deps, config)) === 'waiting') deps.out('Waiting for approval on the Mac that deployed it.');
  if (sprites && deps.sprites) problems.push(...(await (await import('./deploy-sprites.js')).spritesStatusProblems({ ...deps, sprites: deps.sprites }, config)));
  const after = readMacCloudState(deps.dir);
  return {
    name: config.name,
    release: config.release,
    hostRelease: machine?.metadata['sideboard-release'] ?? null,
    app,
    machine: machine ? { id: machine.id, state: machine.state, image: machine.image } : null,
    publicIps,
    relay,
    code,
    keyMatches,
    ownerSecret: after.ownerSecretState ?? 'none',
    vaultKeyId: keyId,
    automations: automationStatus(config, after.stack?.sprites as Parameters<typeof automationStatus>[1], machine?.metadata['sideboard-release'] ?? null),
    problems,
  };
}

/**
 * `destroy` (§9.1). Typed confirmation, then only if the app is this stack's
 * (same org, same network, and every machine labelled for this stack): delete
 * the Fly app and wait until Fly has (it answers 202 Accepted), then forget the
 * device on the relay, then reset local state. Each step can be retried: the
 * state is kept until the relay has forgotten the device.
 */
export async function destroy(deps: CloudCliDeps, confirm: string): Promise<void> {
  // Lenient (third review, 3): destroy never depends on settings only deploy uses.
  const config = requireConfig(deps, { teardown: true });
  if (confirm !== config.name) throw new Error(`Type the stack name (${config.name}) to destroy it.`);
  // Sprites first (review blocker 4): the stack's Sprites, Connectors and roots, while the root ids are still on this
  // Mac. A failure stops here with everything kept, so `destroy` again retries.
  const gone = await destroySpritesStack(deps.dir ?? macCloudDir(), deps.sprites ?? defaultSpritesMacDeps());
  if (gone.destroyed.length) deps.out(`Destroyed ${gone.destroyed.length} Sprite(s); the stack's Sprites tokens and Connectors are revoked.`);
  if (gone.skipped) deps.out(gone.skipped);
  const app = hostAppName(config.name);
  const existing = await deps.fly.getApp(app);
  if (existing) {
    const machines = await deps.fly.listMachines(app);
    const ours = existing.org === config.fly.org && existing.network === stackNetworkName(config.name) && machines.every((m) => m.metadata[STACK_LABEL] === config.name);
    if (!ours) throw new Error(`${app} in org "${existing.org}" is not this stack’s (org, network or machine labels differ). Nothing was deleted.`);
    await deps.fly.deleteApp(app);
    for (let i = 0; (await deps.fly.getApp(app)) !== null; i++) {
      if (i >= 60) throw new Error(`Fly is still deleting ${app}. Run sideboard cloud destroy again.`);
      await (deps.sleep ?? ((t: number) => new Promise((r) => setTimeout(r, t))))(1000);
    }
  }
  // S2b: the workspaces app goes too (its machines and volumes with it), after the same ownership check.
  const wsApp = `${config.name}-workspaces`;
  const ws = await deps.fly.getApp(wsApp);
  if (ws) {
    const machines = await deps.fly.listMachines(wsApp);
    const ours = ws.org === config.fly.org && ws.network === stackNetworkName(config.name) && machines.every((m) => m.metadata[STACK_LABEL] === config.name);
    if (!ours) throw new Error(`${wsApp} is not this stack’s (org, network or machine labels differ). The host app is gone; the workspaces app was left alone.`);
    await deps.fly.deleteApp(wsApp);
    const token = readMacCloudState(deps.dir).stack?.flyToken as { id?: string } | undefined;
    if (token?.id && deps.tokens) await deps.tokens.revokeToken(token.id).catch(() => deps.out(`Revoke the workspaces-app token yourself: fly tokens revoke ${token.id}`));
  }
  const state = readMacCloudState(deps.dir);
  if (state.relay?.deviceId) {
    try {
      await forgetRemoteCloudHost({ accountToken: deps.relay.accountToken, origin: deps.relay.origin, deviceId: state.relay.deviceId, fetchImpl: deps.relay.fetchImpl });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!/cloud host not found/.test(message)) throw new Error(`Deleted ${app}, but the relay did not forget the cloud device (${message}). Run sideboard cloud destroy again.`);
    }
  }
  updateMacCloudState((s): MacCloudState => ({ v: 1, client: { ...s.client, pinnedHostKey: null, outbox: [] } }), deps.dir);
  forgetRetiredConnectionTokens();
  deps.out(`Destroyed ${app}. The relay forgot the cloud device. Fly keeps the volume's snapshots only until their retention ends (§7).`);
}

export const vaultKeyName = (generation: number) => (generation === 0 ? VAULT_KEY_ENV : `${VAULT_KEY_ENV}_${generation}`);
const generationOf = (name: string) => Number(/_(\d+)$/.exec(name)?.[1] ?? 0);

/**
 * `rotate vault-key` (§6.3, §7). Keys carry a generation; the host uses the
 * highest and re-encrypts from any older one present. Steps: set generation
 * n+1, update the machine, check through exec that the host runs on it, then
 * unset every older generation and update again. A rotation interrupted at any
 * step is finished by the next run (two generations present means: finish,
 * never add a third). The old key then exists nowhere, so vault copies in
 * older host snapshots cannot be read. This Mac never holds a vault key.
 */
export async function rotateVaultKey(deps: CloudCliDeps): Promise<string> {
  const config = requireConfig(deps);
  const app = hostAppName(config.name);
  if (!(await hostMachine(deps, config))) throw new Error('No cloud host machine to rotate.');
  const sleep = deps.sleep ?? ((t: number) => new Promise((r) => setTimeout(r, t)));
  const waitFor = async (generation: number, id?: string) => {
    for (let i = 0; i < 60; i++) {
      const machine = await hostMachine(deps, config);
      try {
        const got = machine ? await deps.fly.exec(app, machine.id, ['cat', '/data/vault-key-id']) : null;
        const [gen, keyId] = (got?.stdout.trim() ?? '').split(':');
        if (got?.exitCode === 0 && Number(gen) === generation && (!id || keyId === id)) return keyId!;
      } catch {
        // 412 while the machine restarts: try again.
      }
      await sleep(1000);
    }
    throw new Error(`The cloud host did not come up on vault key generation ${generation}. Nothing older was removed; run rotate again.`);
  };
  const present = (await deps.fly.listSecrets(app)).filter(isVaultKeyName).map(generationOf).sort((a, b) => a - b);
  let target = present[present.length - 1] ?? 0;
  let expected: string | undefined;
  if (present.length <= 1) {
    // Start a rotation. With two generations present, finish the one in progress instead.
    target += 1;
    const next = randomBytes(32);
    expected = vaultKeyId(next);
    await restartWithPending(deps, config, await deps.fly.setSecrets(app, { [vaultKeyName(target)]: next.toString('hex') }));
  } else {
    await restartWithPending(deps, config, undefined);
  }
  const id = await waitFor(target, expected);
  const older = present.filter((g) => g !== target).map(vaultKeyName);
  if (older.length > 0) await restartWithPending(deps, config, await deps.fly.unsetSecrets(app, older));
  await waitFor(target, id);
  deps.out(`Rotated the vault key (generation ${target}, id ${id}). Copies of the vault in older host snapshots can no longer be read.`);
  // The same `generation:id` form status reports from /data/vault-key-id.
  return `${target}:${id}`;
}

export { readStackConfig, OWNER_SECRET_ENV };
