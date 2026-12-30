import { randomBytes } from 'node:crypto';
import { enrollRemoteCloudHost, listRemoteCloudHosts, relayCloudFeatures, setRemoteCloudBootstrap } from '../../relay/cloud-http.js';
import { CLOUD_RELAY_FEATURES } from '../../relay/cloud-protocol.js';
import { bootstrapKeyPair, generateOwnerSecret, isPublicKey, pairingCode } from '../keys.js';
import { consumeOwnerSecret, readMacCloudState, updateMacCloudState } from '../mac-state.js';
import { HOST_SIZES, readStackConfig, type StackConfig, type StackConfigReadOptions } from '../stack-config.js';
import { hostAppName, stackNetworkName, STACK_LABEL, type FlyApi, type FlyMachine, type FlyMachineSpec } from '../fly/fly-api.js';
import type { FlyTokens } from './workspaces.js';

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
  /** S2b: token mint, list and revoke through flyctl, and the workspace image for a release. */
  tokens?: FlyTokens;
  resolveWorkspaceImage?: (release: string) => Promise<string>;
  /** `upgrade`: how long a restarted host has to come back (default {@link HOST_START_WAIT_S}). */
  startWaitS?: number;
  /** `upgrade` sets it: run right before a step that restarts the host, or commits settings its restart picks up. It throws to refuse. */
  beforeHostRestart?: () => Promise<void>;
  /** The command a message names to finish what this run started. Unset: `deploy --workspaces`. */
  finishWith?: string;
  /** Called once the workspace settings are on the host, whether or not its restart then works. */
  onSettingsWritten?: () => void;
  /** Sprites (§21.3, cli/deploy-sprites.ts): the person's Fly login, the Sprites API and the workspace bundle. */
  sprites?: import('./deploy-sprites.js').SpritesDeployDeps;
};

export const OWNER_SECRET_ENV = 'SIDEBOARD_CLOUD_OWNER_SECRET';
export const ENROLL_TOKEN_ENV = 'SIDEBOARD_CLOUD_ENROLL_TOKEN';
export const VAULT_KEY_ENV = 'SIDEBOARD_CLOUD_VAULT_KEY';
const VOLUME = 'host_data';
/** If the desktop stops mid-approval, the CLI unsets the secret this long after the commit anyway. */
export const APPROVAL_GRACE_MS = 2 * 60_000;

const wait = (deps: CloudCliDeps, ms: number) => (deps.sleep ?? ((t) => new Promise((r) => setTimeout(r, t))))(ms);

export function requireConfig(deps: CloudCliDeps, opts: StackConfigReadOptions = {}): StackConfig {
  const config = readStackConfig(deps.dir, opts);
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

/** A first start unpacks and boots the host: it can take more than two minutes. */
export const HOST_START_WAIT_S = 300;
const HOST_START_TICK_S = 15;

/** Wait for the cloud host to start, saying so while it does. */
export async function waitHostStarted(deps: CloudCliDeps, app: string, machineId: string, version?: string, seconds = deps.startWaitS ?? HOST_START_WAIT_S): Promise<void> {
  deps.out(`Waiting for the cloud host to start (up to ${seconds} s)…`);
  let waited = 0;
  const tick = setInterval(() => deps.out(`Still waiting for the cloud host (${(waited += HOST_START_TICK_S)} s)…`), HOST_START_TICK_S * 1000);
  try {
    await deps.fly.waitMachine(app, machineId, 'started', seconds, version);
  } finally {
    clearInterval(tick);
  }
}

/**
 * Read the identity key through Fly exec (§2.3). Retries while the host makes it
 * at first boot, and through a 412 while the machine restarts.
 */
export async function readIdentityKey(deps: CloudCliDeps, app: string, machineId: string, attempts = 60): Promise<string> {
  for (let i = 0; i < attempts; i++) {
    try {
      const result = await deps.fly.exec(app, machineId, ['cat', '/data/identity.pub']);
      const key = result.stdout.trim();
      if (result.exitCode === 0 && isPublicKey(key)) return key;
    } catch (err) {
      if ((err as { status?: unknown }).status !== 412) throw err;
    }
    await wait(deps, 1000);
  }
  throw new Error('The cloud host did not write its identity key. Run sideboard cloud status, then deploy again.');
}

async function relayRow(deps: CloudCliDeps, deviceId: string) {
  const rows = await listRemoteCloudHosts({ accountToken: deps.relay.accountToken, origin: deps.relay.origin, fetchImpl: deps.relay.fetchImpl });
  return rows.find((r) => r.deviceId === deviceId) ?? null;
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/**
 * Record a secrets version Fly returned, in the same breath as the change:
 * the machine must reach it, and nothing between the change and the machine
 * update may lose it.
 */
export function noteSecretsVersion(deps: CloudCliDeps, version: number | undefined): void {
  if (version === undefined) return;
  updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), secretsVersion: Math.max(version, num(s.stack?.secretsVersion)) } }), deps.dir);
}

