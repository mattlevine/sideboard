/**
 * Command automations: a command on a schedule, no model. Kept apart from
 * `schedules.json` so no schedule tool, CLI command or older build rewrites
 * them. Saving needs the desktop app's seal key; the runner writes only the
 * run fields, which are not sealed.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import {
  commandSealMatches,
  commandSealProblem,
  hasCommandSealKey,
  sealCommand,
  type CommandDefinition,
  type CommandEnvPin,
  type SealedFields,
} from './command-definition.js';
import { keepCommandKeys } from './command-keys.js';
import { readPreviousVersion, savePreviousVersion } from './command-versions.js';
import { appDataDir } from './paths.js';
import { writePrivateFile } from './private-file.js';
import { normalizeRunList } from './schedule-task-normalize.js';
import { computeNextRunAt, normalizeWhen } from './schedule-when.js';
import type { ScheduleRunRecord } from './schedules.js';
import type { CommandAttemptRecord } from '../orchestrator/command-run.js';

const RUN_HISTORY_LIMIT = 10;

/** A run record's `threadId` when its output went to Needs you, not a chat. */
export const COMMAND_NEEDS_YOU = 'needs-you';

/** A run in progress, written before the command starts. */
export interface CommandRunClaim {
  at: string;
  /** Sideboard process running it. */
  pid: number;
  /** The command's process, which outlives a crashed app. */
  child: { pid: number; startedAt: string | null } | null;
}

export interface CommandRunRecord extends ScheduleRunRecord {
  attempts?: CommandAttemptRecord[];
}

export interface CommandAutomation extends SealedFields {
  seal: string;
  /** Null once a one-time run has been claimed. */
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastError: string | null;
  /** Newest first. `threadId` is set when that run reported: a chat, or `needs-you`. */
  runs: CommandRunRecord[];
  pendingRun: CommandRunClaim | null;
  createdAt: string;
  updatedAt: string;
}

export function commandAutomationsPath(): string {
  return join(appDataDir(), 'command-automations.json');
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const textOrNull = (value: unknown): string | null => text(value) || null;
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];

const record = (value: unknown): Record<string, string> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, String(entry)]))
    : {};

function runList(raw: unknown): CommandRunRecord[] {
  const rows = Array.isArray(raw) ? (raw as CommandRunRecord[]) : [];
  return normalizeRunList(raw, RUN_HISTORY_LIMIT).map((run) => {
    const attempts = rows.find((row) => row?.at === run.at)?.attempts;
    return Array.isArray(attempts) ? { ...run, attempts } : run;
  });
}

/** Sealed fields are read as written, so any other edit shows as a seal mismatch. */
function normalizeRow(raw: unknown): CommandAutomation | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Partial<CommandAutomation>;
  if (!text(row.id) || !text(row.command) || !text(row.cwd) || !text(row.threadId)) return null;
  let when: CommandAutomation['when'];
  try {
    when = normalizeWhen(row.when);
    // A bad clock would throw at every claim.
    computeNextRunAt(when);
  } catch {
    // Kept, so it shows as not running: its seal no longer matches.
    when = { kind: 'once', at: new Date(0).toISOString() };
  }
  const claim = row.pendingRun;
  return {
    id: text(row.id),
    name: text(row.name),
    command: text(row.command),
    cwd: text(row.cwd),
    threadId: text(row.threadId),
    when,
    timeoutMinutes: Number(row.timeoutMinutes),
    stateFiles: strings(row.stateFiles),
    variables: record(row.variables),
    keyNames: strings(row.keyNames),
    envKeys: strings(row.envKeys),
    project: text(row.project),
    enabled: row.enabled === true,
    seal: text(row.seal),
    nextRunAt: textOrNull(row.nextRunAt),
    lastRunAt: textOrNull(row.lastRunAt),
    lastError: textOrNull(row.lastError),
    runs: runList(row.runs),
    pendingRun: claim && typeof claim.pid === 'number' && text(claim.at) ? claim : null,
    createdAt: text(row.createdAt),
    updatedAt: text(row.updatedAt),
  };
}

