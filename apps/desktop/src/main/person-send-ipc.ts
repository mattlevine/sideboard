import { ipcMain } from 'electron';
import { followUpBehavior, recordOutboundDraftAnswerQuietly, type Orchestrator } from '@sideboard-ai/core';

/**
 * A message the person sent from the composer or a Needs you row. Only a
 * person's answer approves a draft that would leave this Mac (Post / Don't
 * post, Upload / Don't upload: the autonomy dial), so it is recorded here,
 * not in `Orchestrator.send`, which agents also call.
 */
export function registerPersonSendIpc(orch: Orchestrator): void {
  ipcMain.handle('sendToThread', (_e, ref: string, prompt: string) => {
    const thread = orch.getThread(ref);
    recordOutboundDraftAnswerQuietly(thread?.agentBlock?.questions, prompt, thread?.worktreePath);
    return orch.send(ref, prompt, { followUp: followUpBehavior() });
  });
}