/**
 * Converge the machine on state (§2.3). It is updated when its env names
 * another device or relay than state (a renewed enrollment), when state holds
 * a newer secrets version than the machine was last given, or when `force`.
 * What the machine was given is recorded only after the update succeeds, so a
 * failed update is redone by the next `deploy` or `status`.
 */
export async function convergeMachine(deps: CloudCliDeps, config: StackConfig, opts: { force?: boolean; checked?: boolean } = {}): Promise<void> {
  const app = hostAppName(config.name);
  const machine = await hostMachine(deps, config);
  if (!machine) return;
  const state = readMacCloudState(deps.dir);
  const target = num(state.stack?.secretsVersion);
  const want = state.relay?.deviceId ? { SIDEBOARD_CLOUD_DEVICE_ID: state.relay.deviceId, SIDEBOARD_CLOUD_RELAY_URL: state.relay.relayUrl } : null;
  const have = want ? await deps.fly.getMachineEnv(app, machine.id) : {};
  const envDiffers = want !== null && Object.entries(want).some(([k, v]) => have[k] !== v);
  if (!opts.force && !envDiffers && target <= num(state.stack?.machineSecretsVersion)) return;
  if (!opts.checked) await deps.beforeHostRestart?.();
  const version = await deps.fly.restartMachine(app, machine.id, target || undefined, envDiffers ? want! : undefined);
  await waitHostStarted(deps, app, machine.id, version);
  updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), machineSecretsVersion: target } }), deps.dir);
}

/** After a secrets change: record its version, then update the machine. */
export async function restartWithPending(deps: CloudCliDeps, config: StackConfig, version: number | undefined): Promise<void> {
  noteSecretsVersion(deps, version);
  // Whoever changed the secrets asked `beforeHostRestart` before committing to it.
  await convergeMachine(deps, config, { force: true, checked: true });
}

/**
 * Finish the bootstrap after the commit point: drop the Mac's copy, then unset
 * the Fly secret and update the host so it no longer has it. Idempotent; run
 * by `deploy` and, if the CLI stopped before it, by the next `status` (§2.3).
 */
export async function finishBootstrap(deps: CloudCliDeps, config: StackConfig): Promise<'done' | 'waiting' | 'nothing'> {
  await convergeMachine(deps, config);
  const state = readMacCloudState(deps.dir);
  if (!state.relay?.deviceId) return 'nothing';
  const app = hostAppName(config.name);
  const secrets = await deps.fly.listSecrets(app);
  const pending = secrets.includes(OWNER_SECRET_ENV) || secrets.includes(ENROLL_TOKEN_ENV) || state.ownerSecretState === 'set';
  if (!pending) return 'nothing';
  const row = await relayRow(deps, state.relay.deviceId);
  if (!state.ownerBound || !row?.ownerBound) return 'waiting';
  // The commit has passed. Let the desktop finish its approval before the update.
  const now = (deps.now ?? Date.now)();
  if (!state.approvedAt && now - state.ownerBound.relayAckAt < APPROVAL_GRACE_MS) return 'waiting';
  if (state.ownerSecretState !== 'consumed') consumeOwnerSecret(deps.dir);
  const names = [OWNER_SECRET_ENV, ENROLL_TOKEN_ENV].filter((n) => secrets.includes(n));
  if (names.length > 0) await restartWithPending(deps, config, await deps.fly.unsetSecrets(app, names));
  deps.out('The owner secret is unset on Fly and gone from this Mac.');
  return 'done';
}

export const isVaultKeyName = (name: string) => /^SIDEBOARD_CLOUD_VAULT_KEY(?:_\d+)?$/.test(name);

/** The cloud workspaces half of `deploy --workspaces` and `upgrade`, for either provider. */
export async function convergeStackWorkspaces(deps: CloudCliDeps, config: StackConfig): Promise<void> {
  if (config.workspaces.provider === 'sprites') {
    if (!deps.sprites) throw new Error('Cloud workspaces on Sprites need the Sprites setup on this Mac.');
    if (!config.sprites.org) throw new Error('No Sprites org yet: run sideboard cloud init again with --sprites-org <slug> (`fly sprites api -o <fly-org> /v1/sprites` shows it as org.name), or set [sprites] org in stack.toml.');
    const { convergeSpritesWorkspaces } = await import('./deploy-sprites.js');
    await convergeSpritesWorkspaces({ ...deps, sprites: deps.sprites }, config);
    return;
  }
  if (!deps.tokens || !deps.resolveWorkspaceImage) throw new Error('Cloud workspaces need flyctl on this Mac (fly tokens).');
  const { convergeWorkspaces } = await import('./workspaces.js');
  await convergeWorkspaces({ ...deps, tokens: deps.tokens, resolveWorkspaceImage: deps.resolveWorkspaceImage }, config);
}

