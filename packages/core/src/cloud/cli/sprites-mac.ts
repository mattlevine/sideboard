import { execFileSync } from 'node:child_process';
import { readMacCloudState, updateMacCloudState } from '../mac-state.js';
import { deleteStackConnectors } from '../sprites/connectors.js';
import { deleteCheckpointsWhileRunning } from '../sprites/lock-order.js';
import type { HostBirthRecord } from '../sprites/host-fly.js';
import { hostOwnership, linkGrant, sameBirth, type HostBirth } from '../sprites/host-sprite.js';
import { applySpendLimits } from '../sprites/mac-ops.js';
import { hostSpriteName, stackPrefix, workspacePrefix } from '../sprites/naming.js';
import { withOrgSession } from '../sprites/org-session.js';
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
 * Each runs with a short-lived org token of its own (org-session.ts), revoked by
 * id when it ends; a failed revoke is reported. The root ids stay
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

type SpritesState = { root?: string; pendingRevoke?: string[]; lockedAt?: number; hostBirth?: HostBirth };
const spritesState = (dir: string) => (readMacCloudState(dir).stack?.sprites ?? {}) as SpritesState;
const setSprites = (dir: string, patch: Partial<SpritesState> & Record<string, unknown>) =>
  updateMacCloudState((st) => ({ ...st, stack: { ...(st.stack ?? {}), sprites: { ...((st.stack?.sprites as object) ?? {}), ...patch } } }), dir);

export async function withOrgToken<T>(deps: SpritesMacDeps, config: StackConfig, what: string, fn: (admin: SpritesApi) => Promise<T>): Promise<T> {
  const fly = await deps.flyLoginToken();
  return withOrgSession((d) => deps.mintOrgToken(fly, config.sprites.org, d), deps.api, `sideboard ${config.name} ${what}`, (s) => fn(s.api));
}

/** The host Sprite's birth record (host-fly.ts, review 2), kept in `state.json` next to the stack's other Sprites state. */
export function macBirthRecord(dir: string): HostBirthRecord {
  return { read: () => spritesState(dir).hostBirth, write: (b) => setSprites(dir, { hostBirth: b }) };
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
    const done = await withOrgToken(deps, config, 'spend limit', async (admin) => {
      // Ownership first (third review): no workspace of the stack's names is changed unless the host is this Mac's.
      if ((await hostOwnership(admin, config.name, spritesState(dir).hostBirth)) !== 'ours') throw new Error(`${hostSpriteName(config.name)} is not the host this Mac created`);
      return applySpendLimits(admin, config.name, config.sprites.spendLimitCents);
    });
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

export type SpritesLockResult = { stopped: string[]; connectorsDeleted: string[]; failed: string[]; linkCut: boolean; hostStopped: boolean; host: 'stopped' | 'absent' | 'failed' | 'not-ours' };

const msg = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** One request, bounded: past `capMs` it fails (never resolves as if it had worked). */
async function within<T>(capMs: number, what: string, f: (capMs: number) => Promise<T>): Promise<T> {
  if (capMs <= 0) throw new Error(`no time left for ${what}`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([f(capMs), new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error(`${what} timed out`)), capMs)))]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Who owns the host Sprite, read first, before Lock or `destroy` changes anything (second review, 1). `not-ours`:
 * a Sprite of the host's name that this Mac did not create, so the stack's grant, connectors and Sprites may be
 * another stack's. `unknown`: it could not be read. Bounded like every request Lock makes.
 */
async function hostOwner(admin: SpritesApi, stack: string, birth: HostBirth | undefined, capMs: number): Promise<{ state: 'ours' | 'absent' | 'not-ours' | 'unknown'; why?: string }> {
  const name = hostSpriteName(stack);
  try {
    const host = await within(capMs, `reading ${name}`, (c) => admin.getSprite(name, { capMs: c }));
    return { state: !host ? 'absent' : sameBirth(birth, host) ? 'ours' : 'not-ours' };
  } catch (err) {
    return { state: 'unknown', why: msg(err) };
  }
}

