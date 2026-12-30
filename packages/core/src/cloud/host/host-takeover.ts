import { handoffParts, HANDOFF_MAX_PARTS, type HandoffPackage } from '../handoff-wire.js';
import { opFingerprint } from '../op-envelope.js';
import { SIGN_IN_LABELS } from '../sign-in.js';
import type { MirrorChatEntry } from '../mirror-wire.js';
import type { CloudHost } from './cloud-host.js';
import { TakeoverRefused, type Adds, type LeadRecord, type LeadTakeover, type TakeoverProgress } from './host-lead.js';
import { askedChats, claimAsked, claimedAsked, deliverAsked, releaseAsked } from './host-asked.js';
import { mirrorState } from './host-mirror-ops.js';
import { hashName } from './host-mirror-store.js';
import type { WorkspacePoolManager } from './host-pool.js';
import { createRefusal, startRefusal } from './pool-room.js';
import { isRunRow } from './pool-runs.js';
import type { WorkspaceRow } from './machine-registry.js';
import { usableSignIn } from './host-sign-in.js';
import type { HostWorkspaces } from './host-workspaces.js';

/**
 * The cloud host continuing a workspace its Mac stopped answering for
 * (docs/system/self-hosted-cloud.md §25.3, F11): a new cloud workspace on the
 * same project and branch, given the mirrored files, chats and sessions, then
 * told to go on. Every step has an id from the workspace and the leader
 * number, so doing it again after a failure or a restart repeats nothing.
 */

type Pool = { pool: WorkspacePoolManager; workspaces: HostWorkspaces };

const pools = new WeakMap<CloudHost, Pool>();

/** A host with a workspace pool can continue a workspace; one without cannot. */
export function attachTakeover(pool: WorkspacePoolManager, workspaces: HostWorkspaces): void {
  pools.set(pool.host, { pool, workspaces });
}

/** A new machine boots; then cloning, setup and a large session all happen before the answer. */
const READY_TIMEOUT_MS = 5 * 60_000;
const HANDOFF_TIMEOUT_MS = 20 * 60_000;
const PRINCIPAL = 'cloud-host';

export const CONTINUE_PROMPT =
  'Your Mac dropped mid-turn, so this chat is continuing in your cloud. The files and the session are from the last copy it sent, which may be a little behind. ' +
  'Before repeating anything that reaches outside this workspace (a push, a merge, a comment, a message, a post, a deploy), check whether it already happened. Then carry on with what you were doing.';

/** With what the Mac could not copy named, so nothing is taken to be there that is not. */
const continuePrompt = (left: string[] | undefined): string =>
  left?.length ? `${CONTINUE_PROMPT}\n\nNot copied from your Mac, so missing or out of date here: ${left.join('; ')}.` : CONTINUE_PROMPT;

export const OVER_GRANTS = 'its cloud workspace is from an older release and would give this chat more permissions than your Mac does';

/**
 * A workspace built by this release runs each chat as the Mac has it. One of an
 * earlier release, kept for the work in it, runs every chat with the
 * workspace's own permissions, so it takes none the Mac gives fewer.
 */
export function overGrants({ pool }: Pool, row: WorkspaceRow, chatIds: string[]): boolean {
  const full = (chatId: string) => mirrorState(pool.host).mirror.handoff(chatId).record?.fields.autonomy === 'full';
  return row.image !== pool.config.image && row.autonomy === 'full' && !chatIds.every(full);
}

const harnessOf = (chat: MirrorChatEntry) => (chat.agent === 'claude' || chat.agent === 'codex' ? chat.agent : null);

export function hostTakeover(host: CloudHost): LeadTakeover {
  return {
    blocker: (workspaceId, running, ahead = 0, adds) => blocker(host, workspaceId, running, ahead, adds)?.why ?? null,
    onlyRoom: (workspaceId, running, ahead, adds) => {
      const cap = blocker(host, workspaceId, running, ahead, adds)?.cap;
      return cap === 'max_creates_per_hour' ? 'hourly' : cap === 'max_running';
    },
    needs: (workspaceId, chatIds) => needs(host, workspaceId, chatIds),
    take: (workspaceId, record, progress) => continueWorkspace(host, workspaceId, record, progress),
    release: (target) => release(host, target),
    asks: {
      chats: (workspaceId) => askedChats(host, workspaceId),
      claim: (workspaceId, chatIds) => claimAsked(host, workspaceId, chatIds),
      release: (workspaceId) => releaseAsked(host, workspaceId),
      claimed: () => claimedAsked(host),
      deliver: (workspaceId, target, current) => deliverAsked(host, workspaceId, target, current),
    },
  };
}

