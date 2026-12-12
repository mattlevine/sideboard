import { ipcMain } from 'electron';
import { followUpBehavior, recordPostDraftAnswerQuietly, type Orchestrator } from '@sideboard-ai/core';

/**
 * A message the person sent from the composer or a Needs you row. Only a
 * person's Post / Don't post approves a post draft (the autonomy dial), so the
 * answer is recorded here, not in `Orchestrator.send`, which agents also call.
 */
export function registerPersonSendIpc(orch: Orchestrator): void {
  ipcMain.handle('sendToThread', (_e, ref: string, prompt: string) => {
    recordPostDraftAnswerQuietly(orch.getThread(ref)?.agentBlock?.questions, prompt);
    return orch.send(ref, prompt, { followUp: followUpBehavior() });
  });
}
