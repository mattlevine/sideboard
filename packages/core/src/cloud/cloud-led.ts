import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readThread, updateThread } from '../store/thread-store.js';
import { agentMayRead, type AskedBy } from './asked-by.js';
import { macCloudDir } from './mac-state.js';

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
  stopAsked?: boolean;
  /** Plan mode as the cloud last said it: the composer follows a change there, and a send carries the composer's. */
  plan?: boolean;
  /** This Mac has not made the chat's worktree yet: where it goes, and the cloud's branch (cloud-led-worktree.ts). */
  pending?: { worktreePath: string; branch: string };
};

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

/** A file on this Mac never reaches a cloud turn, so adding one is refused rather than left out of the send. */
export function refuseCloudAttachments<T extends readonly unknown[] | undefined>(threadId: string, attachments: T): T {
  if (attachments?.length && cloudLink(threadId)) {
    throw new Error('This chat runs in your cloud, which cannot take attachments yet. Put the text in the message, or commit and push the file.');
  }
  return attachments;
}

export type CloudTurnRunner = {
  send(threadId: string, link: CloudLink, text: string, askedBy: AskedBy): Promise<void>;
  stop(threadId: string, link: CloudLink): Promise<void>;
};

let runner: CloudTurnRunner | null = null;

/** The desktop's cloud client registers here; only that process drains queues. */
export function setCloudTurnRunner(next: CloudTurnRunner | null): void {
  runner = next;
}

/** A queued message of a cloud-run chat, taken for its turn: sent to the cloud, never run here. */
export async function sendToCloud(threadId: string, text: string, fromPerson: boolean): Promise<void> {
  const link = cloudLink(threadId);
  if (!link) return;
  const askedBy = fromPerson ? 'person' : (link.nextBy ?? 'unknown');
  if (link.nextBy && !fromPerson) patchCloudLink(threadId, { nextBy: undefined });
  updateThread(threadId, { status: 'running', lastError: null });
  try {
    if (!runner) throw new Error('this Mac is not connected to your cloud');
    await runner.send(threadId, link, text, askedBy);
  } catch (err) {
    updateThread(threadId, { status: 'idle', lastError: `Not sent to your cloud: ${err instanceof Error ? err.message : String(err)}.` });
  }
}

/** Stop on a cloud-run chat. Kept until the workspace takes it. */
export function stopInCloud(threadId: string): void {
  const link = cloudLink(threadId);
  // Only a turn shown as running: a Stop with nothing to stop must not end the next one (§18.4).
  if (!link || readThread(threadId)?.status !== 'running') return;
  patchCloudLink(threadId, { stopAsked: true });
  void runner?.stop(threadId, link).catch(() => undefined);
}
