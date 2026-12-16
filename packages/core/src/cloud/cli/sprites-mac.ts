import { execFileSync } from 'node:child_process';
import { readMacCloudState, updateMacCloudState } from '../mac-state.js';
import { deleteStackConnectors } from '../sprites/connectors.js';
import { deleteCheckpointsWhileRunning } from '../sprites/lock-order.js';
import { linkGrant } from '../sprites/host-sprite.js';
import { applySpendLimits } from '../sprites/mac-ops.js';
import { hostSpriteName, stackPrefix, workspacePrefix } from '../sprites/naming.js';
import { revokeTokens } from '../sprites/provision.js';
import { isNotFound, type SpritesApi } from '../sprites/sprites-api.js';
import { mintOrgToken, SpritesHttp } from '../sprites/sprites-http.js';
import { readStackConfig, type StackConfig } from '../stack-config.js';

/**
 * The Mac's half of Lock and `destroy` on Sprites (docs/system/self-hosted-cloud.md
 * §21.3, §21.21; review blocker 4). The host's Lock stops its workspaces with
 * its own token, but only the person's Fly login can end the credentials: the
 * stack root (and with it the host, fork and usage tokens), the stack's
 * Connectors, and every running workspace if the host is frozen or worse.
 *
 * Each runs with a short-lived org token it revokes itself. The root ids stay
 * in `state.json` (`stack.sprites.pendingRevoke`) until their revoke succeeds,
 * so a failure is retried by the next Lock, `status` or `destroy`.
 */

export type SpritesMacDeps = {
  flyLoginToken(): Promise<string>;
  mintOrgToken(flyToken: string, org: string, description: string): Promise<string>;
  api(token: string): SpritesApi;
};

/** The Mac's own logins: `fly auth token` (or FLY_API_TOKEN), never stored. */
export function defaultSpritesMacDeps(): SpritesMacDeps {
  return {
    flyLoginToken: async () => {
      if (process.env.FLY_API_TOKEN?.trim()) return process.env.FLY_API_TOKEN.trim();
      for (const bin of ['fly', 'flyctl']) {
        try {
          const out = execFileSync(bin, ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 }).trim();
          if (out) return out.split('\n').pop()!.trim();
        } catch {
          // the next name
        }
      }
      throw new Error('No Fly login on this Mac (fly auth login).');
    },
    mintOrgToken: (fly, org, description) => mintOrgToken(fly, org, description),
    api: (token) => new SpritesHttp(token),
  };
}

type SpritesState = { root?: string; pendingRevoke?: string[]; lockedAt?: number };
const spritesState = (dir: string) => (readMacCloudState(dir).stack?.sprites ?? {}) as SpritesState;
const setSprites = (dir: string, patch: Partial<SpritesState> & Record<string, unknown>) =>
  updateMacCloudState((st) => ({ ...st, stack: { ...(st.stack ?? {}), sprites: { ...((st.stack?.sprites as object) ?? {}), ...patch } } }), dir);

export async function withOrgToken<T>(deps: SpritesMacDeps, config: StackConfig, what: string, fn: (admin: SpritesApi) => Promise<T>): Promise<T> {
  const description = `sideboard ${config.name} ${what}`;
  const admin = deps.api(await deps.mintOrgToken(await deps.flyLoginToken(), config.sprites.org, description));
  try {
    return await fn(admin);
  } finally {
    // Its own token last: revoking it ends this client.
    for (const t of await admin.listTokens().catch(() => [])) if (t.description === description && !t.revoked) await admin.revokeToken(t.id).catch(() => {});
  }
}

/**
 * After a create from this Mac (Where: Cloud, the Lead), set the stack's spend limit on
 * the new workspace's Sprite at once: the host's tokens cannot (§21.9), so it was otherwise
 * unlimited until the next `cloud status` or `deploy --workspaces`. A phone's create still
 * waits for those. `sprite` is the created Sprite's name (the create's machine id); the
 * limit counts only if that Sprite was among those limited. Returns what to tell the
 * person when it was not, else null.
 */