/** Lock time for the host: what the checkpoints may use, and what is always kept for the final lookup and the cold stop. */
export const HOST_LOCK_BUDGET_MS = 30_000;
const stopReserve = (budgetMs: number) => Math.min(10_000, Math.floor(budgetMs / 3));

/**
 * The host Sprite's half of Lock (reviews 6, 7), for a host this Mac created. Every checkpoint is deleted whether
 * the host runs or not: a checkpoint holds the vault's disk and key, and deleting one starts a stopped Sprite
 * (measured), which the cold stop after it undoes. Then the list is read again, and any checkpoint still there is
 * reported. Then a cold stop unless it is already cold (a suspended one still has its memory). Every request is
 * bounded (second review, 6): the checkpoints get the budget less a reserve, and the final lookup and the stop
 * always get that reserve. Every failure is reported, so the next Lock retries; nothing is swallowed.
 */
async function lockHost(admin: SpritesApi, stack: string, birth: HostBirth | undefined, budgetMs: number): Promise<{ host: SpritesLockResult['host']; failed: string[] }> {
  const deadline = Date.now() + budgetMs;
  const reserve = stopReserve(budgetMs);
  const left = () => deadline - Date.now();
  const forCheckpoints = () => left() - reserve;
  const name = hostSpriteName(stack);
  const failed: string[] = [];
  const replaced = () => ({ host: 'not-ours' as const, failed: [...failed, `${name} was replaced during Lock by a Sprite this Mac did not create; Lock left it alone`] });
  // Right before each change to the host, it is read again (third review, 2): a Sprite created under its name
  // mid-Lock gets none of its checkpoints deleted and is not stopped.
  const stillOurs = async (cap: number, what: string) => {
    const now = await within(cap, `reading ${name} before ${what}`, (capMs) => admin.getSprite(name, { capMs }));
    return !!now && sameBirth(birth, now);
  };
  try {
    const cps = await within(forCheckpoints(), `listing ${name}'s checkpoints`, (capMs) => admin.listCheckpoints(name, { capMs }));
    for (const cp of cps) {
      if (!(await stillOurs(forCheckpoints(), `deleting checkpoint ${cp.id}`))) return replaced();
      await within(forCheckpoints(), `deleting checkpoint ${cp.id}`, (capMs) => admin.deleteCheckpoint(name, cp.id, { capMs })).catch((err) => failed.push(`the host's checkpoint ${cp.id} (${msg(err)})`));
    }
    const still = await within(forCheckpoints(), `listing ${name}'s checkpoints again`, (capMs) => admin.listCheckpoints(name, { capMs }));
    if (still.length) failed.push(`the host's checkpoint(s) ${still.map((c) => c.id).join(', ')}, still there: each holds a copy of the vault's disk and key`);
  } catch (err) {
    failed.push(`the host's checkpoints (${msg(err)})`);
  }
  // Always the stop, even when the checkpoint step failed or ran out of time: it clears the host's memory and tmpfs.
  // The lookup gets a third of what is left, and must find the Sprite this Mac created (third review, 2): one it
  // cannot read is reported and not stopped, one created under its name is left alone.
  let now;
  try {
    now = await within(Math.floor(left() / 3), `reading ${name} before its stop`, (capMs) => admin.getSprite(name, { capMs }));
  } catch (err) {
    return { host: 'failed', failed: [...failed, `the host Sprite's cold stop (not sent: ${msg(err)})`] };
  }
  if (!now) return { host: failed.length ? 'failed' : 'absent', failed };
  if (!sameBirth(birth, now)) return replaced();
  if (now.status === 'cold') return { host: failed.length ? 'failed' : 'stopped', failed };
  const stopped = await within(left(), `${name}'s cold stop`, () => admin.stopSprite(name, { cold: true })).then(
    () => true,
    (err: unknown) => (failed.push(`the host Sprite's cold stop (${msg(err)})`), false),
  );
  return { host: stopped && !failed.length ? 'stopped' : 'failed', failed };
}

