import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readMacCloudState, updateMacCloudState } from '../mac-state.js';
import { hostAppName, stackNetworkName } from '../fly/fly-api.js';
import { workspacesAppName } from '../fly/fly-workspaces.js';
import { idleStopMs, type StackConfig } from '../stack-config.js';
import { hostMachine, waitHostStarted, type CloudCliDeps } from './deploy.js';

/**
 * The workspaces app and its token (docs/system/self-hosted-cloud.md §2.4 T3,
 * §6.1, §9.1), run from the Mac with the person's Fly login:
 *
 * - `deploy` creates `<name>-workspaces` on the stack's network, mints a
 *   deploy token for that app only (`fly tokens create deploy -a … -x 2160h`),
 *   and sets it as a Fly secret on the **host** app. Nothing is set on the
 *   workspaces app (Fly would inject it into every workspace). This Mac keeps
 *   the token's id and expiry, never the token.
 * - `status` warns 14 days before the token expires, and lists WireGuard
 *   peers (T3d): every peer in a dedicated stack org is flagged; in an
 *   existing org they are listed for the person to choose from.
 * - `rotate fly-token` mints a new token, sets it, updates the host, and
 *   revokes the old one.
 *
 * Fly documents token creation, listing and revocation only through flyctl
 * (§16 S1c), so these three go through it; everything else is the Machines API.
 */

export type FlyTokenRow = { id: string; name: string; expiresAt: number | null };
export type WireguardPeer = { name: string; region: string; ip: string };

export interface FlyTokens {
  createDeployToken(app: string, expiry: string, name: string): Promise<string>;
  listTokens(app: string): Promise<FlyTokenRow[]>;
  revokeToken(id: string): Promise<void>;
  listWireguard(org: string): Promise<WireguardPeer[]>;
}

const run = promisify(execFile);

/** flyctl with the person's login. Output that carries a token is never logged. */
export class FlyctlTokens implements FlyTokens {
  constructor(private readonly bin = 'fly') {}

  private async fly(args: string[]): Promise<string> {
    const { stdout } = await run(this.bin, args, { encoding: 'utf8', timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
    return stdout;
  }

  async createDeployToken(app: string, expiry: string, name: string): Promise<string> {
    const out = (await this.fly(['tokens', 'create', 'deploy', '-a', app, '-x', expiry, '-n', name])).trim();
    const token = out.split('\n').map((l) => l.trim()).find((l) => l.startsWith('FlyV1 '));
    if (!token) throw new Error('fly tokens create deploy printed no token');
    return token;
  }

  async listTokens(app: string): Promise<FlyTokenRow[]> {
    const out = await this.fly(['tokens', 'list', '-a', app, '--json']);
    const rows = JSON.parse(out || '[]') as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.ID ?? r.id ?? ''),
      name: String(r.Name ?? r.name ?? ''),
      expiresAt: Date.parse(String(r.ExpiresAt ?? r.expires_at ?? r.expiresAt ?? '')) || null,
    }));
  }

  async revokeToken(id: string): Promise<void> {
    await this.fly(['tokens', 'revoke', id]);
  }

  async listWireguard(org: string): Promise<WireguardPeer[]> {
    const out = await this.fly(['wireguard', 'list', org, '--json']);
    const rows = JSON.parse(out || '[]') as Record<string, unknown>[];
    return rows.map((r) => ({ name: String(r.Name ?? r.name ?? ''), region: String(r.Region ?? r.region ?? ''), ip: String(r.Peerip ?? r.PeerIP ?? r.ip ?? '') }));
  }
}

export const FLY_TOKEN_ENV = 'SIDEBOARD_CLOUD_FLY_TOKEN';
export const WORKSPACES_ENV = 'SIDEBOARD_CLOUD_WORKSPACES';
export const TOKEN_WARN_MS = 14 * 24 * 60 * 60 * 1000;

function durationMs(text: string): number {
  const m = /^(\d+)h$/.exec(text.trim());
  if (!m) throw new Error(`token_expiry must be hours, like 2160h (got ${text})`);
  return Number(m[1]) * 60 * 60 * 1000;
}

/** `15m`, `1h`, `90s` → ms, within the range both hosts accept (stack-config.ts `idleStopMs`). */
export const idleMs = (text: string): number => idleStopMs(text);

type TokenState = { id: string; name: string; expiresAt: number };

function tokenState(deps: CloudCliDeps): TokenState | null {
  const t = readMacCloudState(deps.dir).stack?.flyToken as TokenState | undefined;
  return t && typeof t.name === 'string' ? t : null;
}

