/**
 * Command automations from the window. Every change is confirmed in a native
 * dialog drawn here, so nothing in the renderer, and no computer-use click, can
 * save a command on its own. Agents have no path to any of these.
 */
import { BrowserWindow, dialog, ipcMain } from 'electron';
import {
  armCommandAutomations,
  caffeinateWhileSchedulesEnabled,
  commandBlocked,
  commandChatGone,
  commitCommandAutomation,
  deleteCommandAutomation,
  dismissCommandReports,
  fireCommandAutomation,
  formatScheduleWhen,
  getCommandAutomation,
  isCommandRunning,
  listCommandAutomations,
  listCommandProposals,
  listCommandReports,
  onCommandRunsChanged,
  prepareCommandAutomation,
  removeCommandProposal,
  setCommandEnabled,
  updateAdvancedSettings,
  waitingCommandReports,
  type CommandAutomation,
  type CommandAutomationView,
  type CommandDraft,
  type CommandSaveResult,
  type PreparedCommand,
} from '@sideboard-ai/core';
import { computerUsePostedSince, holdComputerUse } from './computer-use-bridge';

/** A click posted this long before the dialog opened could still be on its way. */
const RECENT_INPUT_MS = 1_000;

export const COMPUTER_USE_REFUSAL =
  'Computer use was clicking or typing just now, so nothing changed. Do this yourself.';

let asking = false;

/** Cancel is the default button: Return or Escape never confirms. */
export async function confirmWithPerson(input: {
  window: BrowserWindow | null;
  message: string;
  detail: string;
  action: string;
}): Promise<boolean> {
  if (asking) throw new Error('Answer the open confirmation first.');
  const openedAt = Date.now();
  if (computerUsePostedSince(openedAt - RECENT_INPUT_MS)) throw new Error(COMPUTER_USE_REFUSAL);
  asking = true;
  const release = holdComputerUse();
  try {
    const options = {
      type: 'warning' as const,
      message: input.message,
      detail: input.detail,
      buttons: ['Cancel', input.action],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    };
    const { response } = input.window
      ? await dialog.showMessageBox(input.window, options)
      : await dialog.showMessageBox(options);
    return response === 1;
  } finally {
    release();
    asking = false;
  }
}

/** Agents can rename chats: one line, short, and the id beside it. */
function chatName(chat: PreparedCommand['chat']): string {
  const title = (chat.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return title ? `${title} (chat ${chat.id.slice(0, 8)})` : `chat ${chat.id.slice(0, 8)}`;
}

/** Everything that is sealed, in words. */
export function commandDetail(prepared: PreparedCommand): string {
  const { definition, envKeys, chat } = prepared;
  const keys = envKeys.length ? `, with ${envKeys.join(', ')} from Settings → Environment` : '';
  return [
    definition.command,
    '',
    `Folder: ${definition.cwd}`,
    ...(definition.stateFiles.length
      ? [`State files, rewritten to undo a run that did not finish: ${definition.stateFiles.join(', ')}`]
      : []),
    `Runs: ${formatScheduleWhen(definition.when)}${definition.enabled ? '' : ' (saved turned off)'}`,
    `Time limit: ${definition.timeoutMinutes} minutes, retried once`,
    `Output goes to: ${chatName(chat)}`,
    `Environment: that chat’s shell environment${keys}.`,
    '',
    'It runs on this Mac with no model and no approval per run. Whoever can edit the files it runs can change what it does.',
  ].join('\n');
}

function view(row: CommandAutomation): CommandAutomationView {
  const { seal: _seal, pendingRun: _pendingRun, ...rest } = row;
  return {
    ...rest,
    running: isCommandRunning(row.id),
    blocked: commandBlocked(row),
    chatGone: commandChatGone(row),
    waiting: waitingCommandReports(row.id),
  };
}

function existing(id: string): CommandAutomation {
  const row = getCommandAutomation(id);
  if (!row) throw new Error(`Automation not found: ${id}`);
  return row;
}

export function registerCommandAutomationIpc(
  window: () => BrowserWindow | null,
  changed: () => void,
): void {
  onCommandRunsChanged(changed);
  ipcMain.handle('listCommandAutomations', () => listCommandAutomations().map(view));
  ipcMain.handle('listCommandProposals', () => listCommandProposals());
  ipcMain.handle('dismissCommandProposal', (_e, id: string) => removeCommandProposal(id));
  ipcMain.handle('listCommandReports', (_e, id: string) => listCommandReports(existing(id).id));
  ipcMain.handle('dismissCommandReports', (_e, id: string) => {
    dismissCommandReports(existing(id).id);
    changed();
  });
  ipcMain.handle(
    'saveCommandAutomation',
    async (_e, draft: CommandDraft, id?: string | null, proposalId?: string | null): Promise<CommandSaveResult> => {
      const prepared = prepareCommandAutomation(draft);
      const saved = await confirmWithPerson({
        window: window(),
        message: id
          ? `Save changes to “${prepared.definition.name}”?`
          : `Run “${prepared.definition.name}” automatically?`,
        detail: commandDetail(prepared),
        action: 'Save',
      });
      if (!saved) return { saved };
      commitCommandAutomation(prepared, id);
      if (proposalId) removeCommandProposal(proposalId);
      changed();
      return { saved };
    },
  );
  ipcMain.handle('setCommandAutomationEnabled', async (_e, id: string, enabled: boolean): Promise<CommandSaveResult> => {
    const row = existing(id);
    const saved = await confirmWithPerson({
      window: window(),
      message: `Turn ${enabled ? 'on' : 'off'} “${row.name}”?`,
      detail: `${row.command}\n\n${enabled ? 'It runs on its schedule again.' : 'It stops running until you turn it on.'}`,
      action: enabled ? 'Turn On' : 'Turn Off',
    });
    if (!saved) return { saved };
    setCommandEnabled(row.id, enabled);
    if (enabled && !caffeinateWhileSchedulesEnabled()) updateAdvancedSettings({ caffeinateWhileSchedules: true });
    armCommandAutomations();
    changed();
    return { saved };
  });
  ipcMain.handle('deleteCommandAutomation', async (_e, id: string): Promise<CommandSaveResult> => {
    const row = existing(id);
    const saved = await confirmWithPerson({
      window: window(),
      message: `Delete “${row.name}”?`,
      detail: `${row.command}\n\nIt stops running, and its kept output is deleted.`,
      action: 'Delete',
    });
    if (!saved) return { saved };
    deleteCommandAutomation(row.id);
    changed();
    return { saved };
  });
  // Returns once the run has started. Its result arrives as a schedules:changed.
  ipcMain.handle('runCommandAutomation', (_e, id: string) => {
    void fireCommandAutomation(existing(id).id).catch((err: unknown) => {
      console.error('command automation run failed:', err);
    });
    return view(existing(id));
  });
}