/** Delete the one grant to the host (§21.24): every workspace's open link ends within seconds (measured 1.4 s). Absent is done. */
async function cutLink(admin: SpritesApi, stack: string): Promise<boolean> {
  const g = linkGrant(stack);
  // Only a grant that names this stack's host Sprite (fourth review, 2): one with the same service and id that targets
  // another Sprite is not this stack's, and is left alone. Unreadable grants count as not cut, so Lock retries.
  const have = await admin.listGrants().then(
    (all) => all.find((x) => x.service === g.service && x.id === g.id),
    () => 'unread' as const,
  );
  if (have === 'unread') return false;
  if (!have || !have.targetLabels.includes(`sprite.sprite:${hostSpriteName(stack)}`)) return true;
  return admin.deleteGrant(g.service, g.id).then(
    () => true,
    (err: unknown) => isNotFound(err),
  );
}

/**
 * Recorded proof that this Mac deployed the stack on Sprites (fourth review, 2), for when the host Sprite is gone and
 * cannot prove it: a stack root or its pending revoke, the template or tokens a `deploy --workspaces` recorded, the
 * host's birth record, or a destroy this Mac began (`destroying`, so a half-finished teardown can be retried after the
 * host's delete has cleared its birth). Lock's own mark (`lockedAt`) is not proof: Lock runs on stacks it does not own.
 */
function deployedFromThisMac(dir: string): boolean {
  const st = spritesState(dir) as SpritesState & { template?: string; tokenIds?: string[]; destroying?: number };
  return Boolean(st.root || (st.pendingRevoke ?? []).length || st.template || (st.tokenIds ?? []).length || st.hostBirth || st.destroying);
}

/** A Sprites stack this Mac runs (or ran): Lock and `destroy` act on it whether or not a live root is still recorded. */
function spritesStack(dir: string): StackConfig | null {
  // Lenient (third review, 3): Lock, forget and destroy never depend on settings only deploy uses (idle_stop).
  const config = readStackConfig(dir, { teardown: true });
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
 * device was forgotten) finds no root and still stops and deletes. It runs for
 * any Sprites stack, deployed in full or in part (review 8): a host Sprite that
 * exists is locked whether or not `deploy --workspaces` ever ran. Nothing for a
 * Machines stack, and null for a Sprites stack with nothing recorded and no host.
 */
export async function lockSpritesStack(dir: string, deps: SpritesMacDeps = defaultSpritesMacDeps(), opts: { hostBudgetMs?: number } = {}): Promise<SpritesLockResult | null> {
  const config = spritesStack(dir);
  if (!config) return null;
  const st = spritesState(dir) as SpritesState & { template?: string };
  const recorded = Boolean(st.root || (st.pendingRevoke ?? []).length || st.template || st.lockedAt || st.hostBirth);
  return withOrgToken(deps, config, 'lock', async (admin) => {
    const budgetMs = opts.hostBudgetMs ?? HOST_LOCK_BUDGET_MS;
    // Ownership first (second review, 1): nothing below runs against a stack whose host this Mac did not create.
    const owner = await hostOwner(admin, config.name, st.hostBirth, stopReserve(budgetMs));
    if (!recorded && owner.state === 'absent') return null;
    if (owner.state === 'not-ours' || owner.state === 'unknown') {
      // Only what is provably this Mac's: the stack roots it minted, by id. The grant, connectors and Sprites of this
      // stack's names are left alone, and their records kept, so a later Lock can finish once the host is settled.
      const revokeFailed = await revokeStackRoots(admin, dir);
      setSprites(dir, { lockedAt: Date.now() });
      const host = hostSpriteName(config.name);
      const why = owner.state === 'not-ours' ? `${host}, which is not the Sprite this Mac created` : `${host} (could not read it: ${owner.why})`;
      return { stopped: [], connectorsDeleted: [], failed: [`${why}: only this Mac's stack tokens were revoked; the stack's grant, connectors and Sprites were left alone`, ...revokeFailed], linkCut: false, hostStopped: false, host: owner.state === 'not-ours' ? 'not-ours' : 'failed' };
    }
    const linkCut = await cutLink(admin, config.name);
    const revokeFailed = await revokeStackRoots(admin, dir);
    const connectors = await deleteStackConnectors(admin, config.name);
    const stopped: string[] = [];
    const stopFailed: string[] = [];
    for (const s of await admin.listSprites()) {
      if (!s.name.startsWith(workspacePrefix(config.name)) || s.status !== 'running') continue;
      await deleteCheckpointsWhileRunning(admin, s.name, 15_000);
      await admin.stopSprite(s.name, { cold: true }).then(
        () => stopped.push(s.name),
        (err: unknown) => stopFailed.push(`${s.name}'s cold stop (${msg(err)})`),
      );
    }
    const host = owner.state === 'absent' ? { host: 'absent' as const, failed: [] } : await lockHost(admin, config.name, st.hostBirth, budgetMs);
    // The deleted connectors' records go too: nothing recorded survives Lock to be rotated or revived (§21.23).
    // `lockedAt` records that Lock ran, not that it finished: `failed` says what is left, and the next Lock retries it.
    setSprites(dir, { lockedAt: Date.now(), connectors: {} });
    const failed = [...(linkCut ? [] : ['the link grant']), ...revokeFailed, ...connectors.failed, ...stopFailed, ...host.failed];
    return { stopped, connectorsDeleted: connectors.deleted, failed, linkCut, hostStopped: host.host === 'stopped', host: host.host };
  });
}

