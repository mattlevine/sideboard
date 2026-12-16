import { forkTokenSpec, hostTokenSpec, templateName, usageTokenSpec } from './naming.js';
import type { MintedToken, NetworkRule, SpritesApi } from './sprites-api.js';

/**
 * What `deploy` and `upgrade` do on Sprites with the person's org login
 * (docs/system/self-hosted-cloud.md §21.3). The org token is never stored: it
 * builds the template and mints the stack's narrow tokens, then the CLI
 * revokes it by id.
 *
 * - The **template** `<stack>-ws-tpl-<release>` is made by the org login, so it
 *   can carry what forks inherit and a restricted token cannot set: the base
 *   network policy (deny by default) and `auto_idle: "warm"` (no workspace
 *   suspends on its own). Its one checkpoint, commented `release <release>`,
 *   is what workspaces fork. It is then stopped cold.
 * - The **tokens**: a fork token (that template only), a host token
 *   (`<stack>-ws-w-`, never the template), and a usage token. Each is a child
 *   of the org token the CLI holds, so its id is what `rotate` and Lock revoke.
 */

export const TEMPLATE_IDLE = 'warm';

export type Template = { name: string; checkpoint: string };

export async function ensureTemplate(admin: SpritesApi, o: { stack: string; release: string; policy: NetworkRule[]; prepare?: (name: string) => Promise<void> }): Promise<Template> {
  const name = templateName(o.stack, o.release);
  const comment = `release ${o.release}`;
  const existing = await admin.getSprite(name);
  if (existing) {
    const cp = (await admin.listCheckpoints(name)).find((c) => c.comment === comment);
    if (cp) return { name, checkpoint: cp.id };
  } else {
    await admin.createSprite({ name, config: { autoIdle: TEMPLATE_IDLE } });
  }
  await admin.updateSprite(name, { config: { autoIdle: TEMPLATE_IDLE } });
  await admin.setPolicy(name, o.policy);
  await o.prepare?.(name);
  const cp = await admin.createCheckpoint(name, comment);
  await admin.stopSprite(name, { cold: true });
  return { name, checkpoint: cp.id };
}

export type StackTokens = { fork: MintedToken; host: MintedToken; usage: MintedToken };

export async function mintStackTokens(admin: SpritesApi, o: { stack: string; release: string; maxSprites: number }): Promise<StackTokens> {
  const fork = await admin.mintToken(forkTokenSpec(o.stack, o.release, o.maxSprites));
  const host = await admin.mintToken(hostTokenSpec(o.stack));
  const usage = await admin.mintToken(usageTokenSpec(o.stack));
  return { fork, host, usage };
}

/** Revoke by id, every one attempted; the ids that failed are returned for `status` to flag. */
export async function revokeTokens(admin: SpritesApi, ids: string[]): Promise<string[]> {
  const failed: string[] = [];
  for (const id of ids) await admin.revokeToken(id).catch(() => failed.push(id));
  return failed;
}