export async function limitNewWorkspaces(dir: string, deps: SpritesMacDeps, sprite: string | undefined): Promise<string | null> {
  const config = readStackConfig(dir);
  if (!config || config.workspaces.provider !== 'sprites' || !config.sprites.org || spritesState(dir).lockedAt) return null;
  const notSet = (why: string) => `Its spend limit is not set yet (${why.replace(/\.$/, '')}). Run sideboard cloud status to set it.`;
  if (!sprite) return notSet('your cloud host did not name the new Sprite');
  try {
    const done = await withOrgToken(deps, config, 'spend limit', (admin) => applySpendLimits(admin, config.name, config.sprites.spendLimitCents));
    return done.set.includes(sprite) || done.ok.includes(sprite) ? null : notSet(`Sprites did not list ${sprite} yet`);
  } catch (err) {
    return notSet(String(err instanceof Error ? err.message : err));
  }
}

/** Move the live root into `pendingRevoke` first, so a crash mid-way still leaves it recorded for the retry. */
async function revokeStackRoots(admin: SpritesApi, dir: string): Promise<string[]> {
  const st = spritesState(dir);
  const ids = [...new Set([...(st.pendingRevoke ?? []), ...(st.root ? [st.root] : [])])];
  setSprites(dir, { pendingRevoke: ids, root: undefined });
  const failed = await revokeTokens(admin, ids);
  setSprites(dir, { pendingRevoke: failed });
  return failed;
}

export type SpritesLockResult = { stopped: string[]; connectorsDeleted: string[]; failed: string[]; linkCut: boolean; hostStopped: boolean };

/** Delete the one grant to the host (§21.24): every workspace's open link ends within seconds (measured 1.4 s). Absent is done. */
async function cutLink(admin: SpritesApi, stack: string): Promise<boolean> {
  const g = linkGrant(stack);
  return admin.deleteGrant(g.service, g.id).then(
    () => true,
    (err: unknown) => isNotFound(err),
  );
}

/** A Sprites stack this Mac runs (or ran): Lock and `destroy` act on it whether or not a live root is still recorded. */
function spritesStack(dir: string): StackConfig | null {
  const config = readStackConfig(dir);
  return config && config.workspaces.provider === 'sprites' && config.sprites.org ? config : null;
}

/**
 * Lock my cloud, the Mac's half. First the link grant is deleted, which cuts
 * every workspace off from the host (§21.24). Then the stack root is revoked,
 * which ends every token the host held, so nothing it holds can start a
 * workspace while the rest runs. Then the stack's Connectors are deleted, and
 * running workspaces are stopped cold in Lock's order (a frozen host may not
 * have). Last, the host Sprite: any checkpoint deleted (none is expected; one
 * would hold the vault's disk and key), then a cold stop, which clears its
 * memory and tmpfs.
 * Idempotent: a second Lock (or the one run when the Mac learns its cloud
 * device was forgotten) finds no root and still stops and deletes. Nothing for
 * a Machines stack, or a Sprites stack never deployed.
 */
export async function lockSpritesStack(dir: string, deps: SpritesMacDeps = defaultSpritesMacDeps()): Promise<SpritesLockResult | null> {
  const config = spritesStack(dir);
  const st = spritesState(dir) as SpritesState & { template?: string };
  if (!config || (!st.root && !(st.pendingRevoke ?? []).length && !st.template && !st.lockedAt)) return null;
  return withOrgToken(deps, config, 'lock', async (admin) => {
    const linkCut = await cutLink(admin, config.name);
    const revokeFailed = await revokeStackRoots(admin, dir);
    const connectors = await deleteStackConnectors(admin, config.name);
    const stopped: string[] = [];
    for (const s of await admin.listSprites()) {
      if (!s.name.startsWith(workspacePrefix(config.name)) || s.status !== 'running') continue;
      await deleteCheckpointsWhileRunning(admin, s.name, 15_000);
      await admin.stopSprite(s.name, { cold: true }).then(() => stopped.push(s.name), () => {});
    }
    const host = hostSpriteName(config.name);
    let hostStopped = false;
    if (await admin.getSprite(host).catch(() => null)) {
      await deleteCheckpointsWhileRunning(admin, host, 15_000);
      hostStopped = await admin.stopSprite(host, { cold: true }).then(
        () => true,
        () => false,
      );
    }
    // The deleted connectors' records go too: nothing recorded survives Lock to be rotated or revived (§21.23).
    setSprites(dir, { lockedAt: Date.now(), connectors: {} });
    return { stopped, connectorsDeleted: connectors.deleted, failed: [...(linkCut ? [] : ['the link grant']), ...revokeFailed, ...connectors.failed], linkCut, hostStopped };
  });
}

