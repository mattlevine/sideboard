/**
 * Restore: go back to the version the person confirmed before this one, which
 * may be a prompt automation. The one replaced is kept in turn, so it is a
 * step both ways.
 */
import {
  deleteCommandDefinition,
  getCommandAutomation,
  listCommandAutomations,
  saveCommandDefinition,
  sealedFields,
  type CommandAutomation,
} from '../store/command-automations.js';
import {
  commandSealMatches,
  commandSealProblem,
  hasCommandSealKey,
} from '../store/command-definition.js';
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
    const problem = commandSealProblem();
    if (problem) throw new Error(problem);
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

function keepVersion(row: CommandAutomation): void {
  savePreviousVersion(row.id, { kind: 'command', row: { ...sealedFields(row), seal: row.seal } });
}

/**
 * At launch, before anything runs: a crash between saving one kind of an
 * automation and removing the other leaves both under one id. The one saved
 * last is what the person confirmed; the other becomes the version to restore.
 */
export function dropDuplicateAutomations(): void {
  for (const command of listCommandAutomations()) {
    // A file that cannot be written must not stop the app from starting.
    try {
      dropDuplicate(command);
    } catch (err) {
      console.error('command automation duplicate:', err);
    }
  }
}

function dropDuplicate(command: CommandAutomation): void {
  const prompt = promptAutomation(command.id);
  if (!prompt) return;
  if (Date.parse(command.updatedAt) >= Date.parse(prompt.updatedAt)) {
    savePreviousVersion(command.id, { kind: 'prompt', schedule: prompt });
    removePromptAutomation(command.id);
    return;
  }
  keepVersion(command);
  // With no key at all (not the desktop app) the row stays.
  if (hasCommandSealKey() || commandSealProblem()) deleteCommandDefinition(command.id);
}

export function commitRestore(prepared: PreparedRestore): void {
  const { id, command, prompt, version } = prepared;
  if (version.kind === 'command') {
    const row = version.row;
    if (command) saveCommandDefinition(row, row, id);
    else {
      // In this order, so a crash leaves both versions for the next launch to sort out.
      saveCommandDefinition(row, row, null, id);
      if (prompt) savePreviousVersion(id, { kind: 'prompt', schedule: prompt });
      removePromptAutomation(id);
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
    // Without a readable key the seal cannot be checked now; a later restore checks it.
    if (command && (commandSealProblem() || commandSealMatches(command))) keepVersion(command);
    else removePreviousVersion(id);
    deleteCommandDefinition(id);
    keepAwakeFor(task.enabled);
  }
  armCommandAutomations();
}
