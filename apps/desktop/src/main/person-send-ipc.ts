import { ipcMain } from 'electron';
import {
  answerDoneWhen,
  followUpBehavior,
  fromPerson,
  recordPersonGitButton,
  recordPersonSend,
  resolveCreateFirstPrompt,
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
export function registerPersonSendIpc(orch: Orchestrator): void {
  ipcMain.handle('sendToThread', (_e, ref: string, prompt: string) => {
    recordPersonSend(orch.getThread(ref), prompt);
    return orch.send(ref, prompt, { followUp: followUpBehavior() });
  });
  // An embedded MCP App's chat message is not the person: it records nothing.
  ipcMain.handle('sendMcpAppMessage', (_e, ref: string, prompt: string) =>
    orch.send(ref, prompt, { followUp: followUpBehavior() }),
  );
  // A Done-when row's two buttons. A send-back is queued with none of the composer's staged files.
  ipcMain.handle('answerDoneWhen', (_e, answer: DoneWhenAnswer) =>
    answerDoneWhen(answer, (id, prompt) => orch.send(id, prompt, { followUp: 'queue', attachments: [] })),
  );
  ipcMain.handle('askGit', (_e, ref: string, action: AgentGitAction) => {
    recordPersonGitButton(orch.getThread(ref), action);
    return orch.askGit(ref, action, { person: true });
  });
  // The rest only mark the prompt as the person's, so it waits for no turn slot.
  ipcMain.handle('createThread', async (_e, input: CreateThreadInput) => {
    // Light: repo-scoped worktree sanity only. The full routine (global heal
    // loop, History cleanup, queue adoption) on every create blocked the main
    // thread while several review worktrees were being added at once.
    await orch.reconcile(input.repoPath, { light: true });
    const thread = await orch.createThread(input);
    const first = resolveCreateFirstPrompt(input);
    if (first) fromPerson(thread.id, first);
    return thread;
  });
  ipcMain.handle('editQueuedMessage', (_e, ref: string, index: number, text: string) => {
    fromPerson(ref, text);
    return orch.editQueuedMessage(ref, index, text);
  });
  ipcMain.handle('sendQueuedMessageNow', (_e, ref: string, index: number) => {
    fromPerson(ref, orch.getThread(ref)?.queue[index] ?? '');
    return orch.sendQueuedMessageNow(ref, index);
  });
}