/**
 * `destroy` on Sprites, before the local state is discarded: every Sprite of
 * the stack (templates and workspaces), its Connectors, and its roots. Throws
 * if any of it failed; the root ids stay recorded, so `destroy` again retries.
 */
export async function destroySpritesStack(dir: string, deps: SpritesMacDeps): Promise<{ destroyed: string[] }> {
  // A Sprites stack, live root or not (second review, 1): after a Lock the root is gone but its Sprites are not.
  const config = spritesStack(dir);
  if (!config) return { destroyed: [] };
  return withOrgToken(deps, config, 'destroy', async (admin) => {
    const failed: string[] = [];
    const destroyed: string[] = [];
    // The host Sprite itself goes with the host app (host-fly.ts deleteApp); its grant goes first here.
    if (!(await cutLink(admin, config.name))) failed.push('the link grant');
    for (const s of await admin.listSprites()) {
      if (!s.name.startsWith(stackPrefix(config.name))) continue;
      await admin.destroySprite(s.name).then(
        () => destroyed.push(s.name),
        (err) => (isNotFound(err) ? destroyed.push(s.name) : failed.push(s.name)),
      );
    }
    const connectors = await deleteStackConnectors(admin, config.name);
    failed.push(...connectors.failed, ...(await revokeStackRoots(admin, dir)));
    if (failed.length) throw new Error(`Sprites: could not remove ${failed.join(', ')}. Run sideboard cloud destroy again; nothing else was deleted.`);
    return { destroyed };
  });
}

/** The Mac's half of Lock, as one line for the Lock result (or nothing for a Machines stack). */
export async function lockSpritesText(dir: string, deps?: SpritesMacDeps): Promise<string | undefined> {
  return lockSpritesStack(dir, deps).then(
    (r) => (r ? (r.failed.length ? `Sprites: could not revoke or delete ${r.failed.join(', ')}; Lock again to retry.` : `Sprites: workspaces cut off from the host, stack tokens revoked, ${r.connectorsDeleted.length} connector(s) deleted, ${r.stopped.length} workspace(s) stopped${r.hostStopped ? ', the host stopped' : ''}.`) : undefined),
    (err: unknown) => `Sprites: not locked (${err instanceof Error ? err.message : String(err)}); Lock again to retry.`,
  );
}

/**
 * A Lock signed elsewhere (the phone has no Fly login) makes the relay forget this Mac's cloud device. When the
 * Mac learns that (the relay's `forgotten` close, or "not found" for a device it had bound), it runs the Sprites
 * half of Lock itself, once per device (recorded as `forgottenFor`); `lockSpritesStack` is idempotent besides.
 * Preview: until then the phone's Lock says "Sprites tokens end when your Mac next connects" (§21.22a).
 */
export async function followForgottenDevice(dir: string, deps?: SpritesMacDeps): Promise<string | undefined> {
  const st = readMacCloudState(dir);
  const device = st.relay?.deviceId ?? '';
  if (!device || (st.stack?.sprites as { forgottenFor?: string } | undefined)?.forgottenFor === device) return undefined;
  const text = await lockSpritesText(dir, deps);
  if (text && !/^Sprites: (not locked|could not)/.test(text)) setSprites(dir, { forgottenFor: device });
  return text;
}