/** `why` is said to the person, so each names what is missing. `cap`: the limit of theirs that refused, if one did. */
type Blocker = { why: string; cap: string | null };

/** Room is asked for last, so a `cap` of the hourly create limit or `max_running` means everything before it is in order. */
function blocker(host: CloudHost, workspaceId: string, running: string[], ahead: number, adds?: Adds): Blocker | null {
  const no = (why: string): Blocker => ({ why, cap: null });
  const attached = pools.get(host);
  if (!attached) return no('your cloud host runs no workspaces');
  const { mirror } = mirrorState(host);
  const workspace = mirror.workspace(workspaceId);
  if (!workspace) return no('it is not copied to your cloud');
  if (!workspace.repo) return no('it has no GitHub repository');
  if (running.length === 0) return null;
  const chats = workspace.chats.filter((c) => running.includes(c.chatId));
  const services = new Set(chats.map(harnessOf));
  const [service] = services;
  if (chats.length < running.length || !service || services.has(null)) return no('only Claude and Codex chats continue in the cloud');
  if (services.size > 1) return no('chats of two different agents are running here');
  if (!usableSignIn(host.store.vault().items, service, new Set(host.state.revoked))) return no(`sign in to ${SIGN_IN_LABELS[service]} for your cloud (Settings → Cloud)`);
  const files = mirror.filesState(workspaceId);
  if (!files?.snapshotId) return no(files?.why || 'its files have not reached your cloud yet');
  if (!chats.every((c) => mirror.hasRecord(c.chatId))) return no('its chat has not reached your cloud yet');
  const own = earlier(attached, workspaceId, service);
  if (own && overGrants(attached, own, running)) return no(OVER_GRANTS);
  return noRoom(attached, workspaceId, service, ahead, adds);
}

/**
 * The cloud workspace an earlier takeover of this one made, free to take it again: what it ran is back on the Mac, or it ran
 * nothing. One made by another release still runs that release's code, so it is left, unless work is kept in it for the person.
 */
function earlier({ pool }: Pool, workspaceId: string, harness: string): WorkspaceRow | undefined {
  const from = hashName(workspaceId);
  const current = (r: WorkspaceRow) => Boolean(r.kept) || (Boolean(r.returned) && r.image === pool.config.image);
  return pool.host.machines.all().find((r) => r.takenFrom === from && current(r) && r.harness === harness && r.machineId && r.state !== 'archived' && r.state !== 'failed' && !r.archiving);
}

/**
 * What a takeover of these chats needs: a new cloud workspace, against the hourly create limit, or one made before. A
 * returned one is not counted against the machine limit until it is used again, so using it adds a machine; a kept one is counted.
 */
function needs(host: CloudHost, workspaceId: string, chatIds: string[]): { create: boolean; machine: boolean } {
  const attached = pools.get(host);
  const chat = mirrorState(host).mirror.workspace(workspaceId)?.chats.find((c) => chatIds.includes(c.chatId));
  const service = chat && harnessOf(chat);
  const own = attached && service ? earlier(attached, workspaceId, service) : undefined;
  return own ? { create: false, machine: Boolean(own.returned) } : { create: true, machine: true };
}

/** Asked before the Mac is told the cloud could continue: the pool's limits, without reserving (§12). */
function noRoom(attached: Pool, workspaceId: string, harness: string, ahead: number, adds?: Adds): Blocker | null {
  const { pool } = attached;
  // A workspace started now would get no lease and be stopped, with the Mac's turn paused for it.
  const { unmetered } = pool;
  if (unmetered) return { why: `${unmetered}, so nothing can run there yet`, cap: null };
  const own = earlier(attached, workspaceId, harness);
  // One whose work went back to the Mac makes way for a new one.
  const refusal = own ? startRefusal(pool, own.machineId!, ahead) : createRefusal(pool, pool.config.size, null, (r) => Boolean(r.returned), ahead, adds);
  if (!refusal) return null;
  return { why: refusal.title === 'locked' ? 'your cloud is locked' : refusal.title, cap: refusal.cap };
}