/**
 * `destroy` on Sprites, before the local state is discarded: every Sprite of
 * the stack (templates and workspaces), its Connectors, and its roots. Throws
 * if any of it failed; the root ids stay recorded, so `destroy` again retries.
 */
export async function destroySpritesStack(dir: string, deps: SpritesMacDeps): Promise<{ destroyed: string[]; skipped?: string }> {
  // A Sprites stack, live root or not (second review, 1): after a Lock the root is gone but its Sprites are not.
  const config = spritesStack(dir);
  if (!config) return { destroyed: [] };
  return withOrgToken(deps, config, 'destroy', async (admin) => {
    // Ownership first (second review, 1): a host Sprite this Mac did not create means the stack's names may be another
    // stack's, so nothing is deleted. The host's own delete (host-fly.ts deleteApp) checks again.
    const owner = await hostOwner(admin, config.name, spritesState(dir).hostBirth, 30_000);
    const host = hostSpriteName(config.name);
    if (owner.state === 'not-ours') throw new Error(`${host} is not the Sprite this Mac created (its creation time or URL differ). Nothing was deleted: the stack's grant, connectors and Sprites may be another stack's.`);
    if (owner.state === 'unknown') throw new Error(`Could not read ${host} (${owner.why}). Nothing was deleted; run sideboard cloud destroy again.`);
    // A missing host proves nothing (fourth review, 2): without this Mac's own record of deploying the stack, the
    // stack's names may be another stack's, so nothing on Sprites is deleted (the rest of destroy still runs).
    if (owner.state === 'absent' && !deployedFromThisMac(dir)) {
      return { destroyed: [], skipped: `Nothing on Sprites was deleted: ${host} does not exist and this Mac has no record of deploying ${config.name} there. Delete any ${stackPrefix(config.name)} Sprites in the Sprites dashboard if they are yours.` };
    }
    // From here this Mac owns the teardown; the mark lets a retry finish it after the host's delete clears its birth.
    setSprites(dir, { destroying: Date.now() });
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
    (r) => (r ? (r.failed.length ? `Sprites: could not revoke or stop everything (${r.failed.join('; ')}). Lock again to retry.` : `Sprites: workspaces cut off from the host, stack tokens revoked, ${r.connectorsDeleted.length} connector(s) deleted, ${r.stopped.length} workspace(s) stopped${r.hostStopped ? ', the host stopped' : ''}.`) : undefined),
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
