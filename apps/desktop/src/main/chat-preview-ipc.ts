import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ipcMain } from 'electron';
import {
  chatPreviewFields,
  OUTBOUND_DRAFT_ASKS,
  outboundDraftView,
  latestTurnImagePath,
  slimThreadForUiList,
  type Orchestrator,
  type OutboundDraftKind,
} from '@sideboard-ai/core';

/**
 * Small per-chat reads that are not the open chat: the slim list record, the
 * chat-reference hover card, and a Needs you card's latest screenshot. All
 * stay off the full transcript over IPC.
 */
export function registerChatPreviewIpc(orch: Orchestrator): void {
  ipcMain.handle('getThreadSlim', (_e, id: string) => {
    const thread = orch.getThread(id);
    return thread ? slimThreadForUiList(thread) : null;
  });
  ipcMain.handle('getChatPreview', (_e, id: string) => {
    const thread = typeof id === 'string' && id.trim() ? orch.getThread(id.trim()) : null;
    return thread ? chatPreviewFields(thread) : null;
  });
  // A path, never bytes: the card reads the file through `readFile` like any chat image.
  // Walks back only to the person's last message, so it stays cheap on a long chat.
  ipcMain.handle('getChatTurnImage', (_e, id: string) => {
    const thread = typeof id === 'string' && id.trim() ? orch.getThread(id.trim()) : null;
    const root = thread?.worktreePath?.trim();
    const path = thread && root ? latestTurnImagePath(thread.messages, root) : null;
    if (!root || !path) return null;
    return existsSync(join(root, path)) ? { path } : { path, missing: true };
  });
  // The draft behind a "Post to X", "Upload image", or "Merge PR" ask: its PR, images,
  // and merge facts. Scoped to this chat's worktree: the same text in another chat is
  // another draft. Images are worktree paths read through `readFile`.
  ipcMain.handle('getOutboundDraft', (_e, id: string, kind: unknown, text: string) => {
    if (typeof text !== 'string' || typeof kind !== 'string' || !Object.hasOwn(OUTBOUND_DRAFT_ASKS, kind)) return null;
    const root = orch.getThread(String(id ?? '').trim())?.worktreePath?.trim() ?? '';
    return outboundDraftView(kind as OutboundDraftKind, text, root);
  });
}
