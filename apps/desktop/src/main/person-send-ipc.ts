import { ipcMain } from 'electron';
import {
  answerDoneWhen,
  followUpBehavior,
  asPerson,
  recordPersonGitButton,
  recordPersonSend,
  resolveCreateFirstPrompt,
  sendCardMessage,
  type AgentGitAction,
  type CreateThreadInput,
  type DoneWhenAnswer,
  type Orchestrator,
} from '@sideboard-ai/core';

/**
 * What the person sent from the composer, a Needs you row, or a git button.
 * `recordPersonSend` runs here, not in `Orchestrator.send` or
 * `Orchestrator.askGit`, which agents also call, so the owning orchestrator
 * hears what the person (not another agent) said.
 */
export function registerPersonSendIpc(orch: Orchestrator, typed?: (worktreePath: string | null | undefined) => void): void {
  ipcMain.handle('sendToThread', (_e, ref: string, prompt: string) => {
    const thread = orch.getThread(ref);
    recordPersonSend(thread, prompt);
    typed?.(thread?.worktreePath);
    return asPerson(() => orch.send(ref, prompt, { followUp: followUpBehavior() }));
  });
  // An embedded MCP App's chat message is the card's, not the person's (`sendCardMessage`).
  ipcMain.handle('sendMcpAppMessage', (_e, ref: string, prompt: string) => sendCardMessage(orch, ref, prompt));
  // A Done-when row's two buttons. A send-back is queued with none of the composer's staged files.
  ipcMain.handle('answerDoneWhen', (_e, answer: DoneWhenAnswer) =>
    answerDoneWhen(answer, (id, prompt) => orch.send(id, prompt, { followUp: 'queue', attachments: [] })),
  );
  ipcMain.handle('askGit', (_e, ref: string, action: AgentGitAction) => {
    recordPersonGitButton(orch.getThread(ref), action);
    return asPerson(() => orch.askGit(ref, action));
  });
  // The rest run as the person's action, so what it queues does not wait for a turn slot.
  ipcMain.handle('createThread', async (_e, input: CreateThreadInput) => {
    // Light: repo-scoped worktree sanity only. The full routine (global heal
    // loop, History cleanup, queue adoption) on every create blocked the main
    // thread while several review worktrees were being added at once.
    await orch.reconcile(input.repoPath, { light: true });
    // Only with a first prompt: otherwise a later send in this chain would take the mark.
    const create = () => orch.createThread(input);
    return resolveCreateFirstPrompt(input) ? asPerson(create) : create();
  });
  ipcMain.handle('editQueuedMessage', (_e, ref: string, index: number, text: string) =>
    asPerson(() => orch.editQueuedMessage(ref, index, text)),
  );
  ipcMain.handle('sendQueuedMessageNow', (_e, ref: string, index: number) =>
    asPerson(() => orch.sendQueuedMessageNow(ref, index)),
  );
}