export async function deploy(deps: CloudCliDeps, opts: { rePair?: boolean; waitForApprovalMs?: number; workspaces?: boolean; hostEnv?: Record<string, string> } = {}): Promise<{ code: string; approved: boolean }> {
  const config = requireConfig(deps);
  for (const note of config.notices) deps.out(note);
  await checkRelay(deps);
  const who = await deps.fly.whoami();
  if (!who.orgs.includes(config.fly.org)) throw new Error(`Your Fly login cannot use org "${config.fly.org}".`);
  const app = hostAppName(config.name);
  const network = stackNetworkName(config.name);

  const existing = await deps.fly.getApp(app);
  if (existing && (existing.network !== network || existing.org !== config.fly.org)) {
    throw new Error(`${app} exists in org "${existing.org}" on network "${existing.network}", not this stack's. Pick another stack name.`);
  }
  // Before anything is created or enrolled: on Sprites this downloads the host bundle, which can take longer than
  // the relay's 10-minute enrollment token lasts.
  const image = await deps.resolveImage(config.release);
  if (!/@sha256:[0-9a-f]{64}$/.test(image)) throw new Error(`The image for ${config.release} is not pinned by digest.`);
  if (!existing) {
    deps.out(`Creating ${app} on its own private network ${network}.`);
    await deps.fly.createApp({ name: app, org: config.fly.org, network });
  }
  // Only after the ownership check above: a host this stack created whose setup an interrupted create left incomplete.
  else await deps.fly.prepareApp?.(app);
  // An update an earlier run could not finish (a renewed device id, a newer secrets version).
  await convergeMachine(deps, config);

  let state = readMacCloudState(deps.dir);
  let machine = await hostMachine(deps, config);
  // A host on another release keeps it (`upgrade` moves it), and workspaces never move ahead of their host.
  let behind = false;
  const maybeWorkspaces = async () => {
    if (!opts.workspaces) return;
    if (!behind) return convergeStackWorkspaces(deps, config);
    deps.out('Cloud workspaces were left as they are too: run sideboard cloud upgrade.');
  };
  // A second Mac re-pairs a host it did not deploy: it learns the device from the machine's env.
  if (!state.relay?.deviceId && machine) {
    if (!opts.rePair) throw new Error(`${app} already has a cloud host this Mac did not deploy. Run sideboard cloud deploy --re-pair here (before approval), or destroy it.`);
    const env = await deps.fly.getMachineEnv(app, machine.id);
    const deviceId = env.SIDEBOARD_CLOUD_DEVICE_ID ?? '';
    if (!deviceId || !(await relayRow(deps, deviceId))) throw new Error('That cloud host is not on this Mac’s relay account.');
    state = updateMacCloudState((s) => ({ ...s, name: config.name, relay: { deviceId, relayUrl: env.SIDEBOARD_CLOUD_RELAY_URL ?? deps.relay.relayUrl, origin: deps.relay.origin } }), deps.dir);
  }
  const row = state.relay?.deviceId ? await relayRow(deps, state.relay.deviceId) : null;
  if (opts.rePair && (state.ownerBound || row?.ownerBound)) {
    throw new Error('This cloud host is already approved. Re-pair works only before the first approval; recovery after it is Lock and destroy.');
  }
  const have = await deps.fly.listSecrets(app);
  const secrets: Record<string, string> = {};
  if (!have.some(isVaultKeyName)) secrets[VAULT_KEY_ENV] = randomBytes(32).toString('hex');

  // The owner secret: new on first deploy or re-pair; otherwise the one this Mac holds,
  // set again if Fly lost it (a run that stopped before Fly took it).
  let ownerSecret = state.ownerBound ? undefined : state.ownerSecret;
  if (!state.ownerBound && (!ownerSecret || opts.rePair)) ownerSecret = generateOwnerSecret();
  // Enroll when this Mac has no device yet, or the host never registered and its token expired.
  // An unexpired token is left alone: the host may be spending it right now.
  const expired = !row && !state.ownerBound && (state.relay?.enrollExpiresAt ?? 0) <= (deps.now ?? Date.now)();
  let enrollment: { deviceId: string; enrollToken: string; expiresAt: number } | null = null;
  if (!state.relay?.deviceId || expired) {
    if (!ownerSecret) throw new Error('This cloud host is approved but no longer on the relay. Run sideboard cloud destroy, then deploy again.');
    enrollment = await enrollRemoteCloudHost({ accountToken: deps.relay.accountToken, origin: deps.relay.origin, label: config.name, bootstrapKey: bootstrapKeyPair(ownerSecret).publicKey, fetchImpl: deps.relay.fetchImpl });
    secrets[ENROLL_TOKEN_ENV] = enrollment.enrollToken;
  } else if (ownerSecret && ownerSecret !== state.ownerSecret) {
    // Re-pair, or a secret this Mac lost: move the relay's owner-bound anchor first.
    await setRemoteCloudBootstrap({ accountToken: deps.relay.accountToken, origin: deps.relay.origin, deviceId: state.relay!.deviceId, bootstrapKey: bootstrapKeyPair(ownerSecret).publicKey, fetchImpl: deps.relay.fetchImpl });
  }
  if (ownerSecret && (enrollment || ownerSecret !== state.ownerSecret || !have.includes(OWNER_SECRET_ENV))) secrets[OWNER_SECRET_ENV] = ownerSecret;

  // Fly first, then this Mac: a run that dies in between leaves nothing this Mac believes Fly has.
  const secretsVersion = Object.keys(secrets).length > 0 ? await deps.fly.setSecrets(app, secrets) : undefined;
  state = updateMacCloudState(
    (s) => ({
      ...s,
      name: config.name,
      ...(secretsVersion !== undefined ? { stack: { ...(s.stack ?? {}), secretsVersion: Math.max(secretsVersion, num(s.stack?.secretsVersion)) } } : {}),
      ...(enrollment ? { relay: { deviceId: enrollment.deviceId, relayUrl: deps.relay.relayUrl, origin: deps.relay.origin, enrollExpiresAt: enrollment.expiresAt } } : {}),
      ...(ownerSecret ? { ownerSecret, ownerSecretState: 'set' as const } : {}),
    }),
    deps.dir,
  );

  const volumes = await deps.fly.listVolumes(app);
  if (!volumes.some((v) => v.name === VOLUME)) {
    // Scheduled snapshots off and 1-day retention, set at creation (§7).
    await deps.fly.createVolume(app, { name: VOLUME, region: config.fly.region, sizeGb: 1 });
  }

  const env = { SIDEBOARD_CLOUD_RELAY_URL: state.relay!.relayUrl, SIDEBOARD_CLOUD_DEVICE_ID: state.relay!.deviceId };
  if (!machine) {
    const size = HOST_SIZES[config.host.size];
    const spec: FlyMachineSpec = {
      name: `${config.name}-host`,
      region: config.fly.region,
      image,
      // `hostEnv`: `deploy --recover` boots the new host with its adoption pending, so it admits nothing yet (§18.5).
      env: { ...env, ...(opts.hostEnv ?? {}), SIDEBOARD_CLOUD_LABEL: config.name, SIDEBOARD_CLOUD_DATA_DIR: '/data' },
      guest: { cpuKind: size.cpuKind, cpus: size.cpus, memoryMb: size.memoryMb },
      mount: { volume: VOLUME, path: '/data' },
      metadata: { [STACK_LABEL]: config.name, 'sideboard-role': 'host', 'sideboard-release': config.release },
      services: [],
      restart: 'always',
    };
    const target = num(state.stack?.secretsVersion);
    machine = await deps.fly.createMachine(app, spec, target || undefined);
    await waitHostStarted(deps, app, machine.id);
    updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), machineSecretsVersion: target } }), deps.dir);
  } else {
    await convergeMachine(deps, config);
    const runs = machine.metadata['sideboard-release'] ?? '';
    behind = Boolean(runs) && runs !== config.release;
    if (machine.image !== image) {
      const what = behind ? `runs release ${runs}; stack.toml asks for ${config.release}` : `runs another build of release ${config.release}`;
      deps.out(`Your cloud host ${what}. Its code was not changed: run sideboard cloud upgrade.`);
    }
  }
  // What is recorded is what the machine runs, never a release it was not given.
  updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), app, machineId: machine!.id, image: machine!.image, release: machine!.metadata['sideboard-release'] ?? config.release } }), deps.dir);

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
    await maybeWorkspaces();
    return { code, approved: true };
  }
  deps.out(`Approve when your Mac shows ${code}`);
  const until = (deps.now ?? Date.now)() + (opts.waitForApprovalMs ?? 10 * 60_000);
  while ((deps.now ?? Date.now)() < until) {
    if ((await finishBootstrap(deps, config)) === 'done') {
      await maybeWorkspaces();
      return { code, approved: true };
    }
    await wait(deps, 2000);
  }
  deps.out(`Still waiting for approval. After you approve on this Mac, run sideboard cloud ${opts.workspaces ? 'deploy --workspaces' : 'status'} to finish.`);
  return { code, approved: false };
}
