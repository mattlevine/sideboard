import { deleteStackConnectors } from './connectors.js';
import { isSessionToken, liveSessionIds } from './org-session.js';
import { parseWorkspaceSpriteName, recoveryName, recoveryTokenSpec, workspacePrefix } from './naming.js';
import { revokeTokens } from './provision.js';
import type { Sprite, SpritesApi } from './sprites-api.js';
import { SpritesHttp } from './sprites-http.js';

/**
 * What only the person's org login can do on Sprites, run from the Mac by
 * `deploy`, `status`, `sync`, Lock's checklist and `recover`
 * (docs/system/self-hosted-cloud.md §21.3, §21.9, §21.12). The host's tokens
 * can do none of it (measured 403): set a spend limit, audit tokens, delete
 * Connectors, revoke its own tokens, or fork a workspace's checkpoint.
 */

/**
 * Per-Sprite hard caps the host cannot lift (§21.9). Applied to every
 * workspace at `deploy`, `status` and `sync`; a restricted token can set none,
 * so a workspace made since the last sync has none until then.
 */
export async function applySpendLimits(admin: SpritesApi, stack: string, cents: number): Promise<{ set: string[]; ok: string[] }> {
  if (!Number.isInteger(cents) || cents < 1) throw new Error('a spend limit is a positive number of cents');
  const set: string[] = [];
  const ok: string[] = [];
  for (const s of await admin.listSprites()) {
    if (!s.name.startsWith(workspacePrefix(stack))) continue;
    if (s.spendLimitCents === cents) ok.push(s.name);
    else (await admin.updateSprite(s.name, { spendLimitCents: cents }), set.push(s.name));
  }
  return { set, ok };
}

/**
 * Org tokens this stack did not mint (§21.18: the CLI once leaked unsaved
 * tokens). `known` holds the ids `deploy` recorded; anything else active is
 * flagged for the person, never revoked automatically.
 */
/**
 * `ownDescriptions`: this command's own short-lived tokens (the host Sprite's access, §21.24). The command revokes every
 * token with that description when it ends, so naming another token that way hides it for one command at most.
 */
export async function auditOrgTokens(admin: SpritesApi, known: Set<string>): Promise<{ unexpected: { id: string; description: string; lastUsedAt: string | null }[] }> {
  const own = (id: string) => [...known].some((k) => k === id || k.endsWith(`:${id}`) || k.startsWith(`${id}:`));
  // This process's own open sessions only, by id (review 10): a session token any other command left live is listed.
  const live = liveSessionIds();
  return { unexpected: (await admin.listTokens()).filter((t) => !t.revoked && !own(t.id) && !live.has(t.id)).map((t) => ({ id: t.id, description: t.description, lastUsedAt: t.lastUsedAt })) };
}

/** The token `fly sprites …` makes for itself from the Fly login, which the person or the Lead runs during setup. */
export const isFlyctlToken = (t: { description: string }): boolean => t.description === 'flyctl';

/** The audit's line for one unexpected org token. */
export function unexpectedTokenLine(t: { id: string; description: string }): string {
  if (isFlyctlToken(t)) return `Sprites org token "flyctl" (${t.id}) is the one the \`fly sprites\` command makes on a computer logged in to Fly. Expected if you or your Lead ran it; revoke it in the Sprites dashboard if not.`;
  return isSessionToken(t)
    ? `A Sideboard command's Sprites org token "${t.description}" (${t.id}) is live: a command running now, or one that ended without revoking it. Revoke it in the Sprites dashboard if none is running.`
    : `Unexpected Sprites org token "${t.description}" (${t.id}); revoke it in the Sprites dashboard if it is not yours.`;
}

/** `fly wireguard list <org>` rows that Sprites made (`sprites-…`): the stack never needs one (§21.4, S2 checks 28 and 31). */
export function spritesPeers(wireguardList: string): string[] {
  return [...wireguardList.matchAll(/(?:^|[│|\s])(sprites-[a-z0-9]+)(?=[│|\s])/gm)].map((m) => m[1]!);
}

/** T14: a workspace's URL stays private (`sprite`, admins only). Anything else is flagged by `status`. */
export function urlPosture(sprites: Sprite[], stack: string): { name: string; auth: string; privateAccess: string }[] {
  return sprites.filter((s) => s.name.startsWith(workspacePrefix(stack)) && (s.url.auth !== 'sprite' || s.url.privateAccess !== 'admins')).map((s) => ({ name: s.name, auth: s.url.auth, privateAccess: s.url.privateAccess }));
}

/**
 * Recovery from a checkpoint (§21.3, S4 check 16), from the Mac: a token for
 * this one workspace forks its latest checkpoint into `<name>-rNN`, then is
 * revoked. The host adopts the new Sprite (it is under the host token's prefix).
 */
export async function recoverFromCheckpoint(admin: SpritesApi, o: { stack: string; workspace: string; base?: string; api?: (token: string) => SpritesApi }): Promise<{ recovered: string; checkpoint: string }> {
  const parsed = parseWorkspaceSpriteName(o.stack, o.workspace);
  if (!parsed) throw new Error(`${o.workspace} is not a workspace of ${o.stack}`);
  const cps = (await admin.listCheckpoints(o.workspace)).sort((a, b) => b.createdAt - a.createdAt);
  if (!cps[0]) throw new Error(`${o.workspace} has no checkpoint to recover from`);
  const existing = new Set((await admin.listSprites()).map((s) => s.name));
  let n = 1;
  while (existing.has(recoveryName(o.workspace, n))) n++;
  const minted = await admin.mintToken(recoveryTokenSpec(o.workspace));
  try {
    const r = (o.api ?? ((t: string) => new SpritesHttp(t, o.base)))(minted.token);
    await r.forkSprite(o.workspace, cps[0].id, recoveryName(o.workspace, n));
  } finally {
    await admin.revokeToken(minted.id).catch(() => {});
  }
  return { recovered: recoveryName(o.workspace, n), checkpoint: cps[0].id };
}

/** Lock's Sprites checklist, from the Mac: delete the stack's Connectors, revoke the host's tokens by id. */
export async function lockSprites(admin: SpritesApi, o: { stack: string; tokenIds: string[] }): Promise<{ connectorsDeleted: string[]; failed: string[] }> {
  const c = await deleteStackConnectors(admin, o.stack);
  const failedTokens = await revokeTokens(admin, o.tokenIds);
  return { connectorsDeleted: c.deleted, failed: [...c.failed, ...failedTokens] };
}
