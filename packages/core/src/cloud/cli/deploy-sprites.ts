import { randomBytes } from 'node:crypto';
import { refuseOtherRelease } from '../bundle-release.js';
import { hostAppName } from '../fly/fly-api.js';
import { macCloudDir, readMacCloudState, updateMacCloudState } from '../mac-state.js';
import { auditOrgTokens, applySpendLimits, isFlyctlToken, spritesPeers, unexpectedTokenLine, urlPosture } from '../sprites/mac-ops.js';
import { withOrgSession } from '../sprites/org-session.js';
import { ensureProjectTemplate, ensureTemplate, mintStackTokens, revokeTokens } from '../sprites/provision.js';
import type { ConnectorKind } from '../sprites/connectors.js';
import type { SpritesApi } from '../sprites/sprites-api.js';
import { ensureLinkGrant, hostPosture, type HostBirth } from '../sprites/host-sprite.js';
import { hostLinkAddress } from '../sprites/naming.js';
import { templateSetupScript, uploadBundle } from '../sprites/template-setup.js';
import type { StackConfig } from '../stack-config.js';
import { hostMachine, restartWithPending, type CloudCliDeps } from './deploy.js';
import type { AutomationDeployNote } from './automation-status.js';
import { automationHostConfig, ensureAutomationSetup, type AutomationDeployDeps } from './deploy-automations.js';
import { mayChangeCaps } from './sprites-mac.js';
import { idleMs } from './workspaces.js';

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
 * 4. The link grant (§21.24): every workspace of the stack (`<stack>-all`) may
 *    call `link` on exactly the host Sprite. Only the org login can create it.
 * 5. The host's secrets: the three tokens and the non-secret
 *    `SIDEBOARD_CLOUD_SPRITES`, into the host Sprite's root-only env file; the
 *    host restarts on them. Only then is the previous root (and every token
 *    under it) revoked.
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
  /** `fly wireguard list <org>`, for the `sprites-*` peer check. */
  wireguardList?(flyOrg: string): Promise<string>;
} & Pick<AutomationDeployDeps, 'vercelVersion' | 'hostLists'>;

const BUNDLE_PATH = '/tmp/sideboard-workspace.tgz';

