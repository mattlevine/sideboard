import { ipcMain } from 'electron';
import {
  followUpBehavior,
  recordPersonMergeButton,
  recordPersonSend,
  type AgentGitAction,
  type Orchestrator,
} from '@sideboard-ai/core';

/**
 * What the person sent from the composer, a Needs you row, or a git button.
 * Only the person approves something that would leave this Mac (the autonomy
 * dial), so `recordPersonSend` runs here, not in `Orchestrator.send` or
 * `Orchestrator.askGit`, which agents also call: an answer on a draft (Post,
 * Upload, Merge), and a merge they asked for ("merge", "merge 547", the Merge
 * button), which lets `merge_gate` pass without asking again.
 */
export function registerPersonSendIpc(orch: Orchestrator): void {
  ipcMain.handle('sendToThread', (_e, ref: string, prompt: string) => {
    recordPersonSend(orch.getThread(ref), prompt);
    return orch.send(ref, prompt, { followUp: followUpBehavior() });
  });
  // An embedded MCP App's chat message is not the person: it records nothing,
  // so an app cannot answer a draft (Post, Upload, Merge) or grant a merge.
  ipcMain.handle('sendMcpAppMessage', (_e, ref: string, prompt: string) =>
    orch.send(ref, prompt, { followUp: followUpBehavior() }),
  );
  ipcMain.handle('askGit', (_e, ref: string, action: AgentGitAction) => {
    if (action === 'merge') recordPersonMergeButton(orch.getThread(ref));
    return orch.askGit(ref, action);
  });
}
