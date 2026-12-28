/**
 * What agents suggest for command automations: a new one, a change, or a
 * delete. A proposal never runs and changes nothing; the confirmed version
 * keeps running until the person confirms in the app. Keys are never part of
 * one.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getCommandAutomation } from './command-automations.js';
import {
  checkCommand,
  checkCommandWhen,
  checkFolder,
  checkStateFiles,
  checkVariables,
  commandName,
  COMMAND_TIMEOUT_MAX_MINUTES,
} from './command-definition.js';
import { appDataDir } from './paths.js';
import { writePrivateFile } from './private-file.js';
import { formatScheduleWhen, type ScheduleWhen } from './schedule-when.js';
import { getSchedule } from './schedules.js';

/** Oldest are dropped past this. */
const PROPOSAL_LIMIT = 10;

export interface CommandChanges {
  name?: string;
  command?: string;
  cwd?: string;
  stateFiles?: string[];
  variables?: Record<string, string>;
  /** Chat that receives the output. */
  threadId?: string;
  when?: ScheduleWhen;
  timeoutMinutes?: number;
  enabled?: boolean;
}

export interface CommandProposal {
  id: string;
  kind: 'create' | 'change' | 'delete';
  /** The automation it changes; null for a new one. */
  targetId: string | null;
  changes: CommandChanges;
  /** Chat that proposed it. */
  proposedBy: string | null;
  createdAt: string;
}

export const COMMAND_PROPOSED_HINT =
  'Proposed, not applied. Ask the person to open Sideboard → Automations, review it and confirm. Until they do, nothing changes and any confirmed version keeps running.';

export function commandProposalsPath(): string {
  return join(appDataDir(), 'command-proposals.json');
}

export function listCommandProposals(): CommandProposal[] {
  const path = commandProposalsPath();
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return Array.isArray(parsed)
      ? (parsed as CommandProposal[]).filter((row) => row && row.changes && typeof row.kind === 'string')
      : [];
  } catch {
    return [];
  }
}

function writeAll(rows: CommandProposal[]): void {
  writePrivateFile(commandProposalsPath(), `${JSON.stringify(rows, null, 2)}\n`);
}

/** One pending change and one pending delete for an automation: a later change adds to the first. */
function add(input: Omit<CommandProposal, 'id' | 'createdAt'>): CommandProposal {
  const rows = listCommandProposals();
  const same = (row: CommandProposal) =>
    Boolean(input.targetId) && row.targetId === input.targetId && row.kind === input.kind;
  const changes = { ...rows.find(same)?.changes, ...input.changes };
  const proposal = { ...input, changes, id: randomUUID(), createdAt: new Date().toISOString() };
  const rest = rows.filter((row) => !same(row));
  writeAll([...rest, proposal].slice(-PROPOSAL_LIMIT));
  return proposal;
}

export function removeCommandProposal(id: string): void {
  writeAll(listCommandProposals().filter((row) => row.id !== id));
}

/** What an automation is now, by id or its prefix. */
export function automationFields(
  id: string,
): { id: string; kind: 'command' | 'prompt'; name: string; fields: CommandChanges } | null {
  const command = getCommandAutomation(id);
  if (command) {
    const { name, command: run, cwd, stateFiles, variables, threadId, when, timeoutMinutes, enabled } = command;
    const fields = { name, command: run, cwd, stateFiles, variables, threadId, when, timeoutMinutes, enabled };
    return { id: command.id, kind: 'command', name, fields };
  }
  const prompt = getSchedule(id);
  if (!prompt) return null;
  const { name, threadId, when, enabled } = prompt;
  return { id: prompt.id, kind: 'prompt', name, fields: { name, when, enabled, ...(threadId ? { threadId } : {}) } };
}

