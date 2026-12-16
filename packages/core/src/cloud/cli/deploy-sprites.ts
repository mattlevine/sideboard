import { hostAppName } from '../fly/fly-api.js';
import { readMacCloudState, updateMacCloudState } from '../mac-state.js';
import { auditOrgTokens, applySpendLimits, spritesPeers, urlPosture } from '../sprites/mac-ops.js';
import { ensureTemplate, mintStackTokens, revokeTokens } from '../sprites/provision.js';
import type { SpritesApi } from '../sprites/sprites-api.js';
import { bundleDigest, templateSetupScript } from '../sprites/template-setup.js';
import type { StackConfig } from '../stack-config.js';
import { PUBLIC_ROUTE_PATH } from '../host/public-route.js';
import { hostMachine, restartWithPending, type CloudCliDeps } from './deploy.js';

/**
 * `deploy --workspaces` on Sprites (docs/system/self-hosted-cloud.md §21.3), from
 * the Mac with the person's own logins. In order:
 *
 * 1. A **stack root** org token, minted from the Fly login (`FlyV1`). Children
 *    die with their root (measured, §21.18), so this root is never revoked by
 *    `deploy`: its value is used for this run and then dropped, and only its
 *    id is kept. Lock and `destroy` revoke it, which ends every stack token at once.
 * 2. The release template, built from the workspace bundle whose SHA-256 the
 *    Mac computed (uploaded in parts, checked before anything runs), with
 *    `auto_idle: "warm"` and a deny-all base policy.
 * 3. The fork, host and usage tokens, children of that root.
 * 4. The host's public route (shared IPv4, 443 → 8080 behind Fly's TLS edge).
 * 5. The host's secrets: the three tokens and the non-secret
 *    `SIDEBOARD_CLOUD_SPRITES`; the host restarts on them. Only then is the
 *    previous root (and every token under it) revoked.
 * 6. Every workspace's spend limit, and the org-token audit.
 *
 * A run that fails revokes its own root, so it leaves no live token behind.
 */

export type SpritesDeployDeps = {
  /** The person's Fly login token (`fly auth token`). Never stored. */
  flyLoginToken(): Promise<string>;
  mintOrgToken(flyToken: string, org: string, description: string): Promise<string>;
  api(token: string): SpritesApi;
  /** The workspace bundle for a release (`pnpm deploy --prod` of apps/workspace, as a .tgz). */
  bundle(release: string): Promise<Buffer>;
  /** Give the host app its one public route; returns the route's host name (`<app>.fly.dev`). */
  exposeRoute(app: string, machineId: string): Promise<string>;
  /** `fly wireguard list <org>`, for the `sprites-*` peer check. */
  wireguardList?(flyOrg: string): Promise<string>;
};

const PART = 12 * 1024 * 1024;
const BUNDLE_PATH = '/tmp/sideboard-workspace.tgz';

async function uploadBundle(admin: SpritesApi, sprite: string, bytes: Buffer): Promise<string> {
  const parts: string[] = [];
  for (let i = 0; i * PART < bytes.length; i++) {
    const path = `${BUNDLE_PATH}.part${String(i).padStart(3, '0')}`;
    await admin.writeFile(sprite, path, bytes.subarray(i * PART, (i + 1) * PART).toString('base64'), '0600');
    parts.push(path);
  }
  const r = await admin.exec(sprite, ['sh', '-c', `cat ${parts.join(' ')} | base64 -d > ${BUNDLE_PATH} && rm -f ${parts.join(' ')}`], { user: 'root', timeoutMs: 120_000 });
  if (r.exitCode !== 0) throw new Error(`the bundle did not assemble on the template: ${r.stderr.slice(0, 200)}`);
  return bundleDigest(bytes);
}

