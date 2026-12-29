/**
 * An automation's responder from the window
 * (docs/system/cloud-automations-responder-setup.md). Approving asks in a native
 * dialog drawn here, which lists everything the model may do, and no
 * computer-use click answers it. Agents and the CLI have no path to any of this.
 */
import { ipcMain, type BrowserWindow } from 'electron';
import type { CommandSaveResult, MacCloudAgent, ResponderDraft } from '@sideboard-ai/core';
import { confirmWithPerson } from './command-automation-ipc';

export function registerCloudResponderIpc(agent: () => MacCloudAgent | null, window: () => BrowserWindow | null): void {
  ipcMain.handle('getCloudResponder', (_e, id: unknown) => agent()?.cloudRuns.responderView(String(id)) ?? null);
  ipcMain.handle('stopCloudResponder', (_e, id: unknown) => agent()?.cloudRuns.stopResponder(String(id)));
  ipcMain.handle('approveCloudResponder', async (_e, id: unknown, draft: ResponderDraft): Promise<CommandSaveResult> => {
    const automations = agent()?.cloudRuns;
    if (!automations) throw new Error('No cloud host on this Mac.');
    const prepared = automations.prepareResponder(String(id), draft);
    const approved = await confirmWithPerson({
      window: window(),
      message:
        prepared.setup.config.mode === 'act'
          ? 'Let an AI in your cloud act on this automation’s alerts by itself?'
          : 'Let an AI in your cloud read this automation’s alerts and ask you to act?',
      detail: prepared.detail,
      action: 'Approve',
    });
    if (approved) automations.approveResponder(prepared);
    return { saved: approved };
  });
}
