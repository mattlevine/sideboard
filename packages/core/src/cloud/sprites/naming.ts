import { createHash } from 'node:crypto';
import type { SpriteAction, TokenSpec } from './sprites-api.js';

/**
 * Names carry the scope on Sprites (docs/system/self-hosted-cloud.md §21.3),
 * because a restricted token cannot set labels and a fork inherits its
 * source's. Every Sprite of a stack is under `<stack>-ws-`:
 *
 * | Sprite                      | Name                                   |
 * |-----------------------------|----------------------------------------|
 * | template, one per release   | `<stack>-ws-tpl-<release>`             |
 * | workspace                   | `<stack>-ws-w-<proj8>-<id10>`          |
 * | its recovery from checkpoint| `<workspace name>-r<nn>`               |
 *
 * `<proj8>` and `<id10>` have fixed lengths, so no workspace's name is a
 * prefix of another's: that is what lets a recovery token's `name_prefix`
 * cover one workspace and its own recoveries only. `<id10>` is derived from
 * the create's `opId`, so a retried create finds its Sprite by name even
 * after the host lost its own records (§18.3).
 */

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';

function base32(bytes: Buffer, n: number): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5 && out.length < n) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    if (out.length >= n) break;
  }
  return out;
}

function hashed(domain: string, value: string, n: number): string {
  return base32(createHash('sha256').update(`sideboard-sprites/${domain}\n${value}`).digest(), n);
}

/**
 * The segments Sideboard appends to a stack name (`-ws-`, `-p-`, `-all`). A stack name containing one could sit
 * inside another stack's prefix or label (stack `foo` owns `foo-ws-`; a stack `foo-ws-x` would be under it), so
 * no stack name may contain them (second review).
 */
export const RESERVED_STACK_SEGMENTS = ['-ws', '-p-', '-all'] as const;

/** Stack names are already `[a-z0-9-]` (stack.toml); this refuses anything a Sprite name cannot carry, or that could cover another stack. */
export function assertStackName(stack: string): void {
  // No `--` either: the host's internal address splits on it (`link--<stack>-host--default.sprite.internal`, §21.24).
  if (!/^[a-z][a-z0-9-]{0,23}$/.test(stack) || stack.endsWith('-') || stack.includes('--')) throw new Error(`stack name ${JSON.stringify(stack)} cannot name Sprites`);
  const seg = RESERVED_STACK_SEGMENTS.find((x) => stack.includes(x));
  if (seg) throw new Error(`stack name ${JSON.stringify(stack)} contains "${seg}", which Sideboard appends to stack names`);
}

/**
 * The cloud host's own Sprite (§21.24). Outside `<stack>-ws-`, so no stack token
 * (fork, host, recovery) can start, stop, exec into, checkpoint or suspend it:
 * only the person's login, through the Mac.
 */
export const hostSpriteName = (stack: string): string => `${stack}-host`;
/** The host's one service with an endpoint: the router, TCP on 8791. */
export const HOST_LINK_SERVICE = 'link';
/** The one grant naming the host: every workspace of the stack (`<stack>-all`) may call `link` on exactly this Sprite. */
export const linkGrantId = (stack: string): string => `${stack}-link`;
/** The second grant naming the host, only where `deploy` set automations up: their Sprites carry no other label. */
export const automationLinkGrantId = (stack: string): string => `${stack}-link-auto`;
/** How a workspace reaches the host: the grant's internal address (measured: `<service>--<sprite>--default.sprite.internal`). */
export const hostLinkAddress = (stack: string): string => `${HOST_LINK_SERVICE}--${hostSpriteName(stack)}--default.sprite.internal`;

export const projectSlug = (project: string): string => hashed('project', project, 8);
export const opSlug = (opId: string): string => hashed('op', opId, 10);

export function stackPrefix(stack: string): string {
  assertStackName(stack);
  return `${stack}-ws-`;
}

/** Everything the host token may touch: workspaces, never the template. */
export function workspacePrefix(stack: string): string {
  return `${stackPrefix(stack)}w-`;
}

export function projectPrefix(stack: string, project: string): string {
  return `${workspacePrefix(stack)}${projectSlug(project)}-`;
}

/** The label a stack-wide key's connector requires: the release template carries it, so every workspace of the stack does (SP-d). */
export function stackLabel(stack: string): string {
  return `${stack}-all`;
}

/** The label a project's connectors require (§21.6): only Sprites forked from its project template carry it. */
export function projectLabel(stack: string, project: string): string {
  return `${stack}-p-${projectSlug(project)}`;
}

/** `<stack>-ws-tpl-<release>-<proj8>`: the release template, labeled for one project's connectors, made by the Mac. */
export function projectTemplateName(stack: string, release: string, project: string): string {
  return `${templateName(stack, release)}-${projectSlug(project)}`;
}

export function templateName(stack: string, release: string): string {
  const r = release.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!r) throw new Error('empty release');
  return `${stackPrefix(stack)}tpl-${r}`;
}

export function workspaceSpriteName(stack: string, project: string, opId: string): string {
  return `${projectPrefix(stack, project)}${opSlug(opId)}`;
}

/**
 * A prompt automation's workspace (docs/system/cloud-automations-prompts.md): under
 * `<stack>-ws-w-`, so the host token and the pool reach it like any workspace, with
 * `autoruns` where the project's eight letters go, so its cost is the automations'.
 */
