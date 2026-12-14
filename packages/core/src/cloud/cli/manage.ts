import { randomBytes } from 'node:crypto';
import { forgetRemoteCloudHost, listRemoteCloudHosts } from '../../relay/cloud-http.js';
import { pairingCode } from '../keys.js';
import { readMacCloudState, updateMacCloudState, type MacCloudState } from '../mac-state.js';
import { vaultKeyId } from '../host/host-store.js';
import { defaultStackConfig, readStackConfig, writeStackConfig, type StackConfig } from '../stack-config.js';
import { hostAppName, stackNetworkName } from '../fly/fly-api.js';
import { checkRelay, finishBootstrap, hostMachine, OWNER_SECRET_ENV, readIdentityKey, requireConfig, VAULT_KEY_ENV, type CloudCliDeps } from './deploy.js';

/**
 * `sideboard cloud init | plan | status | destroy | rotate vault-key`
 * (docs/system/self-hosted-cloud.md §9.1). `deploy`, `rotate` and `destroy`
 * are human-only: the CLI wiring refuses them without a TTY.
 */

export const HOST_MONTHLY_USD = 2.34;
const NEXT_KEY_ENV = 'SIDEBOARD_CLOUD_VAULT_KEY_NEXT';

export async function init(
  deps: CloudCliDeps,
  input: { name: string; org: string; region?: string; release: string },
): Promise<StackConfig> {
  await checkRelay(deps);
  const who = await deps.fly.whoami();
  if (!who.orgs.includes(input.org)) throw new Error(`Your Fly token cannot use org "${input.org}". Orgs: ${who.orgs.join(', ')}`);
  if (input.org === 'personal') {
    // T3d: a deploy token can manage the org's WireGuard tunnels. A dedicated org holds only the stack.
    deps.out('Warning: "personal" is a shared org. A stolen host token might reach its WireGuard network (T3d). A dedicated Fly org for the stack is recommended.');
  }
  const config = defaultStackConfig(input);
  writeStackConfig(config, deps.dir);
  deps.out(`Wrote ~/.sideboard/cloud/stack.toml for ${input.name}.`);
  await plan(deps);
  return config;
}

export type PlanRow = { step: string; done: boolean };

export async function plan(deps: CloudCliDeps): Promise<PlanRow[]> {
  const config = requireConfig(deps);
  const app = hostAppName(config.name);
  const exists = await deps.fly.getApp(app);
  const state = readMacCloudState(deps.dir);
  const secrets = exists ? await deps.fly.listSecrets(app) : [];
  const volumes = exists ? await deps.fly.listVolumes(app) : [];
  const machine = exists ? await hostMachine(deps, config) : null;
  const rows: PlanRow[] = [
    { step: `App ${app} on network ${stackNetworkName(config.name)}`, done: Boolean(exists) },
    { step: 'Relay enrollment (cloud device)', done: Boolean(state.relay?.deviceId) },
    { step: 'Vault key (Fly secret)', done: secrets.includes(VAULT_KEY_ENV) },
    { step: 'Volume host_data (1 GB, no scheduled snapshots)', done: volumes.some((v) => v.name === 'host_data') },
    { step: `Cloud host machine (${config.host.size}, release ${config.release}, no public port)`, done: Boolean(machine) },
    { step: 'Approved from this Mac', done: Boolean(state.ownerBound) },
  ];
  for (const row of rows) deps.out(`${row.done ? '✓' : '·'} ${row.step}`);
  deps.out(`Estimate: $${HOST_MONTHLY_USD.toFixed(2)} a month for the cloud host (shared-cpu-1x 256 MB and its volume).`);
  return rows;
}

export type CloudStatus = {
  name: string;
  release: string;
  app: string;
  machine: { id: string; state: string; image: string } | null;
  publicIps: string[];
  relay: { deviceId: string; online: boolean; ownerBound: boolean } | null;
  code: string | null;
  keyMatches: boolean | null;
  ownerSecret: 'set' | 'consumed' | 'none';
  vaultKeyId: string | null;
  problems: string[];
};

