/**
 * Command automations from the window. Every change is confirmed in a native
 * dialog drawn here, so nothing in the renderer, and no computer-use click, can
 * save a command on its own. Agents have no path to any of these.
 */
import { BrowserWindow, dialog, ipcMain } from 'electron';
import {
  armCommandAutomations,
  automationFields,
  caffeinateWhileSchedulesEnabled,
  commandBlocked,
  commandChatGone,
  commandSealProblem,
  commitCommandAutomation,
  commitRestore,
  cutMiddle,
  deleteCommandAutomation,
  describeCommandChanges,
  dismissCommandReports,
  findThreadByRef,
  fireCommandAutomation,
  formatScheduleWhen,
  getCommandAutomation,
  isCommandRunning,
  listCommandAutomations,
  listCommandProposals,
  listCommandReports,
  listPreviousKinds,
  onCommandRunsChanged,
  prepareCommandAutomation,
  prepareRestore,
  removeCommandProposal,
  setCommandEnabled,
  updateAdvancedSettings,
  waitingCommandReports,
  type CommandAutomation,
  type CommandAutomationView,
  withCloudRuns,
  type CommandDraft,
  type CommandProposalView,
  type CommandReport,
  type CommandSaveResult,
  type PreparedCommand,
  type PreparedRestore,
} from '@sideboard-ai/core';
import { commandSealKeyNeedsReplacing, replaceCommandSealKey } from './command-automation-key';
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
export function chatName(chat: { id: string; title?: string | null }): string {
  const title = (chat.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return title ? `${title} (chat ${chat.id.slice(0, 8)})` : `chat ${chat.id.slice(0, 8)}`;
}

type Described = Pick<PreparedCommand, 'definition' | 'envKeys'> & {
  chat: { id: string; title?: string | null };
  keyValues?: Record<string, string>;
};

/** Everything that is sealed, in words. Key values are never shown. */
export function commandDetail(prepared: Described, changes: string[] = []): string {
  const { definition, envKeys, chat, keyValues = {} } = prepared;
  const saved = envKeys.length ? `, with ${envKeys.join(', ')} from Settings → Environment` : '';
  const variables = Object.entries(definition.variables).map(([key, value]) => `${key}=${value}`);
  const keys = definition.keyNames.map((name) => (keyValues[name] ? `${name} (new value)` : name));
  return [
    ...(changes.length ? ['Changes:', ...changes.map((line) => `• ${line}`), ''] : []),
    definition.command,
    '',
    `Folder: ${definition.cwd}`,
    ...(variables.length ? [`Variables: ${variables.join(', ')}`] : []),
    ...(keys.length ? [`Keys for this command only: ${keys.join(', ')}`] : []),
    ...(definition.stateFiles.length
      ? [`State files, rewritten to undo a run that did not finish: ${definition.stateFiles.join(', ')}`]
      : []),
    `Runs: ${formatScheduleWhen(definition.when)}${definition.enabled ? '' : ' (saved turned off)'}`,
    `Time limit: ${definition.timeoutMinutes} minutes, retried once`,
    `Output goes to: ${chatName(chat)}`,
    `Environment: that chat’s shell environment${saved}.`,
    '',
    'It runs on this Mac without a shell, with no model and no approval per run. Whoever can edit the files it runs can change what it does.',
  ].join('\n');
}

const NEW_KEY_NOTE =
  'Sideboard cannot read its old key for command automations, so saving makes a new one. Your other command automations stay stopped until you save each of them again.';

/** Everything that is sealed, for a row already saved. */
function rowDetail(row: CommandAutomation): string {
  const chat = findThreadByRef(row.threadId) ?? { id: row.threadId };
  return commandDetail({ definition: { ...row, enabled: true }, envKeys: row.envKeys, chat });
}

/** Without the key nothing can be sealed: say so before asking. */
function requireReadableKey(): void {
  const problem = commandSealProblem();
  if (problem) throw new Error(problem);
}

/** What a save would change, for an automation that already exists. */
function changesFor(id: string | null | undefined, prepared: PreparedCommand): string[] {
  const current = id ? automationFields(id) : null;
  if (!current) return [];
  if (current.kind === 'command') return describeCommandChanges(current.fields, prepared.definition);
  // Only what the prompt automation had: the command's own fields are all listed below.
  const had = Object.fromEntries(Object.entries(prepared.definition).filter(([key]) => key in current.fields));
  return [
    'A prompt automation becomes a command: no model. Restore brings the prompt back.',
    ...describeCommandChanges(current.fields, had),
  ];
}

/** A prompt is the person's or an agent's text: enough of it to recognise. */
function restoreDetail(restore: PreparedRestore): string {
  const { version } = restore;
  if (version.kind === 'command') {
    const { row } = version;
    const chat = findThreadByRef(row.threadId) ?? { id: row.threadId };
    return commandDetail({ definition: row, envKeys: row.envKeys, chat });
  }
  const { prompt, when, threadId, enabled } = version.schedule;
  const chat = threadId ? (findThreadByRef(threadId) ?? { id: threadId }) : null;
  return [
    'The previous version is a prompt automation, run by an agent:',
    '',
    prompt.length > 1500 ? `${prompt.slice(0, 1500)}…` : prompt,
    '',
    `Runs: ${formatScheduleWhen(when)}${enabled ? '' : ' (turned off)'}`,
    `Sends to: ${chat ? chatName(chat) : 'a new chat each run'}`,
  ].join('\n');
}

/** The window shows the first and last part of a very long result. */
const shortened = (report: CommandReport, max: number): CommandReport => ({
  ...report,
  text: cutMiddle(report.text, max, 'the file in Sideboard’s data folder has all of it'),
});

function view(row: CommandAutomation): CommandAutomationView {
  const { seal: _seal, pendingRun: _pendingRun, ...rest } = row;
  const waiting = waitingCommandReports(row.id);
  return {
    ...rest,
    running: isCommandRunning(row.id),
    blocked: commandBlocked(row),
    chatGone: commandChatGone(row),
    waiting: { count: waiting.count, latest: waiting.latest ? shortened(waiting.latest, 16 * 1024) : null },
    runs: withCloudRuns(row.runs, row.id),
  };
}

/** Each proposal beside what it would replace. */
function proposals(): CommandProposalView[] {
  return listCommandProposals().map((proposal) => {
    const target = proposal.targetId ? automationFields(proposal.targetId) : null;
    return {
      ...proposal,
      targetName: target?.name ?? null,
      draft: { ...target?.fields, ...proposal.changes },
      lines: target ? describeCommandChanges(target.fields, proposal.changes) : [],
    };
  });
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
  ipcMain.handle('listCommandProposals', () => proposals());
  ipcMain.handle('listRestorableAutomations', () => listPreviousKinds());
  ipcMain.handle('dismissCommandProposal', (_e, id: string) => removeCommandProposal(id));
  ipcMain.handle('listCommandReports', (_e, id: string) =>
    listCommandReports(existing(id).id).map((report) => shortened(report, 64 * 1024)),
  );
  ipcMain.handle('dismissCommandReports', (_e, id: string) => {
    dismissCommandReports(existing(id).id);
    changed();
  });
  ipcMain.handle(
    'saveCommandAutomation',
    async (_e, draft: CommandDraft, id?: string | null, proposalId?: string | null): Promise<CommandSaveResult> => {
      const prepared = prepareCommandAutomation(draft, id);
      const newKey = commandSealKeyNeedsReplacing();
      const detail = commandDetail(prepared, changesFor(id, prepared));
      const saved = await confirmWithPerson({
        window: window(),
        message: id
          ? `Save changes to “${prepared.definition.name}”?`
          : `Run “${prepared.definition.name}” automatically?`,
        detail: newKey ? `${NEW_KEY_NOTE}\n\n${detail}` : detail,
        action: 'Save',
      });
      if (!saved) return { saved };
      if (newKey) replaceCommandSealKey();
      commitCommandAutomation(prepared, id);
      if (proposalId) removeCommandProposal(proposalId);
      changed();
      return { saved };
    },
  );
  ipcMain.handle('setCommandAutomationEnabled', async (_e, id: string, enabled: boolean, proposalId?: string | null): Promise<CommandSaveResult> => {
    const row = existing(id);
    requireReadableKey();
    const saved = await confirmWithPerson({
      window: window(),
      message: `Turn ${enabled ? 'on' : 'off'} “${row.name}”?`,
      detail: `${enabled ? 'It runs on its schedule again.' : 'It stops running until you turn it on.'}\n\n${rowDetail(row)}`,
      action: enabled ? 'Turn On' : 'Turn Off',
    });
    if (!saved) return { saved };
    setCommandEnabled(row.id, enabled);
    if (proposalId) removeCommandProposal(proposalId);
    if (enabled && !caffeinateWhileSchedulesEnabled()) updateAdvancedSettings({ caffeinateWhileSchedules: true });
    armCommandAutomations();
    changed();
    return { saved };
  });
  ipcMain.handle('deleteCommandAutomation', async (_e, id: string, proposalId?: string | null): Promise<CommandSaveResult> => {
    const row = existing(id);
    const saved = await confirmWithPerson({
      window: window(),
      message: `Delete “${row.name}”?`,
      detail: `It stops running, and its kept output is deleted.\n\n${rowDetail(row)}`,
      action: 'Delete',
    });
    if (!saved) return { saved };
    deleteCommandAutomation(row.id);
    if (proposalId) removeCommandProposal(proposalId);
    changed();
    return { saved };
  });
  ipcMain.handle('restoreAutomation', async (_e, id: string): Promise<CommandSaveResult> => {
    const restore = prepareRestore(id);
    const saved = await confirmWithPerson({
      window: window(),
      message: `Restore the previous version of “${restore.name}”?`,
      detail: restoreDetail(restore),
      action: 'Restore',
    });
    if (!saved) return { saved };
    // Checked again: it may have started running while the dialog was open.
    const now = prepareRestore(id);
    if (JSON.stringify(now.version) !== JSON.stringify(restore.version)) {
      throw new Error('The previous version changed while you were reading. Nothing was restored.');
    }
    commitRestore(now);
    changed();
    return { saved };
  });
  // Returns once the run has started, or says why it did not. Its result arrives as a schedules:changed.
  ipcMain.handle('runCommandAutomation', async (_e, id: string) => {
    const row = existing(id);
    requireReadableKey();
    await new Promise<void>((resolve, reject) => {
      let started = false;
      fireCommandAutomation(row.id, {
        started: () => {
          started = true;
          resolve();
        },
      }).then(
        () => resolve(),
        (err: unknown) => {
          if (started) console.error('command automation run failed:', err);
          else reject(err);
        },
      );
    });
    return view(existing(id));
  });
}