/** The non-secret pool config the host reads from its machine env (serve-cloud.ts). */
export function workspacesEnvValue(config: StackConfig, image: string): string {
  return JSON.stringify({
    stack: config.name,
    app: workspacesAppName(config.name),
    region: config.fly.region,
    image,
    size: config.workspaces.size,
    volumeGb: config.workspaces.volumeGb,
    idleStopMs: idleMs(config.workspaces.idleStop),
    hostAddress: `${hostAppName(config.name)}.internal`,
    limits: config.limits,
  });
}

async function mint(deps: CloudCliDeps & { tokens: FlyTokens }, config: StackConfig): Promise<{ token: string; state: TokenState }> {
  const app = workspacesAppName(config.name);
  const now = (deps.now ?? Date.now)();
  const name = `sideboard-${config.name}-workspaces-${new Date(now).toISOString().slice(0, 10)}-${now % 100000}`;
  const token = await deps.tokens.createDeployToken(app, config.fly.tokenExpiry, name);
  const row = (await deps.tokens.listTokens(app)).find((t) => t.name === name);
  return { token, state: { id: row?.id ?? '', name, expiresAt: row?.expiresAt ?? now + durationMs(config.fly.tokenExpiry) } };
}

/** Set the token and the pool config on the host, and update its machine so it runs with them. */
async function install(deps: CloudCliDeps, config: StackConfig, token: string | null, image: string): Promise<void> {
  const app = hostAppName(config.name);
  const version = token ? await deps.fly.setSecrets(app, { [FLY_TOKEN_ENV]: token }) : undefined;
  const machine = await hostMachine(deps, config);
  if (!machine) return;
  const v = await deps.fly.restartMachine(app, machine.id, version, { [WORKSPACES_ENV]: workspacesEnvValue(config, image) });
  updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), workspacesImage: image } }), deps.dir);
  deps.onSettingsWritten?.();
  await waitHostStarted(deps, app, machine.id, v);
  if (version !== undefined) updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), secretsVersion: version, machineSecretsVersion: version } }), deps.dir);
}

/** `deploy`'s S2b step: the empty workspaces app, its token on the host, and the pool config. Idempotent. */
export async function convergeWorkspaces(deps: CloudCliDeps & { tokens: FlyTokens; resolveWorkspaceImage: (release: string) => Promise<string> }, config: StackConfig): Promise<void> {
  const app = workspacesAppName(config.name);
  const network = stackNetworkName(config.name);
  const existing = await deps.fly.getApp(app);
  if (!existing) {
    deps.out(`Creating ${app} on ${network} (no secrets, no machines yet).`);
    await deps.fly.createApp({ name: app, org: config.fly.org, network });
  } else if (existing.network !== network || existing.org !== config.fly.org) {
    throw new Error(`${app} exists in org "${existing.org}" on network "${existing.network}", not this stack's.`);
  }
  // Nothing is ever a secret on the workspaces app (§6.1).
  const leaked = await deps.fly.listSecrets(app);
  if (leaked.length > 0) throw new Error(`${app} has Fly secrets (${leaked.join(', ')}); Fly would inject them into every workspace. Unset them first.`);
  const image = await deps.resolveWorkspaceImage(config.release);
  if (!/@sha256:[0-9a-f]{64}$/.test(image)) throw new Error(`The workspace image for ${config.release} is not pinned by digest.`);
  const have = tokenState(deps);
  const hostSecrets = await deps.fly.listSecrets(hostAppName(config.name));
  const now = (deps.now ?? Date.now)();
  if (!have || !hostSecrets.includes(FLY_TOKEN_ENV) || have.expiresAt - now < TOKEN_WARN_MS) {
    await deps.beforeHostRestart?.();
    const { token, state } = await mint(deps, config);
    await install(deps, config, token, image);
    updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), flyToken: state, workspacesImage: image } }), deps.dir);
    if (have?.id) await deps.tokens.revokeToken(have.id).catch(() => deps.out(`Could not revoke the previous token ${have.name}; revoke it with fly tokens revoke ${have.id}.`));
    deps.out(`The cloud host can now create workspace machines in ${app} only (token expires ${new Date(state.expiresAt).toISOString().slice(0, 10)}).`);
  } else {
    // Every deploy converges the pool config on stack.toml (limits, size, idle stop) and the image.
    const machine = await hostMachine(deps, config);
    const running = machine ? (await deps.fly.getMachineEnv(hostAppName(config.name), machine.id))[WORKSPACES_ENV] : undefined;
    if (running !== workspacesEnvValue(config, image)) {
      await deps.beforeHostRestart?.();
      await install(deps, config, null, image);
      deps.out('Updated the cloud host with this stack.toml’s workspace limits.');
    }
    updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), workspacesImage: image } }), deps.dir);
  }
}

