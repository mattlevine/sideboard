import { getOrchestrator } from '../orchestrator/orchestrator.js';
import { personGitButtonText, recordPersonSyncEvent } from '../store/orchestrator-sync.js';
import type { PhoneControlReply, PhoneControlRequest } from './phone-chats.js';
import { readPhoneThread } from './phone-chats.js';
import { readPhoneHeader } from './phone-header.js';
import { phoneError } from './phone-live.js';
import { readPhonePane } from './phone-panes.js';
import { phoneProofReply } from './phone-proof.js';

type WorkspaceCmd = Extract<PhoneControlRequest, { op: 'pane' | 'header' | 'git' | 'review' | 'proof' }>;

/** Files, Changes, Checks, Proof, the git header, and the header's git actions. */
export function dispatchPhoneWorkspace(
  cmd: WorkspaceCmd,
  emit: (reply: PhoneControlReply) => void,
  publishOpened: (chatId: string) => void,
): void {
  const fail = (err: unknown) => emit({ op: 'error', chatId: cmd.chatId, message: phoneError(err) });
  if (cmd.op === 'git') {
    recordPersonSyncEvent(readPhoneThread(cmd.chatId), personGitButtonText(cmd.action));
    void getOrchestrator().askGit(cmd.chatId, cmd.action).then((tab) => publishOpened(tab.id)).catch(fail);
    return;
  }
  if (cmd.op === 'review') {
    void getOrchestrator().requestReview(cmd.chatId).then((tab) => publishOpened(tab.id)).catch(fail);
    return;
  }
  // Pane, header, and proof read this chat's worktree.
  const thread = readPhoneThread(cmd.chatId);
  if (!thread) {
    emit({ op: 'error', chatId: cmd.chatId, message: 'That agent is not on this Mac.' });
    return;
  }
  if (cmd.op === 'pane') {
    void readPhonePane(thread, cmd.pane, cmd.scope, cmd.query, cmd.commitSha).then((body) => {
      emit({
        op: 'pane',
        chatId: cmd.chatId,
        pane: cmd.pane,
        rows: body.rows,
        ...(body.note ? { note: body.note } : {}),
        ...(cmd.pane === 'files' ? { query: cmd.query ?? '' } : {}),
        ...(cmd.pane === 'changes'
          ? {
              scope: body.scope,
              commitSha: body.commitSha ?? null,
              ...(body.base ? { base: body.base } : {}),
              hasLastTurnBase: body.hasLastTurnBase,
              commits: body.commits ?? [],
              ...(body.scopeStats ? { scopeStats: body.scopeStats } : {}),
            }
          : {}),
      });
    });
    return;
  }
  if (cmd.op === 'header') {
    void readPhoneHeader(thread).then((header) => {
      emit({ op: 'header', chatId: cmd.chatId, ...header });
    });
    return;
  }
  // Before/after pairs. The images follow over `media`, the same end-to-end path as chat images.
  void phoneProofReply(thread, cmd.chatId).then(emit).catch(fail);
}