export async function convergeSpritesWorkspaces(deps: CloudCliDeps & { sprites: SpritesDeployDeps }, config: StackConfig): Promise<{ template: string; root: string; tokens: string[]; unexpectedTokens: string[] }> {
  const s = deps.sprites;
  const description = `sideboard ${config.name} stack root`;
  const rootToken = await s.mintOrgToken(await s.flyLoginToken(), config.sprites.org, description);
  const admin = s.api(rootToken);
  const listed = (await admin.listTokens()).filter((t) => t.description === description && !t.revoked).sort((x, y) => y.createdAt.localeCompare(x.createdAt));
  const rootId = listed[0]?.id;
  if (!rootId) throw new Error('the new stack root token is not listed; nothing was changed');
  try {
    const bytes = await s.bundle(config.release);
    const template = await ensureTemplate(admin, {
      stack: config.name,
      release: config.release,
      policy: [{ action: 'deny', domain: '*' }],
      prepare: async (name) => {
        const sha256 = await uploadBundle(admin, name, bytes);
        const r = await admin.exec(name, ['sh', '-c', templateSetupScript({ path: BUNDLE_PATH, sha256 })], { user: 'root', timeoutMs: 600_000 });
        if (r.exitCode !== 0 || !r.stdout.includes('template-ready')) throw new Error(`the template setup failed: ${(r.stderr || r.stdout).slice(-300)}`);
      },
    });
    deps.out(`Workspace template ${template.name} (checkpoint ${template.checkpoint}).`);
    const prior = (readMacCloudState(deps.dir).stack?.sprites as { root?: string } | undefined)?.root;
    const tokens = await mintStackTokens(admin, { stack: config.name, release: config.release, maxSprites: config.sprites.maxSprites });
    const children = [tokens.fork.id, tokens.host.id, tokens.usage.id];
    const app = hostAppName(config.name);
    const machine = await hostMachine(deps, config);
    if (!machine) throw new Error('Deploy the cloud host first.');
    const routeHost = await s.exposeRoute(app, machine.id);
    const spritesEnv = {
      stack: config.name,
      release: config.release,
      templateCheckpoint: template.checkpoint,
      hostUrl: `wss://${routeHost}${PUBLIC_ROUTE_PATH}`,
      routePort: 8080,
      egressAllow: config.workspaces.egressAllow,
      limits: { maxRunning: config.limits.maxRunning, maxMachines: config.limits.maxMachines, maxMachineHours: config.limits.maxMachineHours, maxCreatesPerHour: config.limits.maxCreatesPerHour, maxMonthlyCents: config.limits.maxMonthlyCents },
    };
    const version = await deps.fly.setSecrets(app, {
      SIDEBOARD_CLOUD_SPRITES_HOST_TOKEN: tokens.host.token,
      SIDEBOARD_CLOUD_SPRITES_FORK_TOKEN: tokens.fork.token,
      SIDEBOARD_CLOUD_SPRITES_USAGE_TOKEN: tokens.usage.token,
      SIDEBOARD_CLOUD_SPRITES: JSON.stringify(spritesEnv),
    });
    updateMacCloudState((st) => ({ ...st, stack: { ...(st.stack ?? {}), sprites: { root: rootId, tokenIds: children, template: template.name, checkpoint: template.checkpoint, hostUrl: spritesEnv.hostUrl } } }), deps.dir);
    await restartWithPending(deps, config, version);
    // The host runs on the new tokens: the previous root, and every token under it, goes.
    if (prior && prior !== rootId) await revokeTokens(admin, [prior]);
    await applySpendLimits(admin, config.name, config.sprites.spendLimitCents);
    const audit = await auditOrgTokens(admin, new Set([rootId, ...children]));
    for (const t of audit.unexpected) deps.out(`Unexpected Sprites org token: ${t.description} (${t.id}); revoke it in the Sprites dashboard if it is not yours.`);
    return { template: template.name, root: rootId, tokens: children, unexpectedTokens: audit.unexpected.map((t) => t.id) };
  } catch (err) {
    // Revoking the root ends every token this run minted.
    await revokeTokens(admin, [rootId]);
    throw err;
  }
}

/**
 * `status` on Sprites (§21.9, §21.12): with a short-lived org token (revoked
 * before returning), re-apply every workspace's spend limit, flag org tokens
 * this stack did not mint, a workspace URL that is not private, and any
 * `sprites-*` WireGuard peer (the stack never needs one).
 */
export async function spritesStatusProblems(deps: CloudCliDeps & { sprites: SpritesDeployDeps }, config: StackConfig): Promise<string[]> {
  const st = readMacCloudState(deps.dir).stack?.sprites as { root?: string } | undefined;
  if (!config.sprites.org || !st?.root) return ['Cloud workspaces on Sprites are not deployed yet (deploy --workspaces).'];
  const description = `sideboard ${config.name} status`;
  const admin = deps.sprites.api(await deps.sprites.mintOrgToken(await deps.sprites.flyLoginToken(), config.sprites.org, description));
  const problems: string[] = [];
  try {
    const limits = await applySpendLimits(admin, config.name, config.sprites.spendLimitCents);
    if (limits.set.length) deps.out(`Spend limit set on ${limits.set.length} new workspace(s).`);
    const tokens = await admin.listTokens();
    for (const t of tokens) if (!t.revoked && t.id !== st.root && t.description !== description) problems.push(`Unexpected Sprites org token "${t.description}" (${t.id}); revoke it in the Sprites dashboard if it is not yours.`);
    for (const u of urlPosture(await admin.listSprites(), config.name)) problems.push(`${u.name}'s URL is ${u.auth}/${u.privateAccess}; a workspace's must stay sprite/admins (T14).`);
    for (const p of spritesPeers((await deps.sprites.wireguardList?.(config.fly.org)) ?? '')) problems.push(`WireGuard peer ${p} is in the org; the stack never needs one (remove it with fly wireguard remove).`);
  } finally {
    for (const t of await admin.listTokens().catch(() => [])) if (t.description === description && !t.revoked) await admin.revokeToken(t.id).catch(() => {});
  }
  return problems;
}
