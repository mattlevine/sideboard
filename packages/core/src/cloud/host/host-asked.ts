import { opFingerprint } from '../op-envelope.js';
import { QUEUED_ASK_AFTER_MS, questionBinding, verifyQueuedMessage, type QueuedItem } from '../queued-wire.js';
import { latestPendingPlanQuestions } from '../../plan/ask-user.js';
import type { MirrorChatEntry, MirrorWorkspace } from '../mirror-wire.js';
import type { CloudHost } from './cloud-host.js';
import { leadOf } from './host-lead-wiring.js';
import { macOnline, mirrorState } from './host-mirror-ops.js';
import { open, queued, saveQueued, type HostQueued } from './host-queue.js';
import { poolOf } from './host-takeover.js';

/**
 * The person's messages to a chat of an idle workspace, run by the cloud while
 * their Mac is away (docs/system/self-hosted-cloud.md §25.3). The Mac checks
 * what it runs itself; what the cloud runs, the host checks here: the text is
 * signed by the device that sent it, made for this host, and that device is
 * still on the list. A message the Mac was ever given is the Mac's. One the
 * cloud takes is never given to the Mac, and goes to its workspace under the
 * message's own id, so a retry or a restart runs it once.
 */

/** Older than this, the Mac asks the person first, so the cloud leaves it. */
const FRESH_MS = QUEUED_ASK_AFTER_MS;
const CLOUD_AGENTS = new Set(['claude', 'codex']);

type Found = { workspace: MirrorWorkspace; chat: MirrorChatEntry };

function chatOf(host: CloudHost, chatId: string): Found | null {
  for (const workspace of mirrorState(host).mirror.directory().workspaces) {
    const chat = workspace.chats.find((c) => c.chatId === chatId);
    if (chat) return { workspace, chat };
  }
  return null;
}

/** Signed by the device it names, for this host, and that device is still the person's. */
function fromThePerson(host: CloudHost, item: QueuedItem): boolean {
  const message = verifyQueuedMessage(item);
  if (!message || message.host !== host.identity.publicKey) return false;
  return host.state.enrolled.includes(message.device) && !host.state.removed.includes(message.device);
}

const fresh = (host: CloudHost, item: QueuedItem) => {
  const age = host.now() - item.message.at;
  return age < FRESH_MS && -age < FRESH_MS && host.now() - item.changedAt < FRESH_MS;
};

/** An answer is only for the asking it was written for, as the Mac's copy of the chat has it. */
function answersTheQuestion(host: CloudHost, item: QueuedItem, chat: MirrorChatEntry): boolean {
  if (!item.message.ask) return true;
  const messages = mirrorState(host).mirror.handoff(chat.chatId).record?.messages ?? [];
  const pending = latestPendingPlanQuestions({ messages, status: chat.status });
  return Boolean(pending) && questionBinding(messages.at(-1)?.ts, pending!.id, pending!.signature) === item.message.ask;
}

const askingOf = ({ message }: HostQueued) => `${message.chatId} ${message.ask}`;

/**
 * The askings an answer already went to, the Mac or the cloud: each stays
 * answered for as long as the queue keeps that message, across passes and
 * restarts. The mirrored chat still shows the question while the Mac is away.
 */
function consumed(items: HostQueued[]): Set<string> {
  const went = (i: HostQueued) => !i.cloudNo && i.state !== 'refused' && i.state !== 'dropped' && (i.by === 'cloud' || Boolean(i.seen) || i.state === 'delivered');
  return new Set(items.filter((i) => i.message.ask && went(i)).map(askingOf));
}

/**
 * The messages the cloud holds or may take for a workspace, oldest first. One
 * it may not take holds back the later ones of its chat, so they stay in order.
 */
function takeable(host: CloudHost, workspaceId: string): { item: HostQueued; chat: MirrorChatEntry }[] {
  const blocked = new Set<string>();
  /** Chats with an earlier message still open: it may be what answers, so no later answer is taken. */
  const answered = new Set<string>();
  const items = queued(host);
  const used = consumed(items);
  const out: { item: HostQueued; chat: MirrorChatEntry }[] = [];
  for (const item of items) {
    const chatId = item.message.chatId;
    if (!open(item) || blocked.has(chatId)) continue;
    const found = chatOf(host, chatId);
    if (found?.workspace.id !== workspaceId) continue;
    const taken = item.by === 'cloud' && item.ws === workspaceId;
    const may =
      taken ||
      (item.state === 'waiting' && !item.seen && !item.cloudNo && CLOUD_AGENTS.has(found.chat.agent) && fresh(host, item) && fromThePerson(host, item) && !(item.message.ask && (answered.has(chatId) || used.has(askingOf(item)))) && answersTheQuestion(host, item, found.chat));
    answered.add(chatId);
    if (!may) blocked.add(chatId);
    else out.push({ item, chat: found.chat });
  }
  return out;
}

/** The chats a takeover would be for: a workspace runs one agent, so the oldest message's. */
export function askedChats(host: CloudHost, workspaceId: string): string[] {
  const all = takeable(host, workspaceId);
  const agent = all[0]?.chat.agent;
  return [...new Set(all.filter((a) => a.chat.agent === agent).map((a) => a.chat.chatId))];
}

const change = (host: CloudHost, id: string, to: (item: HostQueued) => HostQueued) => saveQueued(host, queued(host).map((i) => (i.message.id === id ? to(i) : i)));

/** What the Mac left out of its copy, to go with a message that starts work on it. */
function leftNote(host: CloudHost, workspaceId: string): string | undefined {
  const left = mirrorState(host).mirror.filesSet(workspaceId)?.left;
  return left?.length ? `(Sideboard: not copied from my Mac, so missing or out of date here: ${left.join('; ')}.)` : undefined;
}

