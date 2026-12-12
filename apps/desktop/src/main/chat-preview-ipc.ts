import { existsSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { ipcMain } from 'electron';
import {
  chatPreviewFields,
  findPendingPostDraft,
  latestTurnImagePath,
  slimThreadForUiList,
  type Orchestrator,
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
  // The draft behind a "Post to X" ask: its PR and image. The image is a path in this
  // chat's worktree, read through `readFile`; an image outside it is not shown.
  ipcMain.handle('getPostDraft', (_e, id: string, text: string) => {
    const thread = typeof id === 'string' && id.trim() ? orch.getThread(id.trim()) : null;
    if (!thread || typeof text !== 'string') return null;
    const draft = findPendingPostDraft(text);
    if (!draft) return null;
    const root = (draft.worktreePath || thread.worktreePath || '').trim();
    const image = draft.image?.trim();
    if (!image || !root) return { pr: draft.pr };
    const abs = isAbsolute(image) ? image : join(root, image);
    const rel = relative(root, abs);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return { pr: draft.pr };
    return { pr: draft.pr, image: existsSync(abs) ? { path: rel } : { path: rel, missing: true } };
  });
}
