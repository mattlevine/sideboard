import {
  agentNicknameFromWorktreePath,
  isWorktreeIdentityTitle,
  worktreeIdentityTitles,
} from '@sideboard/worktree-labels';
import { agentKindLabel } from './agent-kind-label';

/**
 * Nested row label: keep the worktree/PR name on the parent, not the chat.
 * A chat is named for its first prompt (`agentPurposeStamp`, the same
 * `titleFromPrompt` rule that names the workspace) or its role (Review, a fork).
 * The chat whose first prompt named the workspace would repeat that name, so
 * it goes by its agent ("Claude", "Codex") instead.
 */
export function nestedChatDisplayTitle(
  chat: {
    title?: string | null;
    userSetTitle?: boolean;
    worktreePath?: string;
    branchName?: string;
    prTitle?: string | null;
    agent?: string | null;
    acpHarness?: string | null;
  },
  parentTitle: string,
): string {
  const titled = chat.title?.trim() || '';
  const identities = worktreeIdentityTitles(chat, parentTitle);
  if (titled && !isWorktreeIdentityTitle(titled, identities)) {
    return titled;
  }
  // The agent outranks the worktree's soccer nickname: the nickname names the checkout, not the chat.
  if (chat.agent) return agentKindLabel(chat.agent, chat.acpHarness);
  // Chats saved before the agent was recorded keep their old fallbacks.
  const nickname = chat.worktreePath
    ? agentNicknameFromWorktreePath(chat.worktreePath)
    : null;
  if (nickname && !isWorktreeIdentityTitle(nickname, identities)) {
    return nickname;
  }
  return 'New agent';
}