/** Throws when the file exists and cannot be read, so a write never replaces it. */
function readRows(): CommandAutomation[] {
  const path = commandAutomationsPath();
  if (!existsSync(path)) return [];
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  if (!Array.isArray(parsed)) throw new Error(`Not a list: ${path}`);
  return parsed.map(normalizeRow).filter((row): row is CommandAutomation => row != null);
}

function writeRows(rows: CommandAutomation[]): void {
  const path = commandAutomationsPath();
  const tmp = `${path}.${process.pid}.tmp`;
  writePrivateFile(tmp, `${JSON.stringify(rows, null, 2)}\n`);
  renameSync(tmp, path);
}

export function listCommandAutomations(): CommandAutomation[] {
  try {
    return readRows().sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  } catch {
    return [];
  }
}

/** Throws when the file cannot be read, so a caller never takes that for "all deleted". */
export function listCommandAutomationsStrict(): CommandAutomation[] {
  return readRows();
}

export function getCommandAutomation(id: string): CommandAutomation | null {
  const key = id.trim();
  if (!key) return null;
  return (
    listCommandAutomations().find((row) => row.id === key || (key.length >= 8 && row.id.startsWith(key))) ?? null
  );
}

/** Something still to run: a finished one-time job does not keep the Mac awake. */
export function hasEnabledCommandAutomations(): boolean {
  return listCommandAutomations().some((row) => row.enabled && (row.nextRunAt || row.pendingRun));
}

function requireSealKey(): void {
  if (!hasCommandSealKey()) {
    throw new Error(commandSealProblem() ?? 'Command automations are changed only in Sideboard.app.');
  }
}

/** The sealed fields of a row or definition, and nothing else. */
export function sealedFields(row: SealedFields): SealedFields {
  const { id, name, command, cwd, stateFiles, variables, keyNames, threadId, when, timeoutMinutes, enabled, envKeys, project } =
    row;
  return { id, name, command, cwd, stateFiles, variables, keyNames, threadId, when, timeoutMinutes, enabled, envKeys, project };
}

/** Everything a version is, apart from being turned on: that alone is not a new version. */
function versionText(row: SealedFields): string {
  return JSON.stringify({ ...sealedFields(row), enabled: true });
}

/**
 * Create, or replace the definition of `id`. The caller has the person's
 * confirmation. `newId` gives a new row an id, for an automation that was a
 * prompt until now.
 */
export function saveCommandDefinition(
  definition: CommandDefinition,
  pin: CommandEnvPin,
  id?: string | null,
  newId?: string,
): CommandAutomation {
  requireSealKey();
  const rows = readRows();
  const idx = id ? rows.findIndex((row) => row.id === id) : -1;
  if (id && idx < 0) throw new Error(`Automation not found: ${id}`);
  const prev = idx >= 0 ? rows[idx]! : null;
  const now = new Date();
  const sealed = sealedFields({
    ...definition,
    id: prev?.id ?? newId ?? randomUUID(),
    envKeys: [...pin.envKeys].sort(),
    project: pin.project,
  });
  // Only a version the person confirmed is worth going back to.
  if (prev && commandSealMatches(prev) && versionText(prev) !== versionText(sealed)) {
    savePreviousVersion(prev.id, { kind: 'command', row: { ...sealedFields(prev), seal: prev.seal } });
  }
  const reschedule =
    !prev ||
    JSON.stringify(prev.when) !== JSON.stringify(definition.when) ||
    (definition.enabled && !prev.enabled);
  const row: CommandAutomation = {
    ...sealed,
    seal: sealCommand(sealed),
    nextRunAt: reschedule ? computeNextRunAt(definition.when, now).toISOString() : prev.nextRunAt,
    lastRunAt: prev?.lastRunAt ?? null,
    lastError: null,
    runs: prev?.runs ?? [],
    pendingRun: prev?.pendingRun ?? null,
    createdAt: prev?.createdAt ?? now.toISOString(),
    updatedAt: now.toISOString(),
  };
  if (prev) rows[idx] = row;
  else rows.push(row);
  writeRows(rows);
  pruneCommandKeys(row.id, row.keyNames);
  return row;
}

