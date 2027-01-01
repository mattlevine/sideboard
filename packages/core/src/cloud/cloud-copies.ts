import { isTrialChat } from './automation/prompt-types.js';
import { askHasText, type CloudAskView, type CloudRow } from './workspace-rows.js';

/**
 * A cloud copy is where a chat's work runs, never a second agent
 * (docs/system/self-hosted-cloud.md, "One entry per agent"). The Mac and the
 * phone read this one rule. No Node APIs: the phone imports it.
 */

const RUNNING = new Set(['running', 'stopping']);
/** A machine that is not up runs nothing, whatever the last turn it reported. */
const ASLEEP = new Set(['stopped', 'failed']);

export const copyKey = (workspaceId: string, chatId: string) => `${workspaceId}/${chatId}`;

/** The questions a chat there waits on, oldest first. */
export function copyAsks(row: CloudRow, chatId: string): CloudAskView[] {
  return Object.values(row.asks)
    .filter((a) => a.chatId === chatId && !a.resolvedBy && askHasText(a))
    .sort((a, b) => a.at - b.at);
}

export function copyWorking(row: CloudRow, chatId: string): boolean {
  return RUNNING.has(row.chats[chatId]?.turn?.state ?? '') && !ASLEEP.has(row.machine ?? '');
}

/**
 * The chats a row is about: those open there, one with a question, and one whose first message never arrived.
 * Never a trial run's: every approval leaves one, and its result is on the automation's row.
 */
export function copyChatIds(row: CloudRow): string[] {
  const ids = new Set(Object.values(row.chats).filter((c) => !c.archived).map((c) => c.chatId));
  for (const a of Object.values(row.asks)) if (!a.resolvedBy && a.chatId && !row.chats[a.chatId]) ids.add(a.chatId);
  for (const u of Object.values(row.unsent ?? {})) if (!row.chats[u.chatId]) ids.add(u.chatId);
  return [...ids].filter((id) => !isTrialChat(id));
}

/** Listed nowhere and never asks: gone, handed back to a Mac, or with no chat to be an agent. */
export function isDeadCopy(row: CloudRow): boolean {
  if (row.lifecycle === 'archived' || (row.returned && !row.kept)) return true;
  return copyChatIds(row).length === 0;
}