/** Checked as the editor would, against the fields it would end up with. */
function checkChanges(changes: CommandChanges, base: CommandChanges): CommandChanges {
  const out: CommandChanges = {};
  if (changes.command !== undefined) out.command = checkCommand(changes.command);
  if (changes.cwd !== undefined) out.cwd = checkFolder(changes.cwd);
  if (changes.variables !== undefined) out.variables = checkVariables(changes.variables);
  if (changes.stateFiles !== undefined) {
    const cwd = out.cwd ?? base.cwd;
    if (!cwd) throw new Error('A working folder is required');
    const home = (out.variables ?? base.variables)?.HOME || homedir();
    out.stateFiles = checkStateFiles(changes.stateFiles, cwd, home);
  }
  if (changes.name !== undefined) out.name = commandName(changes.name, out.command ?? base.command ?? '');
  if (changes.threadId?.trim()) out.threadId = changes.threadId.trim();
  if (changes.when !== undefined) out.when = checkCommandWhen(changes.when);
  const limit = changes.timeoutMinutes;
  if (limit !== undefined) {
    if (!Number.isInteger(limit) || limit < 1 || limit > COMMAND_TIMEOUT_MAX_MINUTES) {
      throw new Error(`The time limit is 1 to ${COMMAND_TIMEOUT_MAX_MINUTES} minutes`);
    }
    out.timeoutMinutes = limit;
  }
  if (changes.enabled !== undefined) out.enabled = changes.enabled;
  return out;
}

export function proposeCommandAutomation(
  input: CommandChanges & { command: string; cwd: string; when: ScheduleWhen },
  proposedBy: string | null = null,
): CommandProposal {
  const changes = checkChanges(input, {});
  changes.name ??= commandName(null, changes.command!);
  return add({ kind: 'create', targetId: null, changes, proposedBy });
}

export function proposeCommandChange(
  targetId: string,
  changes: CommandChanges,
  proposedBy: string | null = null,
): CommandProposal {
  const target = automationFields(targetId);
  if (!target) throw new Error(`Automation not found: ${targetId}`);
  if (target.kind === 'prompt') {
    if (!changes.command || !changes.cwd) throw new Error('Changing a prompt automation into a command needs command and cwd');
    if (target.fields.when?.kind === 'ticket-assigned' && !changes.when) {
      throw new Error('A command runs on a clock. Give it a cadence.');
    }
  }
  const checked = checkChanges(changes, target.fields);
  if (!Object.keys(checked).length) throw new Error('Nothing to change');
  return add({ kind: 'change', targetId: target.id, changes: checked, proposedBy });
}

export function proposeCommandDelete(targetId: string, proposedBy: string | null = null): CommandProposal {
  const target = automationFields(targetId);
  if (target?.kind !== 'command') throw new Error(`Automation not found: ${targetId}`);
  return add({ kind: 'delete', targetId: target.id, changes: {}, proposedBy });
}

const FIELD_LABELS: Record<keyof CommandChanges, string> = {
  name: 'Name',
  command: 'Command',
  cwd: 'Folder',
  stateFiles: 'State files',
  variables: 'Variables',
  threadId: 'Chat',
  when: 'Schedule',
  timeoutMinutes: 'Time limit',
  enabled: 'Turned',
};

function shown(field: keyof CommandChanges, value: unknown): string {
  if (value === undefined) return 'none';
  if (field === 'when') return formatScheduleWhen(value as ScheduleWhen);
  if (field === 'enabled') return value ? 'on' : 'off';
  if (field === 'timeoutMinutes') return `${String(value)} minutes`;
  if (field === 'threadId') return `chat ${String(value).slice(0, 8)}`;
  if (Array.isArray(value)) return value.join(', ') || 'none';
  if (value && typeof value === 'object') {
    return Object.entries(value).map(([key, entry]) => `${key}=${String(entry)}`).join(', ') || 'none';
  }
  return String(value);
}

/** One line for each field `after` would change. */
export function describeCommandChanges(before: CommandChanges, after: CommandChanges): string[] {
  return (Object.keys(FIELD_LABELS) as Array<keyof CommandChanges>)
    .filter((field) => after[field] !== undefined && shown(field, before[field]) !== shown(field, after[field]))
    .map((field) => `${FIELD_LABELS[field]}: ${shown(field, before[field])} → ${shown(field, after[field])}`);
}
