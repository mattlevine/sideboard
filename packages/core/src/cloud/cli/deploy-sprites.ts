import { hostAppName } from '../fly/fly-api.js';
import { readMacCloudState, updateMacCloudState } from '../mac-state.js';
import { auditOrgTokens, applySpendLimits, spritesPeers, urlPosture } from '../sprites/mac-ops.js';
import { ensureProjectTemplate, ensureTemplate, mintStackTokens, revokeTokens } from '../sprites/provision.js';
import type { ConnectorKind } from '../sprites/connectors.js';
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
 * A run that fails before the host's secrets change revokes its own root, so
 * it leaves no live token behind. From the secrets change on, the new root is
 * never revoked by `deploy`: the previous root, spend limits and the token
 * audit are retryable, and `status` retries them (review blocker 6).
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
  // The new root is the one live root with this description that no earlier deploy recorded: never "the newest",
  // which ties when two mints share a timestamp and would name the previous root as this one.
  const known = new Set([...(((readMacCloudState(deps.dir).stack?.sprites as { root?: string; pendingRevoke?: string[] } | undefined)?.pendingRevoke) ?? []), (readMacCloudState(deps.dir).stack?.sprites as { root?: string } | undefined)?.root].filter(Boolean));
  const fresh = (await admin.listTokens()).filter((t) => t.description === description && !t.revoked && !known.has(t.id));
  if (fresh.length !== 1) throw new Error(`the new stack root token is not listed alone (${fresh.length} candidates); nothing was changed. Revoke stray "${description}" tokens in the Sprites dashboard.`);
  const rootId = fresh[0]!.id;
  // The cutover is `setSecrets`: from then on Fly holds the new tokens, so the new root must live (review blocker 6).
  let committed = false;
  const prior = (readMacCloudState(deps.dir).stack?.sprites as { root?: string } | undefined)?.root;
  let template: { name: string; checkpoint: string };
  let children: string[];
  try {
    template = await ensureTemplate(admin, {
      stack: config.name,
      release: config.release,
      policy: [{ action: 'deny', domain: '*' }],
      // The bundle is read only when the release's template is built: a redeploy (a new key's connector) needs none.
      prepare: async (name) => {
        const sha256 = await uploadBundle(admin, name, await s.bundle(config.release));
        const r = await admin.exec(name, ['sh', '-c', templateSetupScript({ path: BUNDLE_PATH, sha256 })], { user: 'root', timeoutMs: 600_000 });
        if (r.exitCode !== 0 || !r.stdout.includes('template-ready')) throw new Error(`the template setup failed: ${(r.stderr || r.stdout).slice(-300)}`);
      },
    });
    deps.out(`Workspace template ${template.name} (checkpoint ${template.checkpoint}).`);
    // Connectors (SP-d): each project with one gets its labeled template, which the fork token names; the host gets ids only.
    const recorded = ((readMacCloudState(deps.dir).stack?.sprites as { connectors?: Record<string, { kind: ConnectorKind; id: string; key?: string }[]> } | undefined)?.connectors ?? {}) as Record<string, { kind: ConnectorKind; id: string; key?: string }[]>;
    const projectTemplates: Record<string, { name: string; checkpoint: string }> = {};
    for (const project of Object.keys(recorded).filter((p) => p && (recorded[p] ?? []).length > 0)) projectTemplates[project] = await ensureProjectTemplate(admin, { stack: config.name, release: config.release, template, project });
    const connectors = Object.fromEntries(Object.entries(recorded).map(([p, list]) => [p, list.map(({ kind, id, key }) => ({ kind, id, ...(key ? { key } : {}) }))]));
    const tokens = await mintStackTokens(admin, { stack: config.name, release: config.release, maxSprites: config.sprites.maxSprites, projectTemplates: Object.values(projectTemplates).map((t) => t.name) });
    children = [tokens.fork.id, tokens.host.id, tokens.usage.id];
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
      connectors,
      projectTemplates,
      egressAllow: config.workspaces.egressAllow,
      limits: { maxRunning: config.limits.maxRunning, maxMachines: config.limits.maxMachines, maxMachineHours: config.limits.maxMachineHours, maxCreatesPerHour: config.limits.maxCreatesPerHour, maxMonthlyCents: config.limits.maxMonthlyCents },
    };
    const version = await deps.fly.setSecrets(app, {
      SIDEBOARD_CLOUD_SPRITES_HOST_TOKEN: tokens.host.token,
      SIDEBOARD_CLOUD_SPRITES_FORK_TOKEN: tokens.fork.token,
      SIDEBOARD_CLOUD_SPRITES_USAGE_TOKEN: tokens.usage.token,
      SIDEBOARD_CLOUD_SPRITES: JSON.stringify(spritesEnv),
    });
    committed = true;
    // The previous root stays pending until the host runs on the new tokens; a failed restart keeps both alive.
    const pendingRevoke = prior && prior !== rootId ? [prior] : [];
    updateMacCloudState((st) => ({ ...st, stack: { ...(st.stack ?? {}), sprites: { ...((st.stack?.sprites as object) ?? {}), root: rootId, tokenIds: children, template: template.name, checkpoint: template.checkpoint, hostUrl: spritesEnv.hostUrl, pendingRevoke, needsDeploy: false, lockedAt: undefined } } }), deps.dir);
    await restartWithPending(deps, config, version);
  } catch (err) {
    // Before the cutover the host never saw these tokens: revoking the root ends every one this run minted.
    if (!committed) await revokeTokens(admin, [rootId]);
    else deps.out('The host has the new Sprites tokens but did not restart on them; run deploy --workspaces again. Both stack roots stay valid until it does.');
    throw err;
  }
  // After the cutover, nothing here revokes the new root: each step is retried by `status` (spritesStatusProblems).
  const warn = (what: string, err: unknown) => deps.out(`${what} failed (${err instanceof Error ? err.message : String(err)}); status retries it.`);
  await revokePending(admin, deps).catch((err) => warn('Revoking the previous stack root', err));
  await applySpendLimits(admin, config.name, config.sprites.spendLimitCents).catch((err) => warn('Setting spend limits', err));
  const unexpected: string[] = [];
  await auditOrgTokens(admin, new Set([rootId, ...children]))
    .then((audit) => {
      for (const t of audit.unexpected) deps.out(`Unexpected Sprites org token: ${t.description} (${t.id}); revoke it in the Sprites dashboard if it is not yours.`);
      unexpected.push(...audit.unexpected.map((t) => t.id));
    })
    .catch((err) => warn('The org token audit', err));
  return { template: template.name, root: rootId, tokens: children, unexpectedTokens: unexpected };
}