/** A takeover is starting for these: from now the Mac is not given them. */
export function claimAsked(host: CloudHost, workspaceId: string, chatIds: string[]): void {
  const ids = new Set(takeable(host, workspaceId).filter((a) => chatIds.includes(a.chat.chatId)).map((a) => a.item.message.id));
  const note = leftNote(host, workspaceId);
  saveQueued(host, queued(host).map((i) => (ids.has(i.message.id) ? { ...i, by: 'cloud' as const, ws: workspaceId, ...(note ? { note } : {}) } : i)));
}

/** The Mac's again. One a send left for may have run, so the Mac asks the person before sending it. */
function released({ by: _by, ws: _ws, tried, ...item }: HostQueued): HostQueued {
  return tried ? { ...item, state: 'held' } : item;
}

export function releaseAsked(host: CloudHost, workspaceId: string): void {
  const items = queued(host);
  if (items.some((i) => i.ws === workspaceId && open(i))) saveQueued(host, items.map((i) => (i.ws === workspaceId && open(i) ? released(i) : i)));
}

/** The workspaces the queue still keeps open messages from the Mac for. */
export const claimedAsked = (host: CloudHost): string[] => [...new Set(queued(host).flatMap((i) => (open(i) && i.by === 'cloud' && i.ws ? [i.ws] : [])))];

/**
 * Send a cloud-led workspace what waits for its chats. `current`: the cloud
 * still leads it. False when something could not go yet, to be tried again.
 */
export async function deliverAsked(host: CloudHost, workspaceId: string, target: string, current: () => boolean): Promise<boolean> {
  const attached = poolOf(host);
  const harness = host.machines.byWorkspace(target)?.harness;
  const next = () => takeable(host, workspaceId).find((a) => a.chat.agent === harness);
  if (!attached || !next()) return true;
  // A device removed elsewhere is on the relay's copy of the list by now.
  const copy = await host.fetchRelayLog();
  if (!copy) return false;
  host.mergeEntries(copy.entries, 'relay', false);
  for (;;) {
    if (!current() || host.hostState !== 'serving') return false;
    const found = next();
    if (!found) return true;
    const { item } = found;
    const { id, device, chatId, text } = item.message;
    if (!fromThePerson(host, item)) {
      change(host, id, (i) => ({ ...i, state: 'refused', reason: 'that device was removed', changedAt: host.now() }));
      continue;
    }
    // An earlier send of it got no answer: it may have run there already.
    const unsure = item.tried === true;
    // On disk before it goes: after a restart it is sent again under the same id, or left to the person.
    change(host, id, (i) => ({ ...i, by: 'cloud', ws: workspaceId, tried: true }));
    const payload = { chatId, text: item.note ? `${text}\n\n${item.note}` : text, askedBy: 'person' };
    const op = { opId: id, kind: 'send', target: `workspace:${target}`, principal: device, payload };
    const sent = await attached.workspaces.forward(target, { ...op, fp: opFingerprint(op), createdAt: host.now() }, { wake: true });
    if (sent.state === 'applied') {
      change(host, id, ({ tried: _tried, ...i }) => ({ ...i, state: 'delivered', changedAt: host.now() }));
      host.audit('mac-message-ran', { id, client: device });
    } else if (sent.state === 'refused' && (!unsure || sent.type === 'op-result')) {
      const why = String((sent.outcome as { reason?: unknown } | undefined)?.reason ?? 'your cloud workspace did not take it').slice(0, 200);
      change(host, id, ({ by: _by, ws: _ws, tried: _tried, ...i }) => ({ ...i, cloudNo: why }));
    } else {
      // Never reached, now or before: the Mac may have it if it is back first. Else the cloud keeps it: after an
      // unanswered send, only the workspace's own receipt says it did not run, not this host's gate or a lost machine.
      if (sent.state === 'owner-offline' && !unsure) change(host, id, ({ by: _by, ws: _ws, tried: _tried, ...i }) => i);
      return false;
    }
  }
}

/** Why the cloud is not running a waiting message, for the device that sent it. Said only with the Mac away. */
export function explainQueued(host: CloudHost, item: HostQueued): Pick<QueuedItem, 'why' | 'soon'> {
  // A host that runs no workspaces never runs one, so there is nothing to explain.
  if (item.state !== 'waiting' || item.by || !poolOf(host) || macOnline(host)) return {};
  const found = chatOf(host, item.message.chatId);
  if (!found) return { why: 'it is not copied to your cloud' };
  if (item.seen) return { why: 'your Mac already has it' };
  if (item.cloudNo) return { why: item.cloudNo };
  if (item.message.ask && consumed(queued(host)).has(askingOf(item))) return { why: 'that question already has an answer' };
  if (!fresh(host, item)) return { why: 'it is more than a day old, so your Mac asks you first' };
  if (!CLOUD_AGENTS.has(found.chat.agent)) return { why: 'only Claude and Codex chats run in your cloud' };
  const lead = leadOf(host);
  const runs = lead.cloudRuns(found.workspace.id);
  // Nothing from the Mac about this workspace yet: there is nothing to say of it.
  if (!runs || runs === 'leads') return {};
  if (runs === 'off') return { why: 'you have not let your Mac copy idle workspaces (Settings → Cloud on your Mac)' };
  const why = lead.blockerFor(found.workspace.id, [item.message.chatId]);
  if (why) return { why };
  if (runs === 'unready') return { why: 'your Mac had not said its copy in your cloud was up to date' };
  return runs === 'soon' ? { soon: true } : {};
}
