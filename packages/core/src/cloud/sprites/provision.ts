import { HARNESS_REGISTRY } from '../harness-pins.js';
import { automationLabel, automationTemplateName, automationTokenSpec, forkTokenSpec, hostTokenSpec, projectLabel, projectTemplateName, stackLabel, templateName, usageTokenSpec } from './naming.js';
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

/**
 * While `prepare` runs, and nothing else: the OS package mirrors, so the setup's
 * `apt-get` works (review blocker 2: under the deny-all base it could not), and
 * the npm registry the pinned harness CLIs come from (harness-pins.ts).
 */
export const TEMPLATE_SETUP_POLICY: NetworkRule[] = [{ include: 'os-packages' }, { action: 'allow', domain: new URL(HARNESS_REGISTRY).hostname }, { action: 'deny', domain: '*' }];

export async function ensureTemplate(admin: SpritesApi, o: { stack: string; release: string; policy: NetworkRule[]; setupPolicy?: NetworkRule[]; prepare?: (name: string) => Promise<void> }): Promise<Template> {
  const name = templateName(o.stack, o.release);
  const comment = `release ${o.release}`;
  const existing = await admin.getSprite(name);
  if (existing) {
    const cp = (await admin.listCheckpoints(name)).find((c) => c.comment === comment);
    if (cp) return { name, checkpoint: cp.id };
  } else {
    await admin.createSprite({ name, config: { autoIdle: TEMPLATE_IDLE } });
  }
  // The stack's label (SP-d): a stack-wide key's connector requires it, and every fork inherits it.
  await admin.updateSprite(name, { config: { autoIdle: TEMPLATE_IDLE }, labels: [stackLabel(o.stack)] });
  try {
    if (o.prepare) {
      await admin.setPolicy(name, o.setupPolicy ?? TEMPLATE_SETUP_POLICY);
      await o.prepare(name);
    }
  } finally {
    // The base policy, before the checkpoint every workspace forks: the setup's package access is not
    // inherited. A failed setup does not leave the template with it either.
    await admin.setPolicy(name, o.policy);
  }
  const cp = await admin.createCheckpoint(name, comment);
  await admin.stopSprite(name, { cold: true });
  return { name, checkpoint: cp.id };
}

export type StackTokens = { fork: MintedToken; host: MintedToken; usage: MintedToken };

/**
 * A project's template, for its connectors (§21.6): a fork of the release
 * template that the org login labels `projectLabel`, checkpointed and stopped.
 * Workspaces of that project fork it and inherit the label; a restricted token
 * can neither set a label nor create under a name a connector covers (both
 * measured), so this is how a label reaches only that project's Sprites.
 */
export async function ensureProjectTemplate(admin: SpritesApi, o: { stack: string; release: string; template: Template; project: string }): Promise<Template> {
  const name = projectTemplateName(o.stack, o.release, o.project);
  const label = projectLabel(o.stack, o.project);
  const comment = `release ${o.release} project ${label}`;
  if (await admin.getSprite(name)) {
    const cp = (await admin.listCheckpoints(name)).find((c) => c.comment === comment);
    if (cp) return { name, checkpoint: cp.id };
  } else {
    await admin.forkSprite(o.template.name, o.template.checkpoint, name);
  }
  // The stack's label and the project's: the project's workspaces reach stack-wide keys and their own.
  await admin.updateSprite(name, { labels: [stackLabel(o.stack), label] });
  const cp = await admin.createCheckpoint(name, comment);
  await admin.stopSprite(name, { cold: true });
  return { name, checkpoint: cp.id };
}

/**
 * The release's automation template (docs/system/cloud-automations-sandbox.md): made from nothing, not forked from the
 * workspace template, and never carrying the stack's label, so no stack-wide Connector reaches an automation's Sprite.
 * Its one checkpoint's comment holds the Vercel CLI version, so a Mac that updates the CLI gets it rebuilt.
 */
export async function ensureAutomationTemplate(admin: SpritesApi, o: { stack: string; release: string; vercelVersion: string; policy: NetworkRule[]; setupPolicy?: NetworkRule[]; prepare?: (name: string) => Promise<void> }): Promise<Template> {
  const name = automationTemplateName(o.stack, o.release);
  const comment = `release ${o.release} vercel ${o.vercelVersion}`;
  if (await admin.getSprite(name)) {
    const cp = (await admin.listCheckpoints(name)).find((c) => c.comment === comment);
    if (cp) return { name, checkpoint: cp.id };
  } else {
    await admin.createSprite({ name, config: { autoIdle: TEMPLATE_IDLE } });
  }
  await admin.updateSprite(name, { config: { autoIdle: TEMPLATE_IDLE }, labels: [automationLabel(o.stack)] });
  try {
    if (o.prepare) {
      await admin.setPolicy(name, o.setupPolicy ?? TEMPLATE_SETUP_POLICY);
      await o.prepare(name);
    }
  } finally {
    await admin.setPolicy(name, o.policy);
  }
  const cp = await admin.createCheckpoint(name, comment);
  await admin.stopSprite(name, { cold: true });
  return { name, checkpoint: cp.id };
}

/** The host's token for the automations' Sprites, a child of the stack root like the others. */
export const mintAutomationToken = (admin: SpritesApi, stack: string): Promise<MintedToken> => admin.mintToken(automationTokenSpec(stack));

export async function mintStackTokens(admin: SpritesApi, o: { stack: string; release: string; maxSprites: number; projectTemplates?: string[] }): Promise<StackTokens> {
  const fork = await admin.mintToken(forkTokenSpec(o.stack, o.release, o.maxSprites, o.projectTemplates));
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
