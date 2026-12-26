import { handoffParts, HANDOFF_MAX_PARTS, type HandoffPackage } from '../handoff-wire.js';
import { opFingerprint } from '../op-envelope.js';
import { SIGN_IN_LABELS } from '../sign-in.js';
import type { MirrorChatEntry } from '../mirror-wire.js';
import type { CloudHost } from './cloud-host.js';
import type { LeadRecord, LeadTakeover } from './host-lead.js';
import { mirrorState } from './host-mirror-ops.js';
import { hashName } from './host-mirror-store.js';
import type { WorkspacePoolManager } from './host-pool.js';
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

const harnessOf = (chat: MirrorChatEntry) => (chat.agent === 'claude' || chat.agent === 'codex' ? chat.agent : null);

export function hostTakeover(host: CloudHost): LeadTakeover {
  return {
    blocker: (workspaceId, running) => blocker(host, workspaceId, running),
    take: (workspaceId, record) => continueWorkspace(host, workspaceId, record),
  };
}

/** Said to the person, so each names what is missing. */
function blocker(host: CloudHost, workspaceId: string, running: string[]): string | null {
  if (!pools.has(host)) return 'your cloud host runs no workspaces';
  const { mirror } = mirrorState(host);
  const workspace = mirror.workspace(workspaceId);
  if (!workspace) return 'it is not copied to your cloud';
  if (!workspace.repo) return 'it has no GitHub repository';
  if (running.length === 0) return null;
  const chats = workspace.chats.filter((c) => running.includes(c.chatId));
  const services = new Set(chats.map(harnessOf));
  const [service] = services;
  if (chats.length < running.length || !service || services.has(null)) return 'only Claude and Codex chats continue in the cloud';
  if (services.size > 1) return 'chats of two different agents are running here';
  if (!usableSignIn(host.store.vault().items, service, new Set(host.state.revoked))) return `sign in to ${SIGN_IN_LABELS[service]} for your cloud (Settings → Cloud)`;
  const files = mirror.filesState(workspaceId);
  if (!files?.snapshotId) return files?.why || 'its files have not reached your cloud yet';
  if (!chats.every((c) => mirror.hasRecord(c.chatId))) return 'its chat has not reached your cloud yet';
  return null;
}

/** The package to the machine, in parts, once it is connected. */
async function handOver({ pool, workspaces }: Pool, target: string, takeover: string, parts: string[]): Promise<Record<string, unknown>> {
  if (parts.length > HANDOFF_MAX_PARTS) throw new Error('its chats and files are too large to hand over');
  const { host } = pool;
  const machineId = host.machines.byWorkspace(target)?.machineId;
  if (!machineId) throw new Error('the cloud workspace could not be made');
  if (!host.router.control(machineId)) {
    const ready = workspaces.waitReady(target, READY_TIMEOUT_MS);
    if (host.machines.byWorkspace(target)?.state === 'stopped') await workspaces.deps.wake?.(target);
    if (!(await ready)) throw new Error('the cloud workspace did not start');
  }
  const conn = host.router.control(machineId);
  if (!conn) throw new Error('the cloud workspace did not start');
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

async function continueWorkspace(host: CloudHost, workspaceId: string, record: LeadRecord): Promise<void> {
  const attached = pools.get(host);
  if (!attached) throw new Error('your cloud host runs no workspaces');
  const { pool, workspaces } = attached;
  const { mirror } = mirrorState(host);
  const workspace = mirror.workspace(workspaceId);
  const running = workspace?.chats.filter((c) => record.running.includes(c.chatId)) ?? [];
  const harness = running[0] ? harnessOf(running[0]) : null;
  if (!workspace?.repo || !harness) throw new Error('it is not copied to your cloud');

  const key = `${hashName(workspaceId).slice(0, 20)}-${record.epoch}`;
  const created = await pool.create(`lead-${key}`, {
    project: projectOf(host, workspace.projectId),
    repo: workspace.repo,
    branch: workspace.branch,
    title: workspace.title,
    harness,
    autonomy: mirror.handoff(running[0]!.chatId).record?.fields.autonomy === 'full' ? 'full' : 'default',
    // Before anything runs there: the Mac may only be cut off, so what writes outside is narrowed.
    takenOver: true,
  });
  if (created.state !== 'applied') throw new Error(String(created.outcome.reason ?? 'the cloud workspace could not be made'));
  const target = String(created.outcome.workspaceId);

  // A workspace runs one harness, so the chats of the other stay in the mirror.
  const pkg: HandoffPackage = {
    v: 1,
    files: mirror.filesSet(workspaceId),
    chats: workspace.chats
      .filter((c) => harnessOf(c) === harness)
      .map((c) => {
        const held = mirror.handoff(c.chatId);
        return { chatId: c.chatId, title: c.title, record: held.record, session: held.session };
      }),
  };
  const answer = await handOver(attached, target, key, handoffParts(pkg));
  if (answer.ok !== true) throw new Error(typeof answer.error === 'string' ? answer.error : 'the cloud workspace did not answer');

  const owner = `workspace:${target}`;
  for (const chat of running) {
    const payload = { chatId: chat.chatId, title: chat.title, text: CONTINUE_PROMPT };
    const op = { opId: `lead-send-${key}-${hashName(chat.chatId).slice(0, 12)}`, kind: 'send', target: owner, principal: PRINCIPAL, payload };
    const sent = await workspaces.forward(target, { ...op, fp: opFingerprint(op), createdAt: host.now() }, { wake: true });
    if (sent.state !== 'applied') throw new Error('the cloud workspace did not take the message to go on');
  }
}
