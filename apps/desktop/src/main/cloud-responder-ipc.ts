/**
 * An automation's responder from the window
 * (docs/system/cloud-automations-responder-setup.md). Approving asks in a native
 * dialog drawn here, which lists everything the model may do, and no
 * computer-use click answers it. Agents and the CLI have no path to any of this.
 */
import { ipcMain, type BrowserWindow } from 'electron';
import type { CommandSaveResult, MacCloudAgent, ResponderDraft } from '@sideboard-ai/core';
import { confirmWithPerson } from './command-automation-ipc';

/**
 * Turning a responder off deletes the keys its Undo uses, so the person reads
 * what is still in force first. True: go on (there may be none to turn off).
 */
export async function confirmResponderOff(automations: MacCloudAgent['cloudRuns'], id: string, window: BrowserWindow | null, action: string): Promise<boolean> {
  const asked = await automations.turnOffQuestion(id);
  return !asked || confirmWithPerson({ window, message: asked.question, detail: asked.detail, action });
}

export function registerCloudResponderIpc(agent: () => MacCloudAgent | null, window: () => BrowserWindow | null): void {
  ipcMain.handle('getCloudResponder', (_e, id: unknown) => agent()?.cloudRuns.responderView(String(id)) ?? null);
  ipcMain.handle('stopCloudResponder', async (_e, id: unknown) => {
    const automations = agent()?.cloudRuns;
    if (automations && (await confirmResponderOff(automations, String(id), window(), 'Turn off'))) automations.stopResponder(String(id));
  });
  ipcMain.handle('approveCloudResponder', async (_e, id: unknown, draft: ResponderDraft): Promise<CommandSaveResult> => {
    const automations = agent()?.cloudRuns;
    if (!automations) throw new Error('No cloud host on this Mac.');
    const prepared = automations.prepareResponder(String(id), draft);
    const approved = await confirmWithPerson({
      window: window(),
      message: prepared.question,
      detail: prepared.detail,
      action: 'Approve',
    });
    if (approved) automations.approveResponder(prepared);
    return { saved: approved };
  });
}