/** Revoke the stack roots a cutover left pending (the previous deploy's), and forget each one revoked. */
async function revokePending(admin: SpritesApi, deps: CloudCliDeps): Promise<void> {
  const pending = ((readMacCloudState(deps.dir).stack?.sprites as { pendingRevoke?: string[] } | undefined)?.pendingRevoke ?? []).slice();
  if (pending.length === 0) return;
  const failed = await revokeTokens(admin, pending);
  updateMacCloudState((st) => ({ ...st, stack: { ...(st.stack ?? {}), sprites: { ...((st.stack?.sprites as object) ?? {}), pendingRevoke: failed } } }), deps.dir);
  if (failed.length) throw new Error(`could not revoke ${failed.join(', ')}`);
}

/**
 * `status` on Sprites (§21.9, §21.12): with a short-lived org token (revoked
 * before returning), re-apply every workspace's spend limit, flag org tokens
 * this stack did not mint, a workspace URL that is not private, and any
 * `sprites-*` WireGuard peer (the stack never needs one).
 */
export async function spritesStatusProblems(deps: CloudCliDeps & { sprites: SpritesDeployDeps }, config: StackConfig): Promise<string[]> {
  const st = readMacCloudState(deps.dir).stack?.sprites as { root?: string; pendingRevoke?: string[] } | undefined;
  if (!config.sprites.org || !st?.root) return ['Cloud workspaces on Sprites are not deployed yet (deploy --workspaces).'];
  const description = `sideboard ${config.name} status`;
  const admin = deps.sprites.api(await deps.sprites.mintOrgToken(await deps.sprites.flyLoginToken(), config.sprites.org, description));
  const problems: string[] = [];
  try {
    await revokePending(admin, deps).catch((err) => problems.push(`A previous Sprites stack root is still live: ${err instanceof Error ? err.message : String(err)}.`));
    const limits = await applySpendLimits(admin, config.name, config.sprites.spendLimitCents);
    if (limits.set.length) deps.out(`Spend limit set on ${limits.set.length} new workspace(s).`);
    const tokens = await admin.listTokens();
    for (const t of tokens) if (!t.revoked && t.id !== st.root && t.description !== description && !(st.pendingRevoke ?? []).includes(t.id)) problems.push(`Unexpected Sprites org token "${t.description}" (${t.id}); revoke it in the Sprites dashboard if it is not yours.`);
    for (const u of urlPosture(await admin.listSprites(), config.name)) problems.push(`${u.name}'s URL is ${u.auth}/${u.privateAccess}; a workspace's must stay sprite/admins (T14).`);
    for (const p of spritesPeers((await deps.sprites.wireguardList?.(config.fly.org)) ?? '')) problems.push(`WireGuard peer ${p} is in the org; the stack never needs one (remove it with fly wireguard remove).`);
  } finally {
    for (const t of await admin.listTokens().catch(() => [])) if (t.description === description && !t.revoked) await admin.revokeToken(t.id).catch(() => {});
  }
  return problems;
}
