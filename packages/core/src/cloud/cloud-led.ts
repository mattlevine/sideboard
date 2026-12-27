import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findThreadByRef, readThread, updateThread } from '../store/thread-store.js';
import { agentMayRead, type AskedBy } from './asked-by.js';
import { newOpId } from './client/client-outbox.js';
import type { CloudOutgoing } from './cloud-led-outgoing.js';
import { macCloudDir } from './mac-state.js';
import type { CloudUnsent } from './workspace-rows.js';

/**
 * Chats the cloud runs that this Mac shows as ordinary chats
 * (docs/system/self-hosted-cloud.md §26.5, C2). The chat is a local record
 * like any other; this list says which cloud chat it is. Its turns never run
 * here: a send and Stop go to the cloud (cloud-led-mac.ts does them, in the
 * process that holds the cloud client), and the transcript comes back from it.
 * The list is a file, so an MCP process sees the same chats as the desktop.
 */

export type CloudLink = {
  workspaceId: string;
  chatId: string;
  /** Who started the chat in the cloud. */
  startedBy: AskedBy;
  /** Who queued the next message that is not the person's (an agent's send from another process). */
  nextBy?: AskedBy;
  /** Stop was pressed and the workspace has not taken it. */
  stop?: CloudStop | undefined;
  /** "Don't send" was pressed on these messages and the workspace has not taken it. Apart from `stop`: no turn is named. */
  drop?: string[] | undefined;
  /** What was typed here and the cloud's transcript does not hold yet (cloud-led-outgoing.ts). */
  outgoing?: CloudOutgoing[] | undefined;
  /** The host's notice of a first message never delivered that is already in the chat (C11): its id. */
  lost?: string;
  /** Plan mode as the cloud last said it: the composer follows a change there, and a send carries the composer's. */
  plan?: boolean;
  /** This Mac has not made the chat's worktree yet: where it goes, and the cloud's branch (cloud-led-worktree.ts). */
  pending?: { worktreePath: string; branch: string };
};

/** What a Stop is about: the messages not delivered then (`cancel`), the ones the workspace had (`sent`), and the turn seen running (`null`: none was). */
export type CloudStop = { cancel: string[]; sent: string[]; turnId?: string | null | undefined };

const file = () => join(macCloudDir(), 'led-chats.json');
let cache: { key: string; links: Record<string, CloudLink> } | null = null;

export function cloudLinks(): Record<string, CloudLink> {
  try {
    const path = file();
    const at = statSync(path);
    // Another process writes it too: a rename changes the inode even within one clock tick.
    const key = `${path}:${at.ino}:${at.mtimeMs}:${at.size}`;
    if (cache?.key !== key) cache = { key, links: JSON.parse(readFileSync(path, 'utf8')) as Record<string, CloudLink> };
    return cache.links;
  } catch {
    return {};
  }
}

export function cloudLink(threadId: string): CloudLink | null {
  return cloudLinks()[threadId] ?? null;
}

function save(links: Record<string, CloudLink>): void {
  mkdirSync(macCloudDir(), { recursive: true, mode: 0o700 });
  const tmp = `${file()}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(links)}\n`, { mode: 0o600 });
  renameSync(tmp, file());
}

export function linkCloudChat(threadId: string, link: CloudLink): void {
  save({ ...cloudLinks(), [threadId]: link });
}

export function patchCloudLink(threadId: string, patch: Partial<CloudLink>): void {
  const link = cloudLink(threadId);
  if (link) linkCloudChat(threadId, { ...link, ...patch });
}

export function unlinkCloudChat(threadId: string): void {
  const links = { ...cloudLinks() };
  if (!links[threadId]) return;
  delete links[threadId];
  save(links);
}

/** A cloud chat's worktree that is made only when it is needed: not there yet is not missing. */
export function awaitsWorktree(worktreePath: string): boolean {
  return Object.values(cloudLinks()).some((link) => link.pending?.worktreePath === worktreePath);
}

/** The chat's folder is gone, rather than never made. */
export function missingWorktree(thread: { worktreePath: string }): boolean {
  return !existsSync(thread.worktreePath) && !awaitsWorktree(thread.worktreePath);
}

/** An outside assistant's cloud chat (or one of unknown origin): no agent reads it, writes to it or stops it. */
export function hiddenFromAgents(threadId: string): boolean {
  const link = cloudLink(threadId);
  return link !== null && !agentMayRead(link.startedBy);
}