/** `status`'s S2b lines: token expiry and WireGuard peers (T3d). */
export async function workspacesStatus(deps: CloudCliDeps & { tokens: FlyTokens }, config: StackConfig, opts: { dedicatedOrg: boolean }): Promise<{ problems: string[]; peers: (WireguardPeer & { flagged: boolean })[]; tokenExpiresAt: number | null }> {
  const problems: string[] = [];
  const t = tokenState(deps);
  const now = (deps.now ?? Date.now)();
  if (t && t.expiresAt - now < TOKEN_WARN_MS) problems.push(`The workspaces-app token expires ${new Date(t.expiresAt).toISOString().slice(0, 10)}. Run sideboard cloud rotate fly-token.`);
  if (t && t.expiresAt <= now) problems.push('The workspaces-app token has expired: the cloud host cannot start or create machines.');
  const peers = (await deps.tokens.listWireguard(config.fly.org).catch(() => [])).map((p) => ({ ...p, flagged: opts.dedicatedOrg }));
  if (opts.dedicatedOrg && peers.length > 0) problems.push(`${peers.length} WireGuard peer(s) in the stack's org; the cloud host never needs one. Remove them with fly wireguard remove.`);
  return { problems, peers, tokenExpiresAt: t?.expiresAt ?? null };
}

/**
 * A Sprites stack has no workspaces app and no Fly deploy token: its host holds Sprites tokens under the stack root
 * (§21.3), which `deploy --workspaces` mints and Lock revokes. So `rotate fly-token` refuses there, before it mints
 * anything (fourth review, 1), as `deploy --recover` does.
 */
function refuseFlyTokenOnSprites(config: StackConfig): void {
  if (config.workspaces.provider === 'sprites') {
    throw new Error('rotate fly-token is for cloud workspaces on Fly Machines. This stack runs them on Sprites, whose host holds no Fly token: run sideboard cloud deploy --workspaces to renew its Sprites tokens. Nothing was changed.');
  }
}

/** `rotate fly-token` (§2.4): new token, set it, update the host, revoke the old one. Machines stacks only. */
export async function rotateFlyToken(deps: CloudCliDeps & { tokens: FlyTokens; resolveWorkspaceImage: (release: string) => Promise<string> }, config: StackConfig): Promise<TokenState> {
  refuseFlyTokenOnSprites(config);
  const old = tokenState(deps);
  const image = (readMacCloudState(deps.dir).stack?.workspacesImage as string | undefined) ?? (await deps.resolveWorkspaceImage(config.release));
  const { token, state } = await mint(deps, config);
  await install(deps, config, token, image);
  updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), flyToken: state } }), deps.dir);
  const oldId = old?.id || (await deps.tokens.listTokens(workspacesAppName(config.name))).find((t) => t.name === old?.name)?.id;
  if (oldId) await deps.tokens.revokeToken(oldId);
  deps.out(`Rotated the workspaces-app token${oldId ? ' and revoked the old one' : ''}.`);
  return state;
}

/** `sideboard cloud rotate fly-token`, from stack.toml. */
export async function cloudRotateFlyToken(deps: CloudCliDeps): Promise<void> {
  const { requireConfig } = await import('./deploy.js');
  const config = requireConfig(deps);
  refuseFlyTokenOnSprites(config);
  if (!deps.tokens || !deps.resolveWorkspaceImage) throw new Error('Rotating the workspaces-app token needs flyctl on this Mac.');
  await rotateFlyToken({ ...deps, tokens: deps.tokens, resolveWorkspaceImage: deps.resolveWorkspaceImage }, config);
}

/** `status`'s workspaces lines, from stack.toml; null when this stack has no workspaces app. */
export async function cloudWorkspacesStatus(deps: CloudCliDeps): Promise<Awaited<ReturnType<typeof workspacesStatus>> | null> {
  const { requireConfig } = await import('./deploy.js');
  const config = requireConfig(deps);
  if (!deps.tokens || !(await deps.fly.getApp(workspacesAppName(config.name)))) return null;
  // `init` recommends a dedicated org; "personal" is the one org that is never dedicated.
  return workspacesStatus({ ...deps, tokens: deps.tokens }, config, { dedicatedOrg: config.fly.org !== 'personal' });
}