export async function convergeSpritesWorkspaces(deps: CloudCliDeps & { sprites: SpritesDeployDeps }, config: StackConfig): Promise<{ template: string; root: string; tokens: string[]; unexpectedTokens: string[] }> {
  const s = deps.sprites;
  // The host first (third review): before a root is minted or a template touched. `hostMachine` lists a machine only
  // for the host Sprite this Mac created (host-fly.ts), so a replacement or a half-made host stops here.
  if (!(await hostMachine(deps, config))) throw new Error('Deploy the cloud host first (sideboard cloud deploy); nothing was changed.');
  const { admin, rootId } = await mintStackRoot(deps, config);
  // The cutover is `setSecrets`: from then on the host holds the new tokens, so the new root must live (review blocker 6).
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
        const bytes = await s.bundle(config.release);
        refuseOtherRelease('workspace', bytes, config.release);
        const sha256 = await uploadBundle(admin, name, bytes, BUNDLE_PATH);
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
    // Cloud automations (nothing until the host lists them): their template, which the fork token names too.
    const note: AutomationDeployNote = { release: config.release };
    const left = (why: string) => void (note.why = why);
    const automationTemplate = await ensureAutomationSetup(admin, s, config, deps.out, left);
    const tokens = await mintStackTokens(admin, { stack: config.name, release: config.release, maxSprites: config.sprites.maxSprites, projectTemplates: [...Object.values(projectTemplates), ...(automationTemplate ? [automationTemplate] : [])].map((t) => t.name) });
    const automations = await automationHostConfig(admin, config, automationTemplate, deps.out, left);
    if (!automations.tokens.length) note.why ??= 'this release does not run them';
    children = [tokens.fork.id, tokens.host.id, tokens.usage.id, ...automations.tokens.map((t) => t.id)];
    const app = hostAppName(config.name);
    await ensureLinkGrant(admin, config.name, { automations: !!automationTemplate });
    const spritesEnv = {
      stack: config.name,
      release: config.release,
      templateCheckpoint: template.checkpoint,
      connectors,
      projectTemplates,
      // stack.toml's idle_stop: the pool stops an idle workspace after it (§21.24c); the host's own default applies only when none is sent.
      idleStopMs: idleMs(config.workspaces.idleStop),
      ...automations.env,
      limits: { maxRunning: config.limits.maxRunning, maxMachines: config.limits.maxMachines, maxMachineHours: config.limits.maxMachineHours, maxCreatesPerHour: config.limits.maxCreatesPerHour, maxMonthlyCents: config.limits.maxMonthlyCents, maxWorkspaceCents: config.sprites.spendLimitCents },
    };
    await deps.beforeHostRestart?.();
    // Recorded before the host can hold its tokens: a run cut off here leaves a root that must live until a later
    // deploy has given the host others, and that Lock must still revoke.
    setSpritesRecord(deps, (r) => ({ cutoverRoots: [...(r.cutoverRoots ?? []), rootId] }));
    const version = await deps.fly.setSecrets(app, {
      SIDEBOARD_CLOUD_SPRITES_HOST_TOKEN: tokens.host.token,
      SIDEBOARD_CLOUD_SPRITES_FORK_TOKEN: tokens.fork.token,
      SIDEBOARD_CLOUD_SPRITES_USAGE_TOKEN: tokens.usage.token,
      ...automations.secrets,
      SIDEBOARD_CLOUD_SPRITES: JSON.stringify(spritesEnv),
    });
    committed = true;
    // The previous root stays pending until the host runs on the new tokens; a failed restart keeps both alive.
    const record = spritesRecord(deps);
    const pendingRevoke = [...new Set([...(record.pendingRevoke ?? []), ...(prior ? [prior] : []), ...(record.cutoverRoots ?? [])])].filter((id) => id !== rootId);
    updateMacCloudState((st) => ({ ...st, stack: { ...(st.stack ?? {}), ...(version !== undefined ? { secretsVersion: Math.max(version, Number(st.stack?.secretsVersion) || 0) } : {}), sprites: { ...((st.stack?.sprites as object) ?? {}), deployedFor: { stack: config.name, org: config.sprites.org }, root: rootId, tokenIds: children, template: template.name, checkpoint: template.checkpoint, hostAddress: hostLinkAddress(config.name), pendingRevoke, cutoverRoots: [], needsDeploy: false, lockedAt: undefined, automations: note } } }), deps.dir);
    deps.onSettingsWritten?.();
    await restartWithPending(deps, config, version);
  } catch (err) {
    // Before the cutover the host never saw these tokens: revoking the root ends every one this run minted.
    if (!committed) {
      if ((await revokeTokens(admin, [rootId])).length === 0) setSpritesRecord(deps, (r) => ({ cutoverRoots: (r.cutoverRoots ?? []).filter((id) => id !== rootId) }));
    }
    else deps.out(`The host has the new Sprites tokens but did not restart on them; run ${deps.finishWith ?? 'deploy --workspaces'} again. Both stack roots stay valid until it does.`);
    throw err;
  }
  // After the cutover, nothing here revokes the new root: each step is retried by `status` (spritesStatusProblems).
  const warn = (what: string, err: unknown) => deps.out(`${what} failed (${err instanceof Error ? err.message : String(err)}); status retries it.`);
  await revokePending(admin, deps).catch((err) => warn('Revoking the previous stack root', err));
  await applySpendLimits(admin, config.name, config.sprites.spendLimitCents).catch((err) => warn('Setting spend limits', err));
  const unexpected: string[] = [];
  await auditOrgTokens(admin, new Set([rootId, ...children]))
    .then((audit) => {
      for (const t of audit.unexpected) deps.out(unexpectedTokenLine(t));
      unexpected.push(...audit.unexpected.map((t) => t.id));
    })
    .catch((err) => warn('The org token audit', err));
  return { template: template.name, root: rootId, tokens: children, unexpectedTokens: unexpected };
}

type SpritesRecord = { root?: string; pendingRevoke?: string[]; cutoverRoots?: string[] };
const spritesRecord = (deps: CloudCliDeps) => (readMacCloudState(deps.dir).stack?.sprites ?? {}) as SpritesRecord;
const setSpritesRecord = (deps: CloudCliDeps, change: (r: SpritesRecord) => SpritesRecord) =>
  updateMacCloudState((st) => ({ ...st, stack: { ...(st.stack ?? {}), sprites: { ...((st.stack?.sprites as object) ?? {}), ...change((st.stack?.sprites ?? {}) as SpritesRecord) } } }), deps.dir);

/**
 * A new stack root, listed under a description only this mint uses, so it is never confused with another. A root
 * an interrupted run minted and never recorded is revoked here (its children with it): nothing can use it, and it
 * must not stay live. Only the Mac that made the host gets this far, so such a root is its own.
 */