export const HIDDEN_FROM_AGENTS = 'An outside assistant started that chat in your cloud, or who did is unknown, so agents cannot read it, write to it or stop it. The person can, on this Mac.';

/**
 * For the command line: an agent's shell is told the chat it runs in, and is
 * refused what the Lead is. The person's own shell is not. Null when allowed.
 */
export function refusedInAgentShell(ref: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!env.SIDEBOARD_THREAD_ID?.trim() && !env.SIDEBOARD_ORCHESTRATOR_THREAD_ID?.trim()) return null;
  const thread = findThreadByRef(ref);
  return thread && hiddenFromAgents(thread.id) ? HIDDEN_FROM_AGENTS : null;
}

/** Why a workspace's spend limit is not set yet (C11), as the last try left it. */
let spendNotes: Record<string, string> = {};

export const spendNote = (workspaceId: string): string | undefined => spendNotes[workspaceId];

/** The chats of a workspace whose note changed are touched, so an open pane asks again. */
export function noteSpendLimits(notes: Record<string, string>): void {
  const was = spendNotes;
  spendNotes = notes;
  for (const [id, link] of Object.entries(cloudLinks())) if (was[link.workspaceId] !== notes[link.workspaceId] && readThread(id)) updateThread(id, {});
}

/** A file on this Mac never reaches a cloud turn, so adding one is refused rather than left out of the send. */
export function refuseCloudAttachments<T extends readonly unknown[] | undefined>(threadId: string, attachments: T): T {
  if (attachments?.length && cloudLink(threadId)) {
    throw new Error('This chat runs in your cloud, which cannot take attachments yet. Put the text in the message, or commit and push the file.');
  }
  return attachments;
}

export type CloudTurnRunner = {
  send(threadId: string, link: CloudLink, entry: CloudOutgoing): Promise<void>;
  stop(threadId: string, link: CloudLink): Promise<void>;
  /** Take back the messages in `drop`, leaving every other turn as it is. */
  withdraw(threadId: string, link: CloudLink): Promise<void>;
  /** The person has read that a first message was not delivered. */
  dismiss(workspaceId: string): Promise<void>;
};

let runner: CloudTurnRunner | null = null;

/** The desktop's cloud client registers here; only that process drains queues. */
export function setCloudTurnRunner(next: CloudTurnRunner | null): void {
  runner = next;
}

/** Change one tracked message (`null`: stop tracking it). The chat is touched, so the pane asks again. */
export function setOutgoing(threadId: string, opId: string, patch: Partial<CloudOutgoing> | null): void {
  const link = cloudLink(threadId);
  if (!link?.outgoing?.some((e) => e.opId === opId)) return;
  const outgoing = link.outgoing.flatMap((e) => (e.opId !== opId ? [e] : patch ? [{ ...e, ...patch }] : []));
  linkCloudChat(threadId, { ...link, outgoing });
  if (readThread(threadId)) updateThread(threadId, {});
}

/** The message goes into the chat before anything can fail. */
function writeOutgoing(threadId: string, text: string, askedBy: AskedBy): CloudOutgoing | null {
  const link = cloudLink(threadId);
  const thread = readThread(threadId);
  if (!link || !thread) return null;
  const held = link.outgoing ?? [];
  const mine = new Set(held.map((e) => e.ts));
  const entry: CloudOutgoing = { opId: newOpId(), text, ts: new Date().toISOString(), askedBy, state: 'sending', after: thread.messages.filter((m) => !mine.has(m.ts)).length };
  linkCloudChat(threadId, { ...link, outgoing: [...held, entry] });
  updateThread(threadId, { messages: [...thread.messages, { role: 'user', text, ts: entry.ts }], status: 'running', lastError: null });
  return entry;
}

async function deliver(threadId: string, entry: CloudOutgoing): Promise<void> {
  const link = cloudLink(threadId);
  if (!link) return;
  try {
    if (!runner) throw new Error('this Mac is not connected to your cloud');
    await runner.send(threadId, link, entry);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    setOutgoing(threadId, entry.opId, { state: 'failed', why });
    // The person sees it on the message itself; an agent reads it from the chat.
    updateThread(threadId, { status: 'idle', lastError: entry.askedBy === 'person' ? null : `Not sent to your cloud: ${why}.` });
  }
}

/** A queued message of a cloud-run chat, taken for its turn: sent to the cloud, never run here. */
export async function sendToCloud(threadId: string, text: string, fromPerson: boolean): Promise<void> {
  const link = cloudLink(threadId);
  if (!link) return;
  const askedBy = fromPerson ? 'person' : (link.nextBy ?? 'unknown');
  if (link.nextBy && !fromPerson) patchCloudLink(threadId, { nextBy: undefined });
  const entry = writeOutgoing(threadId, text, askedBy);
  if (entry) await deliver(threadId, entry);
}

