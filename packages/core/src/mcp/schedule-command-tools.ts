/**
 * What the schedule tools do with command automations: propose, ask for a run,
 * and read. Nothing here saves, changes or deletes one.
 */
import { z } from 'zod';
import { getCommandAutomation, listCommandAutomations } from '../store/command-automations.js';
import {
  automationFields,
  COMMAND_PROPOSED_HINT,
  proposeCommandChange,
  proposeCommandDelete,
  type CommandChanges,
} from '../store/command-proposals.js';
import { requestCommandRun } from '../store/command-run-requests.js';
import { resolveScheduleThreadId, type ScheduleWhen } from '../store/schedules.js';

export const COMMAND_NOTE =
  'A command automation changes only once the person confirms in Sideboard → Automations. run_schedule runs the confirmed version. Its keys cannot be read or set here.';

export const commandToolFields = {
  command: z.string().optional().describe('Program and arguments (no shell) to propose instead of a prompt'),
  cwd: z.string().optional().describe('Absolute working folder for command'),
  stateFiles: z.array(z.string()).optional().describe('Files command writes to remember what it has seen'),
  variables: z.record(z.string(), z.string()).optional().describe('Non-secret environment for command'),
  timeoutMinutes: z.number().int().optional().describe('Per attempt'),
};

export interface CommandToolArgs {
  command?: string;
  cwd?: string;
  stateFiles?: string[];
  variables?: Record<string, string>;
  timeoutMinutes?: number;
  name?: string;
  enabled?: boolean;
  chatId?: string;
  threadId?: string;
  prompt?: string;
  agent?: string;
  model?: string;
  archiveChat?: boolean;
}

/** Command automations as agents see them: no seal, key values or saved environment names. */
export function commandRows() {
  return listCommandAutomations().map(({ seal: _seal, pendingRun: _pendingRun, envKeys: _envKeys, ...row }) => row);
}

/** True when an update is one only the person can apply. */
export function updatesCommand(id: string, args: CommandToolArgs): boolean {
  return args.command !== undefined || getCommandAutomation(id) != null;
}

export function proposeUpdate(id: string, args: CommandToolArgs, when: ScheduleWhen | undefined) {
  const target = automationFields(id);
  if (!target) throw new Error(`Automation not found: ${id}`);
  const extra = ['prompt', 'agent', 'model', 'archiveChat'].filter((key) => args[key as keyof CommandToolArgs] !== undefined);
  if (extra.length) throw new Error(`A command automation has no ${extra.join(', ')}`);
  const chat = args.chatId ?? args.threadId;
  const threadId = chat === undefined ? undefined : resolveScheduleThreadId(chat);
  if (chat !== undefined && !threadId) throw new Error('A command automation needs a chat to report to');
  const changes: CommandChanges = {
    name: args.name,
    command: args.command,
    cwd: args.cwd,
    stateFiles: args.stateFiles,
    variables: args.variables,
    timeoutMinutes: args.timeoutMinutes,
    enabled: args.enabled,
    threadId: threadId ?? undefined,
    when,
  };
  const proposal = proposeCommandChange(target.id, changes, resolveScheduleThreadId('self'));
  return { proposal, hint: COMMAND_PROPOSED_HINT };
}

export function proposeDelete(id: string) {
  return { proposal: proposeCommandDelete(id, resolveScheduleThreadId('self')), hint: COMMAND_PROPOSED_HINT };
}

export function requestRun(id: string) {
  const row = getCommandAutomation(id)!;
  requestCommandRun(row.id);
  return {
    requested: row.id,
    hint: 'Sideboard.app runs the confirmed version now if it is open and not already running it. list_schedules shows the result.',
  };
}
