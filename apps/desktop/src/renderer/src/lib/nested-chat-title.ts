import {
  agentNicknameFromWorktreePath,
  isWorktreeIdentityTitle,
  worktreeIdentityTitles,
} from '@sideboard/worktree-labels';
import { TOP_CHAT_LABEL } from '@sideboard/org-tree';

/** Nested row label: keep the worktree/PR name on the parent, not the chat. */
export function nestedChatDisplayTitle(
  chat: {
    title?: string | null;
    userSetTitle?: boolean;
    worktreePath?: string;
    branchName?: string;
    prTitle?: string | null;
    chiefOrchestrator?: boolean;
  },
  parentTitle: string,
): string {
  if (chat.chiefOrchestrator) return TOP_CHAT_LABEL;
  const titled = chat.title?.trim() || '';
  const identities = worktreeIdentityTitles(chat, parentTitle);
  if (titled && !isWorktreeIdentityTitle(titled, identities)) {
    return titled;
  }
  const nickname = chat.worktreePath
    ? agentNicknameFromWorktreePath(chat.worktreePath)
    : null;
  if (nickname && !isWorktreeIdentityTitle(nickname, identities)) {
    return nickname;
  }
  return 'New agent';
}
