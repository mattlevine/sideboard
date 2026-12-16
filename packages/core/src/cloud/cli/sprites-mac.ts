import { execFileSync } from 'node:child_process';
import { readMacCloudState, updateMacCloudState } from '../mac-state.js';
import { deleteStackConnectors } from '../sprites/connectors.js';
import { deleteCheckpointsWhileRunning } from '../sprites/lock-order.js';
import { stackPrefix, workspacePrefix } from '../sprites/naming.js';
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

async function withOrgToken<T>(deps: SpritesMacDeps, config: StackConfig, what: string, fn: (admin: SpritesApi) => Promise<T>): Promise<T> {
  const description = `sideboard ${config.name} ${what}`;
  const admin = deps.api(await deps.mintOrgToken(await deps.flyLoginToken(), config.sprites.org, description));
  try {
    return await fn(admin);
  } finally {
    // Its own token last: revoking it ends this client.
    for (const t of await admin.listTokens().catch(() => [])) if (t.description === description && !t.revoked) await admin.revokeToken(t.id).catch(() => {});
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

export type SpritesLockResult = { stopped: string[]; connectorsDeleted: string[]; failed: string[] };

/**
 * Lock my cloud, the Mac's half: running workspaces stopped cold in Lock's
 * order (a frozen host may not have), the stack's Connectors deleted, then the
 * stack root revoked, which ends every token the host held. Nothing for a
 * Machines stack, or a Sprites stack never deployed.
 */
export async function lockSpritesStack(dir: string, deps: SpritesMacDeps = defaultSpritesMacDeps()): Promise<SpritesLockResult | null> {
  const config = readStackConfig(dir);
  const st = spritesState(dir);
  if (!config || config.workspaces.provider !== 'sprites' || !config.sprites.org || (!st.root && !(st.pendingRevoke ?? []).length)) return null;
  return withOrgToken(deps, config, 'lock', async (admin) => {
    const stopped: string[] = [];
    for (const s of await admin.listSprites()) {
      if (!s.name.startsWith(workspacePrefix(config.name)) || s.status !== 'running') continue;
      await deleteCheckpointsWhileRunning(admin, s.name, 15_000);
      await admin.stopSprite(s.name, { cold: true }).then(() => stopped.push(s.name), () => {});
    }
    const connectors = await deleteStackConnectors(admin, config.name);
    const failed = [...(await revokeStackRoots(admin, dir)), ...connectors.failed];
    setSprites(dir, { lockedAt: Date.now() });
    return { stopped, connectorsDeleted: connectors.deleted, failed };
  });
}

/**
 * `destroy` on Sprites, before the local state is discarded: every Sprite of
 * the stack (templates and workspaces), its Connectors, and its roots. Throws
 * if any of it failed; the root ids stay recorded, so `destroy` again retries.
 */
export async function destroySpritesStack(dir: string, deps: SpritesMacDeps): Promise<{ destroyed: string[] }> {
  const config = readStackConfig(dir);
  const st = spritesState(dir);
  if (!config || !config.sprites.org || (!st.root && !(st.pendingRevoke ?? []).length)) return { destroyed: [] };
  return withOrgToken(deps, config, 'destroy', async (admin) => {
    const failed: string[] = [];
    const destroyed: string[] = [];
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