export function automationWorkspaceName(stack: string, opId: string): string {
  return `${automationWorkspacePrefix(stack)}${opSlug(opId)}`;
}

function automationWorkspacePrefix(stack: string): string {
  return `${workspacePrefix(stack)}autoruns-`;
}

/** `<stack>-ws-w-<proj8>-<id10>`, optionally followed by recovery suffixes `-rNN`. */
export function parseWorkspaceSpriteName(stack: string, name: string): { proj8: string; id10: string; recoveries: number } | null {
  const m = new RegExp(`^${workspacePrefix(stack).replace(/-/g, '\\-')}([a-z2-7]{8})-([a-z2-7]{10})((?:-r\\d{2})*)$`).exec(name);
  return m ? { proj8: m[1], id10: m[2], recoveries: m[3] ? m[3].length / 4 : 0 } : null;
}

export function recoveryName(name: string, n: number): string {
  if (!Number.isInteger(n) || n < 1 || n > 99) throw new Error('recovery number out of range');
  return `${name}-r${String(n).padStart(2, '0')}`;
}

const DAY = 24 * 60 * 60;
export const STACK_TOKEN_TTL = 90 * DAY;
export const RECOVERY_TOKEN_TTL = 600;

/** The host token's actions: run every workspace, never create, fork or restore (an in-place restore is refused to it anyway). */
export const HOST_ACTIONS: SpriteAction[] = ['read', 'exec', 'fs', 'start', 'stop', 'destroy', 'checkpoint', 'services', 'update'];

/**
 * Fork the release template and the project templates named (each by name: the
 * platform takes no globs and refuses a name that does not exist), and create
 * (a fork is a create) under `<stack>-ws-`; read, exec or change nothing.
 */
export function forkTokenSpec(stack: string, release: string, maxSprites: number, projectTemplates: string[] = []): TokenSpec {
  const sprites: Record<string, SpriteAction[]> = { [templateName(stack, release)]: ['fork'], '*': ['create'] };
  for (const t of projectTemplates) {
    if (!t.startsWith(`${templateName(stack, release)}-`)) throw new Error(`${t} is not a project template of this release`);
    sprites[t] = ['fork'];
  }
  return { description: `sideboard ${stack} fork token (${release})`, ttl: STACK_TOKEN_TTL, namePrefix: stackPrefix(stack), sprites, maxSprites };
}

export function hostTokenSpec(stack: string): TokenSpec {
  return { description: `sideboard ${stack} host token`, ttl: STACK_TOKEN_TTL, namePrefix: workspacePrefix(stack), sprites: { '*': [...HOST_ACTIONS] } };
}

export function usageTokenSpec(stack: string): TokenSpec {
  return { description: `sideboard ${stack} usage token`, ttl: STACK_TOKEN_TTL, privileges: ['usage.read'] };
}

/** Minted by the Mac for one checkpoint recovery; the host never holds it (§21.3, §21.18). */
export function recoveryTokenSpec(workspaceName: string): TokenSpec {
  return { description: `sideboard recovery of ${workspaceName}`, ttl: RECOVERY_TOKEN_TTL, namePrefix: workspaceName, sprites: { [workspaceName]: ['fork'], '*': ['create'] }, maxSprites: 1 };
}

/**
 * Cloud automations (docs/system/cloud-automations-sandbox.md): one Sprite per
 * automation, `<stack>-ws-a-<id10>`, forked from `<stack>-ws-tpl-<release>-auto`.
 * Outside `<stack>-ws-w-`, so the workspace pool never lists, counts or stops
 * one; inside `<stack>-ws-`, so the fork token may create it and `destroy`
 * removes it. The template is outside the automation token's prefix: the host
 * can run in an automation's Sprite, never in what every one is forked from.
 */
export function automationPrefix(stack: string): string {
  return `${stackPrefix(stack)}a-`;
}

export function automationSpriteName(stack: string, automationId: string): string {
  return `${automationPrefix(stack)}${hashed('automation', automationId, 10)}`;
}

export function automationTemplateName(stack: string, release: string): string {
  return `${templateName(stack, release)}-auto`;
}

/** The automation Sprites' own label. Never {@link stackLabel}: a stack-wide Connector requires that one. `-ws` is in no stack's name. */
export function automationLabel(stack: string): string {
  assertStackName(stack);
  return `${stack}-ws-auto`;
}

/** An automation's Sprite, template or prompt-run workspace: what the automations' budget pays for, and the workspaces' leaves out. */
export function isAutomationResource(stack: string, name: string): boolean {
  return name.startsWith(automationPrefix(stack)) || name.startsWith(automationWorkspacePrefix(stack)) || (name.startsWith(`${stackPrefix(stack)}tpl-`) && name.endsWith('-auto'));
}

/** A Sprite that runs a person's work: a workspace or an automation. Spend limits, the URL posture and Lock cover both. */
export function isRunSprite(stack: string, name: string): boolean {
  return name.startsWith(workspacePrefix(stack)) || name.startsWith(automationPrefix(stack));
}

export function automationTokenSpec(stack: string): TokenSpec {
  return { description: `sideboard ${stack} automation token`, ttl: STACK_TOKEN_TTL, namePrefix: automationPrefix(stack), sprites: { '*': ['read', 'exec', 'fs', 'start', 'stop', 'destroy', 'update'] } };
}
