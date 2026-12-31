/**
 * Cloud runs of a command automation from the window
 * (docs/system/cloud-automations-grant.md). Approving asks in a native dialog
 * drawn here, which lists everything that will be copied, and no computer-use
 * click answers it. Agents and the CLI have no path to any of this.
 */
import { ipcMain, Notification, type BrowserWindow } from 'electron';
import { findThreadByRef, listWorkspaces, type CloudRunsDraft, type CommandSaveResult, type MacCloudAgent } from '@sideboard-ai/core';
import { registerCloudPromptIpc } from './cloud-prompt-ipc';
import { confirmResponderOff, registerCloudResponderIpc } from './cloud-responder-ipc';
import { chatName, confirmWithPerson } from './command-automation-ipc';

export function registerCloudAutomationIpc(agent: () => MacCloudAgent | null, window: () => BrowserWindow | null): void {
  registerCloudResponderIpc(agent, window);
  registerCloudPromptIpc(agent, window);
  ipcMain.handle('getCloudRuns', (_e, id: unknown) => agent()?.cloudRuns.view(String(id)) ?? null);
  ipcMain.handle('listAutomationProjects', () =>
    agent()?.cloudRuns.promptsAvailable() ? listWorkspaces().map(({ path, name }) => ({ path, name })) : null,
  );
  ipcMain.handle('listCloudKeyWarnings', () => agent()?.cloudRuns.warnings() ?? []);
  ipcMain.handle('stopCloudRuns', async (_e, id: unknown) => {
    const automations = agent()?.cloudRuns;
    // Stopping cloud runs turns the responder off too.
    if (automations && (await confirmResponderOff(automations, String(id), window(), 'Stop cloud runs'))) automations.stopRuns(String(id));
  });
  ipcMain.handle('approveCloudRuns', async (_e, id: unknown, draft: CloudRunsDraft): Promise<CommandSaveResult> => {
    const automations = agent()?.cloudRuns;
    if (!automations) throw new Error('No cloud host on this Mac.');
    const prepared = automations.prepare(String(id), draft, (chatId) => chatName(findThreadByRef(chatId) ?? { id: chatId }));
    const approved = await confirmWithPerson({
      window: window(),
      message: `Let your cloud run “${prepared.grant.name}” while this Mac is off?`,
      detail: prepared.detail,
      action: 'Approve',
    });
    if (approved) automations.approve(prepared);
    return { saved: approved };
  });
}

/** A notification for each key that newly expires within 14 days, and for what the cloud raised. */
export function notifyCloudRuns(agent: MacCloudAgent | null): void {
  if (!agent || !Notification.isSupported()) return;
  for (const note of agent.cloudRuns.alerts.takeNotifications()) new Notification(note).show();
  for (const warning of agent.cloudRuns.newWarnings()) {
    const when = warning.days > 0 ? `expires on ${warning.expires}` : 'has expired';
    new Notification({
      title: `A cloud automation’s key ${when}`,
      body: `${warning.key} for “${warning.name}”. Add a new one and approve again.`,
    }).show();
  }
}