/** Workspaces whose work went back to the Mac are kept until their place is wanted. */
async function makeRoom({ pool, workspaces }: Pool): Promise<void> {
  const live = () => pool.host.machines.all().filter((r) => r.state !== 'archived' && r.state !== 'failed' && !isRunRow(r));
  for (const row of live().filter((r) => r.returned)) {
    if (live().length < pool.limits.maxMachines) return;
    try {
      await pool.destroyWorkspace(row.workspaceId, 'its work went back to the Mac, and another takeover needs the room');
      workspaces.journalRow(row.workspaceId, { final: true }, 'archived');
    } catch (err) {
      // It stays counted; the create says so if there is then no room.
      pool.host.say(`lead: an old cloud workspace could not be removed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

function release(host: CloudHost, target: string): void {
  if (!host.machines.byWorkspace(target)) return;
  host.machines.update(target, { returned: host.now() });
  // Said in the journal too, so a device that has caught up stops listing and asking about the copy.
  pools.get(host)?.workspaces.journalRow(target, { returned: true });
  void pools.get(host)?.pool.stop(target, 'your Mac leads this work').catch(() => false);
}

export const poolOf = (host: CloudHost): Pool | undefined => pools.get(host);

/**
 * A workspace's machine, woken if it sleeps, once it is connected. Null when
 * there is none or it does not start. A start the pool refuses (the budget, no
 * room) throws its reason at once, rather than waiting out the start.
 */
export async function reachWorkspace({ pool, workspaces }: Pool, target: string) {
  const { host } = pool;
  const row = host.machines.byWorkspace(target);
  const machineId = row?.machineId;
  if (!row || !machineId) return null;
  if (!host.router.control(machineId)) {
    if (row.state === 'stopped') {
      const refused = startRefusal(pool, machineId);
      if (refused) throw new TakeoverRefused(`your cloud workspace cannot start: ${refused.title}`);
    }
    const ready = workspaces.waitReady(target, READY_TIMEOUT_MS);
    if (row.state === 'stopped' && !(await workspaces.deps.wake?.(target))) return null;
    if (!(await ready)) return null;
  }
  const conn = host.router.control(machineId);
  return conn ? { conn, machineId } : null;
}

/** The package to the machine, in parts. */
async function handOver(attached: Pool, target: string, takeover: string, parts: string[]): Promise<Record<string, unknown>> {
  if (parts.length > HANDOFF_MAX_PARTS) throw new TakeoverRefused('its chats and files are too large to hand over');
  const reached = await reachWorkspace(attached, target);
  if (!reached) throw new Error('the cloud workspace did not start');
  const { workspaces } = attached;
  const { conn, machineId } = reached;
  const reply = await workspaces.ask(machineId, (id) => parts.forEach((data, part) => conn.send({ type: 'handoff', id, takeover, part, parts: parts.length, data })), HANDOFF_TIMEOUT_MS);
  return (reply.body as Record<string, unknown>) ?? {};
}

/**
 * The project as this host's keys and env files name it: the Mac's path, when
 * a key or an earlier workspace said it, else the hash the mirror has of it (no
 * path leaves the Mac by the mirror), which its env files still match.
 */
function projectOf(host: CloudHost, projectId: string): string {
  const known = [...host.store.vault().items.map((i) => i.project), ...host.machines.all().map((r) => r.project)];
  return known.find((p) => p && hashName(p) === projectId) ?? projectId;
}

async function continueWorkspace(host: CloudHost, workspaceId: string, record: LeadRecord, progress?: TakeoverProgress): Promise<void> {
  const attached = pools.get(host);
  if (!attached) throw new Error('your cloud host runs no workspaces');
  const { pool, workspaces } = attached;
  const { mirror } = mirrorState(host);
  const workspace = mirror.workspace(workspaceId);
  // An idle one is taken for the chats a message waits for; the messages follow once it is in.
  const wanted = record.running.length ? record.running : (record.asked ?? []);
  const chats = workspace?.chats.filter((c) => wanted.includes(c.chatId)) ?? [];
  const harness = chats[0] ? harnessOf(chats[0]) : null;
  if (!workspace?.repo || !harness) throw new Error('it is not copied to your cloud');

  const key = `${hashName(workspaceId).slice(0, 20)}-${record.epoch}`;
  // The one it has: from an earlier try on this number, or from an earlier takeover of this workspace.
  const made = record.target ? host.machines.byWorkspace(record.target) : earlier(attached, workspaceId, harness);
  const again = made?.takenFrom !== undefined && made.machineId !== '';
  let target = made?.state !== 'archived' ? made?.workspaceId : undefined;
  if (!target) {
    await makeRoom(attached);
    const created = await pool.create(`lead-${key}`, {
      project: projectOf(host, workspace.projectId),
      repo: workspace.repo,
      branch: workspace.branch,
      title: workspace.title,
      harness,
      autonomy: mirror.handoff(chats[0]!.chatId).record?.fields.autonomy === 'full' ? 'full' : 'default',
      // Before anything runs there: the Mac may only be cut off, so what writes outside is narrowed.
      takenOver: true,
      takenFrom: hashName(workspaceId),
    });
    if (created.state === 'refused') throw new TakeoverRefused(String(created.outcome.reason ?? 'the cloud workspace could not be made'));
    if (created.state !== 'applied') throw new Error(String(created.outcome.reason ?? 'the cloud workspace could not be made'));
    target = String(created.outcome.workspaceId);
  } else {
    if (made?.kept) attached.workspaces.journalRow(target, { kept: false });
    if (made?.returned || made?.forMac) attached.workspaces.journalRow(target, { returned: false, forMac: false });
    host.machines.update(target, { returned: undefined, kept: undefined, forMac: undefined, takenOver: true });
  }
  progress?.made(target);
  // One copy leads it: any other of this Mac workspace takes no new work, so nothing is sent to an old one.
  for (const other of host.machines.all()) {
    if (other.takenFrom !== hashName(workspaceId) || other.workspaceId === target || other.returned || other.state === 'archived') continue;
    if (other.kept) attached.workspaces.journalRow(other.workspaceId, { kept: false });
    host.machines.update(other.workspaceId, { returned: host.now(), kept: undefined });
    attached.workspaces.journalRow(other.workspaceId, { returned: true });
  }

  // A workspace runs one harness, so the chats of the other stay in the mirror.
  const files = mirror.filesSet(workspaceId);
  const pkg: HandoffPackage = {
    v: 1,
    // A workspace used before has its own files and chats: the Mac's are newer, and replace them.
    ...(again ? { again: true } : {}),
    files,
    chats: workspace.chats
      .filter((c) => harnessOf(c) === harness)
      .map((c) => {
        const held = mirror.handoff(c.chatId);
        return { chatId: c.chatId, title: c.title, record: held.record, session: held.session };
      }),
  };
  const answer = await handOver(attached, target, key, handoffParts(pkg));
  if (answer.ok === false) throw new TakeoverRefused(typeof answer.error === 'string' ? answer.error : 'the cloud workspace could not take it');
  if (answer.ok !== true) throw new Error('the cloud workspace did not answer');

  const owner = `workspace:${target}`;
  let told = record.sent === true;
  for (const chat of record.running.length ? chats : []) {
    const payload = { chatId: chat.chatId, title: chat.title, text: continuePrompt(files?.left) };
    const op = { opId: `lead-send-${key}-${hashName(chat.chatId).slice(0, 12)}`, kind: 'send', target: owner, principal: PRINCIPAL, payload };
    progress?.sent(true);
    const sent = await workspaces.forward(target, { ...op, fp: opFingerprint(op), createdAt: host.now() }, { wake: true });
    // Turned away, or never reached: nothing was told to run.
    if (!told && (sent.state === 'refused' || sent.state === 'owner-offline')) progress?.sent(false);
    if (!told && sent.state === 'refused') throw new TakeoverRefused(String((sent.outcome as { reason?: unknown } | undefined)?.reason ?? 'the cloud workspace did not take the message to go on'));
    if (sent.state !== 'applied') throw new Error('the cloud workspace did not take the message to go on');
    told = true;
  }
}