/** Health and pairing, from Fly and the relay. Also finishes an interrupted bootstrap (§2.3). */
export async function status(deps: CloudCliDeps): Promise<CloudStatus> {
  const config = requireConfig(deps);
  const app = hostAppName(config.name);
  const problems: string[] = [];
  const machine = (await deps.fly.getApp(app)) ? await hostMachine(deps, config) : null;
  const ips = machine ? await deps.fly.listIps(app) : [];
  const publicIps = ips.filter((ip) => !/private/i.test(ip.type)).map((ip) => ip.address);
  if (publicIps.length > 0) problems.push(`${app} has public IPs (${publicIps.join(', ')}); the cloud host must have none.`);
  let code: string | null = null;
  let keyMatches: boolean | null = null;
  let keyId: string | null = null;
  const before = readMacCloudState(deps.dir);
  if (machine) {
    const key = await readIdentityKey(deps, app, machine.id, 3);
    code = pairingCode(key);
    keyMatches = before.execKey ? before.execKey === key : null;
    if (keyMatches === false) problems.push(`The identity key read through Fly exec (${code}) is not the one this Mac pinned (${pairingCode(before.execKey!)}).`);
    const id = await deps.fly.exec(app, machine.id, ['cat', '/data/vault-key-id']);
    keyId = id.exitCode === 0 ? id.stdout.trim() : null;
  }
  let relay: CloudStatus['relay'] = null;
  if (before.relay?.deviceId) {
    const rows = await listRemoteCloudHosts({ accountToken: deps.relay.accountToken, origin: deps.relay.origin, fetchImpl: deps.relay.fetchImpl });
    const row = rows.find((r) => r.deviceId === before.relay!.deviceId);
    relay = row ? { deviceId: row.deviceId, online: row.online, ownerBound: row.ownerBound } : null;
    if (!row) problems.push('The relay no longer lists this cloud host (locked or destroyed).');
  }
  if (machine && (await finishBootstrap(deps, config)) === 'waiting') deps.out('Waiting for approval on the Mac that deployed it.');
  const after = readMacCloudState(deps.dir);
  return {
    name: config.name,
    release: config.release,
    app,
    machine: machine ? { id: machine.id, state: machine.state, image: machine.image } : null,
    publicIps,
    relay,
    code,
    keyMatches,
    ownerSecret: after.ownerSecretState ?? 'none',
    vaultKeyId: keyId,
    problems,
  };
}

/** Typed confirmation, then: forget on the relay, delete the Fly app (machines and volume), reset local state. */
export async function destroy(deps: CloudCliDeps, confirm: string): Promise<void> {
  const config = requireConfig(deps);
  if (confirm !== config.name) throw new Error(`Type the stack name (${config.name}) to destroy it.`);
  const state = readMacCloudState(deps.dir);
  if (state.relay?.deviceId) {
    try {
      await forgetRemoteCloudHost({ accountToken: deps.relay.accountToken, origin: deps.relay.origin, deviceId: state.relay.deviceId, fetchImpl: deps.relay.fetchImpl });
    } catch (err) {
      deps.out(`The relay did not forget it (${err instanceof Error ? err.message : String(err)}); continuing.`);
    }
  }
  const app = hostAppName(config.name);
  if (await deps.fly.getApp(app)) await deps.fly.deleteApp(app);
  updateMacCloudState((s): MacCloudState => ({ v: 1, client: { ...s.client, pinnedHostKey: null, outbox: [] } }), deps.dir);
  deps.out(`Destroyed ${app}. The relay forgot the cloud device. Fly keeps the volume's snapshots only until their retention ends (§7).`);
}

/**
 * `rotate vault-key` (§6.3, §7): the old key leaves Fly secrets, so vault
 * copies in older host snapshots become unreadable. The new key exists only in
 * this command's memory and in Fly secrets.
 */
export async function rotateVaultKey(deps: CloudCliDeps): Promise<string> {
  const config = requireConfig(deps);
  const app = hostAppName(config.name);
  const machine = await hostMachine(deps, config);
  if (!machine) throw new Error('No cloud host machine to rotate.');
  const next = randomBytes(32);
  const want = vaultKeyId(next);
  const hex = next.toString('hex');
  const check = async () => {
    for (let i = 0; i < 60; i++) {
      const got = await deps.fly.exec(app, machine.id, ['cat', '/data/vault-key-id']);
      if (got.exitCode === 0 && got.stdout.trim() === want) return;
      await (deps.sleep ?? ((t: number) => new Promise((r) => setTimeout(r, t))))(1000);
    }
    throw new Error('The cloud host did not re-encrypt with the new key. The old key is still set; nothing was removed.');
  };
  await deps.fly.restartMachine(app, machine.id, await deps.fly.setSecrets(app, { [NEXT_KEY_ENV]: hex }));
  await check();
  await deps.fly.setSecrets(app, { [VAULT_KEY_ENV]: hex });
  await deps.fly.restartMachine(app, machine.id, await deps.fly.unsetSecrets(app, [NEXT_KEY_ENV]));
  await check();
  deps.out(`Rotated the vault key (id ${want}). Copies of the vault in older host snapshots can no longer be read.`);
  return want;
}

export { readStackConfig, OWNER_SECRET_ENV };
