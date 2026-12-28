/**
 * Restore: go back to the version the person confirmed before this one, which
 * may be a prompt automation. The one replaced is kept in turn, so it is a
 * step both ways.
 */
import {
  deleteCommandDefinition,
  getCommandAutomation,
  saveCommandDefinition,
  sealedFields,
  type CommandAutomation,
} from '../store/command-automations.js';
import { commandSealMatches } from '../store/command-definition.js';
import { readCommandKeys } from '../store/command-keys.js';
import { waitingCommandReports } from '../store/command-reports.js';
import {
  readPreviousVersion,
  removePreviousVersion,
  savePreviousVersion,
  type AutomationVersion,
} from '../store/command-versions.js';
import { promptAutomation, putPromptAutomation, removePromptAutomation } from '../store/schedule-command.js';
import { computeNextRunAt } from '../store/schedule-when.js';
import type { ScheduledTask } from '../store/schedules.js';
import { findThreadByRef } from '../store/thread-store.js';
import { readOutbox } from './command-outbox.js';
import { armCommandAutomations, isCommandRunning, keepAwakeFor } from './command-runner.js';
import { holdsState } from './command-state.js';

export interface PreparedRestore {
  id: string;
  /** What is running now. */
  name: string;
  command: CommandAutomation | null;
  prompt: ScheduledTask | null;
  version: AutomationVersion;
}

function chatGone(id: string): boolean {
  const thread = findThreadByRef(id);
  return !thread || thread.status === 'archived';
}

/** Throws when there is nothing to restore, or it cannot be restored now. */
export function prepareRestore(id: string): PreparedRestore {
  const version = readPreviousVersion(id);
  const command = getCommandAutomation(id);
  const prompt = command ? null : promptAutomation(id);
  const name = command?.name ?? prompt?.name;
  if (!version || !name) throw new Error('There is no previous version to restore');
  if (isCommandRunning(id) || command?.pendingRun || prompt?.pendingRun) {
    throw new Error('It is running. Try again when it finishes.');
  }
  if (version.kind === 'command') {
    if (!commandSealMatches(version.row)) {
      throw new Error('The previous version was changed outside Sideboard, so it cannot be restored.');
    }
    if (chatGone(version.row.threadId)) throw new Error('The chat it reported to is archived or gone. Edit it instead.');
    const keys = readCommandKeys(id);
    const missing = version.row.keyNames.find((key) => !keys[key]);
    if (missing) throw new Error(`The key ${missing} is no longer saved. Edit it instead.`);
  } else {
    const chat = version.schedule.threadId;
    if (chat && chatGone(chat)) throw new Error('The chat its prompt went to is archived or gone.');
    // Removing the command automation must not strand a finding.
    if (command && (readOutbox(id).length || holdsState(id))) {
      throw new Error('It has output it has not delivered yet. Try again once it has.');
    }
    if (command && waitingCommandReports(id).count) throw new Error('Dismiss its output in Needs you first.');
  }
  return { id, name, command, prompt, version };
}

export function commitRestore(prepared: PreparedRestore): void {
  const { id, command, prompt, version } = prepared;
  if (version.kind === 'command') {
    const row = version.row;
    if (command) saveCommandDefinition(row, row, id);
    else {
      saveCommandDefinition(row, row, null, id);
      removePromptAutomation(id);
      if (prompt) savePreviousVersion(id, { kind: 'prompt', schedule: prompt });
    }
    keepAwakeFor(row.enabled);
  } else {
    const task = version.schedule;
    putPromptAutomation({
      ...task,
      pendingRun: null,
      // A one-time job keeps its time; a clock starts again from now.
      nextRunAt: task.when.kind === 'once' ? task.nextRunAt : computeNextRunAt(task.when).toISOString(),
      updatedAt: new Date().toISOString(),
    });
    deleteCommandDefinition(id);
    if (command && commandSealMatches(command)) {
      savePreviousVersion(id, { kind: 'command', row: { ...sealedFields(command), seal: command.seal } });
    } else removePreviousVersion(id);
    keepAwakeFor(task.enabled);
  }
  armCommandAutomations();
}
