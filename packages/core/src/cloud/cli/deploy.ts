import { randomBytes } from 'node:crypto';
import { enrollRemoteCloudHost, listRemoteCloudHosts, relayCloudFeatures } from '../../relay/cloud-http.js';
import { CLOUD_RELAY_FEATURES } from '../../relay/cloud-protocol.js';
import { generateOwnerSecret, isPublicKey, pairingCode } from '../keys.js';
import { consumeOwnerSecret, readMacCloudState, updateMacCloudState } from '../mac-state.js';
import { HOST_SIZES, readStackConfig, type StackConfig } from '../stack-config.js';
import { hostAppName, stackNetworkName, STACK_LABEL, type FlyApi, type FlyMachine, type FlyMachineSpec } from '../fly/fly-api.js';

/**
 * `sideboard cloud deploy` (docs/system/self-hosted-cloud.md §2.3, §9.1): an
 * idempotent converge of the cloud host only (S1c). Each step checks Fly first
 * and does nothing when it is already done. The order that matters:
 * - the identity key is read back through Fly's exec endpoint with the
 *   person's own token, never through the relay or logs;
 * - the owner secret is unset only after the relay committed `owner-bound`
 *   (the desktop records it in state.json, and the relay listing agrees).
 */

export type CloudCliDeps = {
  fly: FlyApi;
  relay: { origin: string; relayUrl: string; accountToken: string; fetchImpl?: typeof fetch };
  /** `ghcr.io/<owner>/sideboard-cloud-host@sha256:…` for a release (T10). */
  resolveImage: (release: string) => Promise<string>;
  dir?: string;
  out: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

export const OWNER_SECRET_ENV = 'SIDEBOARD_CLOUD_OWNER_SECRET';
export const ENROLL_TOKEN_ENV = 'SIDEBOARD_CLOUD_ENROLL_TOKEN';
export const VAULT_KEY_ENV = 'SIDEBOARD_CLOUD_VAULT_KEY';
const VOLUME = 'host_data';
/** If the desktop stops mid-approval, the CLI unsets the secret this long after the commit anyway. */
export const APPROVAL_GRACE_MS = 2 * 60_000;

const wait = (deps: CloudCliDeps, ms: number) => (deps.sleep ?? ((t) => new Promise((r) => setTimeout(r, t))))(ms);

export function requireConfig(deps: CloudCliDeps): StackConfig {
  const config = readStackConfig(deps.dir);
  if (!config) throw new Error('No ~/.sideboard/cloud/stack.toml. Run sideboard cloud init first.');
  return config;
}

export async function checkRelay(deps: CloudCliDeps): Promise<void> {
  const features = await relayCloudFeatures(deps.relay.origin, deps.relay.fetchImpl);
  const missing = CLOUD_RELAY_FEATURES.filter((f) => !features.includes(f));
  if (missing.length > 0) {
    throw new Error(`This Mac's relay does not support cloud hosts (missing ${missing.join(', ')}). Upgrade the relay first.`);
  }
  if (!deps.relay.accountToken) throw new Error('Sign in under Settings → Remote first: the cloud host enrolls on that account.');
}

export async function hostMachine(deps: CloudCliDeps, config: StackConfig): Promise<FlyMachine | null> {
  const machines = await deps.fly.listMachines(hostAppName(config.name));
  return machines.find((m) => m.metadata[STACK_LABEL] === config.name && m.state !== 'destroyed') ?? null;
}

/** Read the identity key through Fly exec (§2.3). Retries while the host makes it at first boot. */
export async function readIdentityKey(deps: CloudCliDeps, app: string, machineId: string, attempts = 60): Promise<string> {
  for (let i = 0; i < attempts; i++) {
    const result = await deps.fly.exec(app, machineId, ['cat', '/data/identity.pub']);
    const key = result.stdout.trim();
    if (result.exitCode === 0 && isPublicKey(key)) return key;
    await wait(deps, 1000);
  }
  throw new Error('The cloud host did not write its identity key. Check sideboard cloud logs host.');
}

async function relayRow(deps: CloudCliDeps, deviceId: string) {
  const rows = await listRemoteCloudHosts({ accountToken: deps.relay.accountToken, origin: deps.relay.origin, fetchImpl: deps.relay.fetchImpl });
  return rows.find((r) => r.deviceId === deviceId) ?? null;
}

/**
 * Finish the bootstrap after the commit point: drop the Mac's copy, then unset
 * the Fly secret and restart the host so it no longer has it. Idempotent; run
 * by `deploy` and, if the CLI stopped before it, by the next `status` (§2.3).
 */
export async function finishBootstrap(deps: CloudCliDeps, config: StackConfig): Promise<'done' | 'waiting' | 'nothing'> {
  const state = readMacCloudState(deps.dir);
  if (!state.relay?.deviceId) return 'nothing';
  const app = hostAppName(config.name);
  const secrets = await deps.fly.listSecrets(app);
  const pending = secrets.includes(OWNER_SECRET_ENV) || secrets.includes(ENROLL_TOKEN_ENV) || state.ownerSecretState === 'set';
  if (!pending) return 'nothing';
  const row = await relayRow(deps, state.relay.deviceId);
  if (!state.ownerBound || !row?.ownerBound) return 'waiting';
  // The commit has passed. Let the desktop finish its approval before the restart.
  const now = (deps.now ?? Date.now)();
  if (!state.approvedAt && now - state.ownerBound.relayAckAt < APPROVAL_GRACE_MS) return 'waiting';
  if (state.ownerSecretState !== 'consumed') consumeOwnerSecret(deps.dir);
  const names = [OWNER_SECRET_ENV, ENROLL_TOKEN_ENV].filter((n) => secrets.includes(n));
  if (names.length > 0) {
    const version = await deps.fly.unsetSecrets(app, names);
    const machine = await hostMachine(deps, config);
    if (machine) await deps.fly.restartMachine(app, machine.id, version);
  }
  deps.out('The owner secret is unset on Fly and gone from this Mac.');
  return 'done';
}

export async function deploy(deps: CloudCliDeps, opts: { rePair?: boolean; waitForApprovalMs?: number } = {}): Promise<{ code: string; approved: boolean }> {
  const config = requireConfig(deps);
  await checkRelay(deps);
  const who = await deps.fly.whoami();
  if (!who.orgs.includes(config.fly.org)) throw new Error(`Your Fly login cannot use org "${config.fly.org}".`);
  const app = hostAppName(config.name);
  const network = stackNetworkName(config.name);

  const existing = await deps.fly.getApp(app);
  if (!existing) {
    deps.out(`Creating ${app} on its own private network ${network}.`);
    await deps.fly.createApp({ name: app, org: config.fly.org, network });
  } else if (existing.network !== network) {
    throw new Error(`${app} exists on network "${existing.network}", not ${network}. Destroy it or pick another stack name.`);
  }

  let state = readMacCloudState(deps.dir);
  const secrets: Record<string, string> = {};
  let machine = await hostMachine(deps, config);
  if (!state.relay?.deviceId) {
    if (machine) throw new Error(`${app} already has a cloud host this Mac did not enroll. Run sideboard cloud destroy first.`);
    const enrollment = await enrollRemoteCloudHost({ accountToken: deps.relay.accountToken, origin: deps.relay.origin, label: config.name, fetchImpl: deps.relay.fetchImpl });
    secrets[ENROLL_TOKEN_ENV] = enrollment.enrollToken;
    state = updateMacCloudState((s) => ({ ...s, name: config.name, relay: { deviceId: enrollment.deviceId, relayUrl: deps.relay.relayUrl, origin: deps.relay.origin } }), deps.dir);
  }

  const have = await deps.fly.listSecrets(app);
  if (!have.includes(VAULT_KEY_ENV)) secrets[VAULT_KEY_ENV] = randomBytes(32).toString('hex');
  if (opts.rePair) {
    const row = await relayRow(deps, state.relay!.deviceId);
    if (state.ownerBound || row?.ownerBound) throw new Error('This cloud host is already approved. Re-pair works only before the first approval; recovery after it is Lock and destroy.');
  }
  if ((!state.ownerBound && !state.ownerSecret) || opts.rePair) {
    const ownerSecret = generateOwnerSecret();
    state = updateMacCloudState((s) => ({ ...s, ownerSecret, ownerSecretState: 'set' }), deps.dir);
    secrets[OWNER_SECRET_ENV] = ownerSecret;
  }
  const secretsVersion = Object.keys(secrets).length > 0 ? await deps.fly.setSecrets(app, secrets) : undefined;

  const volumes = await deps.fly.listVolumes(app);
  if (!volumes.some((v) => v.name === VOLUME)) {
    // Scheduled snapshots off and 1-day retention, set at creation (§7).
    await deps.fly.createVolume(app, { name: VOLUME, region: config.fly.region, sizeGb: 1 });
  }

  const image = await deps.resolveImage(config.release);
  if (!/@sha256:[0-9a-f]{64}$/.test(image)) throw new Error(`The image for ${config.release} is not pinned by digest.`);
  if (!machine) {
    const size = HOST_SIZES[config.host.size];
    const spec: FlyMachineSpec = {
      name: `${config.name}-host`,
      region: config.fly.region,
      image,
      env: {
        SIDEBOARD_CLOUD_RELAY_URL: state.relay!.relayUrl,
        SIDEBOARD_CLOUD_DEVICE_ID: state.relay!.deviceId,
        SIDEBOARD_CLOUD_LABEL: config.name,
        SIDEBOARD_CLOUD_DATA_DIR: '/data',
      },
      guest: { cpuKind: size.cpuKind, cpus: size.cpus, memoryMb: size.memoryMb },
      mount: { volume: VOLUME, path: '/data' },
      metadata: { [STACK_LABEL]: config.name, 'sideboard-role': 'host', 'sideboard-release': config.release },
      services: [],
      restart: 'always',
    };
    machine = await deps.fly.createMachine(app, spec, secretsVersion);
  } else if (secretsVersion !== undefined) {
    await deps.fly.restartMachine(app, machine.id, secretsVersion);
  }
  await deps.fly.waitMachine(app, machine.id, 'started', 120);
  updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), app, machineId: machine!.id, image, release: config.release } }), deps.dir);

  const key = await readIdentityKey(deps, app, machine.id);
  const pinned = readMacCloudState(deps.dir).execKey;
  if (pinned && pinned !== key) {
    throw new Error(`The cloud host identity key changed (${pairingCode(pinned)} → ${pairingCode(key)}). Do not approve; run sideboard cloud status and look into it.`);
  }
  updateMacCloudState((s) => ({ ...s, execKey: key }), deps.dir);
  const code = pairingCode(key);
  if (readMacCloudState(deps.dir).ownerBound) {
    deps.out(`Your cloud host is approved (${code}).`);
    await finishBootstrap(deps, config);
    return { code, approved: true };
  }
  deps.out(`Approve when your Mac shows ${code}`);
  const until = (deps.now ?? Date.now)() + (opts.waitForApprovalMs ?? 10 * 60_000);
  while ((deps.now ?? Date.now)() < until) {
    if ((await finishBootstrap(deps, config)) === 'done') return { code, approved: true };
    await wait(deps, 2000);
  }
  deps.out('Still waiting for approval. After you approve on this Mac, run sideboard cloud status to finish.');
  return { code, approved: false };
}