/** Keep the values the current or the previous version names. */
export function pruneCommandKeys(id: string, current: readonly string[]): void {
  const previous = readPreviousVersion(id);
  const old = previous?.kind === 'command' ? previous.row.keyNames : [];
  keepCommandKeys(id, new Set([...current, ...old]));
}

/** Turn on or off. Refused for a row changed elsewhere: resealing it would approve the change. */
export function setCommandEnabled(id: string, enabled: boolean): CommandAutomation {
  requireSealKey();
  const row = getCommandAutomation(id);
  if (!row) throw new Error(`Automation not found: ${id}`);
  if (!commandSealMatches(row)) {
    throw new Error('This automation was changed outside Sideboard. Open it and save it to approve it again.');
  }
  return saveCommandDefinition({ ...row, enabled }, row, row.id);
}

export function deleteCommandDefinition(id: string): void {
  // Removing needs no seal, and an app that lost its key must still be able to.
  if (!commandSealProblem()) requireSealKey();
  const rows = readRows();
  const next = rows.filter((row) => row.id !== id);
  if (next.length === rows.length) throw new Error(`Automation not found: ${id}`);
  writeRows(next);
}

/** Write run fields. The sealed fields and seal are kept as they are on disk. */
function editRunFields(
  id: string,
  edit: (prev: CommandAutomation) => Partial<CommandAutomation>,
): CommandAutomation | null {
  const rows = readRows();
  const idx = rows.findIndex((row) => row.id === id);
  if (idx < 0) return null;
  rows[idx] = { ...rows[idx]!, ...edit(rows[idx]!), updatedAt: new Date().toISOString() };
  writeRows(rows);
  return rows[idx]!;
}

/**
 * Claim the due run before the command starts, as `claimScheduleRun` does: the
 * next run moves first, so a crash never runs the same occurrence again.
 */
export function claimCommandRun(id: string, at: Date, dueAt: Date | null): CommandAutomation | null {
  return editRunFields(id, (prev) => ({
    nextRunAt: nextRunAfter(prev, at, dueAt),
    pendingRun: { at: at.toISOString(), pid: process.pid, child: null },
  }));
}

/** The cloud took this occurrence: move on to the next, with nothing run here. */
export function skipCommandRun(id: string, at: Date, dueAt: Date | null): void {
  editRunFields(id, (prev) => ({ nextRunAt: nextRunAfter(prev, at, dueAt) }));
}

function nextRunAfter(prev: CommandAutomation, at: Date, dueAt: Date | null): string | null {
  if (prev.when.kind === 'once') return null;
  const from = dueAt && dueAt.getTime() > at.getTime() ? dueAt : at;
  const next = computeNextRunAt(prev.when, from);
  const clock = prev.when.kind === 'cron' || prev.when.kind === 'weekly';
  const stored = prev.nextRunAt ? new Date(prev.nextRunAt).getTime() : 0;
  return clock && stored > next.getTime() ? prev.nextRunAt : next.toISOString();
}

export function noteCommandChild(id: string, child: CommandRunClaim['child']): void {
  editRunFields(id, (prev) => (prev.pendingRun ? { pendingRun: { ...prev.pendingRun, child } } : {}));
}

export function recordCommandRun(
  id: string,
  result: { at: Date; sentTo: string | null; error: string | null; attempts?: CommandAttemptRecord[] },
): CommandAutomation | null {
  const at = result.at.toISOString();
  const entry: CommandRunRecord = { at, threadId: result.sentTo };
  if (result.error) entry.error = result.error;
  if (result.attempts?.length) entry.attempts = result.attempts;
  return editRunFields(id, (prev) => ({
    lastRunAt: at,
    lastError: result.error,
    runs: [entry, ...prev.runs].slice(0, RUN_HISTORY_LIMIT),
    pendingRun: null,
  }));
}