/**
 * A first message the cloud never delivered (C11): into the chat, once, as one
 * that was not sent. `has`: the cloud has the chat after all.
 */
export function noteUnsent(threadId: string, lost: CloudUnsent | undefined, has: boolean): void {
  const link = cloudLink(threadId);
  const thread = readThread(threadId);
  // A notice whose words have not come from the row yet changes nothing.
  if (!link || !thread || (lost && !lost.text)) return;
  if (!lost) {
    if (!link.lost) return;
    // Sent again from another device: the transcript shows it, so the unsent one goes.
    if (has) takeUnsent(threadId, link.lost);
    // Dismissed there: it no longer needs the person here.
    else if (thread.status === 'error') updateThread(threadId, { status: 'idle', lastError: null });
    return;
  }
  if (link.lost === lost.opId) return;
  const ts = new Date(lost.at).toISOString();
  const why = 'Your cloud could not deliver it for 7 days, so it has not run.';
  const entry: CloudOutgoing = { opId: lost.opId, text: lost.text, ts, askedBy: lost.startedBy ?? 'unknown', state: 'failed', why, after: 0 };
  linkCloudChat(threadId, { ...link, lost: lost.opId, outgoing: [...(link.outgoing ?? []), entry] });
  updateThread(threadId, { messages: [...thread.messages, { role: 'user', text: lost.text, ts }], status: 'error', lastError: `Your first message was not sent. ${why}` });
}

function takeUnsent(threadId: string, opId: string): CloudOutgoing | null {
  const entry = cloudLink(threadId)?.outgoing?.find((e) => e.opId === opId && e.state === 'failed');
  const thread = readThread(threadId);
  if (!entry || !thread) return null;
  updateThread(threadId, { messages: thread.messages.filter((m) => !(m.role === 'user' && m.ts === entry.ts)) });
  setOutgoing(threadId, opId, null);
  return entry;
}

/** Take a message that was not sent out of the chat. */
export function discardCloudSend(threadId: string, opId: string): CloudOutgoing | null {
  const entry = takeUnsent(threadId, opId);
  const link = cloudLink(threadId);
  if (entry && link && link.lost === opId) {
    updateThread(threadId, { status: 'idle', lastError: null });
    void runner?.dismiss(link.workspaceId).catch(() => undefined);
  }
  return entry;
}

/** The person's retry of one that was not sent. */
export async function retryCloudSend(threadId: string, opId: string): Promise<void> {
  const entry = takeUnsent(threadId, opId);
  const next = entry && writeOutgoing(threadId, entry.text, entry.askedBy);
  if (next) await deliver(threadId, next);
}

const both = (a: string[] | undefined, b: string[]) => [...new Set([...(a ?? []), ...b])];

/** "Don't send": one message that has not been delivered, never the chat's turn. Kept until the workspace takes it. */
export function cancelCloudSend(threadId: string, opId: string): void {
  const link = cloudLink(threadId);
  if (!link?.outgoing?.some((e) => e.opId === opId && (e.state === 'sending' || e.state === 'waiting'))) return;
  const drop = both(link.drop, [opId]);
  patchCloudLink(threadId, { drop });
  if (readThread(threadId)) updateThread(threadId, {});
  void runner?.withdraw(threadId, { ...link, drop }).catch(() => undefined);
}

/** Stop on a cloud-run chat. Kept until the workspace takes it. */
export function stopInCloud(threadId: string): void {
  const link = cloudLink(threadId);
  if (!link) return;
  const held = link.outgoing ?? [];
  const cancel = held.filter((e) => e.state === 'sending' || e.state === 'waiting').map((e) => e.opId);
  const sent = held.filter((e) => e.state === 'sent').map((e) => e.opId);
  // With no turn shown and nothing on its way there is nothing to stop: a Stop must not end the next one (§18.4).
  if (readThread(threadId)?.status !== 'running' && cancel.length === 0) return;
  const stop: CloudStop = { cancel: both(link.stop?.cancel, cancel), sent: both(link.stop?.sent, sent), ...(link.stop?.turnId === undefined ? {} : { turnId: link.stop.turnId }) };
  patchCloudLink(threadId, { stop });
  void runner?.stop(threadId, { ...link, stop }).catch(() => undefined);
}