async function mintStackRoot(deps: CloudCliDeps & { sprites: SpritesDeployDeps }, config: StackConfig): Promise<{ admin: SpritesApi; rootId: string }> {
  const kind = `sideboard ${config.name} stack root`;
  const description = `${kind} ${randomBytes(4).toString('hex')}`;
  const admin = deps.sprites.api(await deps.sprites.mintOrgToken(await deps.sprites.flyLoginToken(), config.sprites.org, description));
  const live = (await admin.listTokens()).filter((t) => !t.revoked);
  const mine = live.filter((t) => t.description === description);
  if (mine.length !== 1) throw new Error(`the new stack root token is listed ${mine.length} times; nothing was changed. Revoke "${description}" in the Sprites dashboard.`);
  const rootId = mine[0]!.id;
  const record = spritesRecord(deps);
  const recorded = new Set([rootId, record.root, ...(record.pendingRevoke ?? []), ...(record.cutoverRoots ?? [])]);
  const strays = live.filter((t) => (t.description === kind || t.description.startsWith(`${kind} `)) && !recorded.has(t.id)).map((t) => t.id);
  if (strays.length) {
    deps.out(`Revoking ${strays.length} stack root token${strays.length === 1 ? '' : 's'} an interrupted run left behind.`);
    const failed = await revokeTokens(admin, strays);
    if (failed.length) setSpritesRecord(deps, (r) => ({ pendingRevoke: [...new Set([...(r.pendingRevoke ?? []), ...failed])] }));
  }
  return { admin, rootId };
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
 * `status` on Sprites (§21.9, §21.12, §21.24): with a short-lived org token of its own (revoked by id before
 * returning; a failed revoke is a problem), re-apply every workspace's spend limit, check the host Sprite's posture
 * (whether or not `deploy --workspaces` ever ran: review 8), and flag org tokens this stack did not mint (another
 * command's session token included: review 10), a workspace URL that is not private, and any `sprites-*`
 * WireGuard peer (the stack never needs one). Nothing here execs on the host, so status never wakes it (review 9).
 */
export async function spritesStatusProblems(deps: CloudCliDeps & { sprites: SpritesDeployDeps }, config: StackConfig): Promise<string[]> {
  if (!config.sprites.org) return ['No Sprites org yet: run sideboard cloud init again with --sprites-org <slug>.'];
  const st = readMacCloudState(deps.dir).stack?.sprites as { root?: string; pendingRevoke?: string[]; cutoverRoots?: string[]; tokenIds?: string[]; hostBirth?: HostBirth } | undefined;
  const fly = await deps.sprites.flyLoginToken();
  const problems: string[] = [];
  try {
    await withOrgSession((d) => deps.sprites.mintOrgToken(fly, config.sprites.org, d), deps.sprites.api, `sideboard ${config.name} status`, async ({ api: admin }) => {
      // Ownership first (third review, 1): the stack's workspaces are changed only once the host is this Mac's.
      const owner = await mayChangeCaps(admin, deps.dir ?? macCloudDir(), config);
      if (!st?.root) problems.push('Cloud workspaces on Sprites are not deployed yet (deploy --workspaces).');
      // This Mac's own previous roots, by recorded id: provably ours whatever the host is.
      await revokePending(admin, deps).catch((err) => problems.push(`A previous Sprites stack root is still live: ${err instanceof Error ? err.message : String(err)}.`));
      // Only for this Mac's host, and only after a completed `deploy --workspaces` (its root recorded at the cutover):
      // a half-made stack's workspaces are not yet this stack's to limit (fourth review, 3).
      if (owner.completed) {
        const limits = await applySpendLimits(admin, config.name, config.sprites.spendLimitCents);
        if (limits.set.length) deps.out(`Spend limit set on ${limits.set.length} new workspace(s).`);
      } else if (!owner.may && owner.why !== 'no-record') problems.push(`Spend limits were not applied: the ${config.name}-ws- Sprites may be another stack's while ${config.name}-host is not this Mac's.`);
      problems.push(...(await hostPosture(admin, config.name, { birth: st?.hostBirth })));
      const audit = await auditOrgTokens(admin, new Set([...(st?.root ? [st.root] : []), ...(st?.pendingRevoke ?? []), ...(st?.cutoverRoots ?? []), ...(st?.tokenIds ?? [])]));
      // Listed, but not a problem: `fly sprites` leaves one, and setup uses it.
      for (const t of audit.unexpected) if (isFlyctlToken(t)) deps.out(unexpectedTokenLine(t));
      else problems.push(unexpectedTokenLine(t));
      for (const u of urlPosture(await admin.listSprites(), config.name)) problems.push(`${u.name}'s URL is ${u.auth}/${u.privateAccess}; a workspace's must stay sprite/admins (T14).`);
      for (const p of spritesPeers((await deps.sprites.wireguardList?.(config.fly.org)) ?? '')) problems.push(`WireGuard peer ${p} is in the org; the stack never needs one (remove it with fly wireguard remove).`);
    });
  } catch (err) {
    problems.push(`Sprites status did not finish: ${err instanceof Error ? err.message : String(err)}`);
  }
  return problems;
}
