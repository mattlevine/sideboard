/**
 * What a command automation is, what a person may save, and the seal that says
 * the desktop app saved it (docs/system/safety.md, Command automations).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { lstatSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { splitCommand } from './command-argv.js';
import { appDataDir } from './paths.js';
import { computeNextRunAt, normalizeWhen, parseDurationMs, type ScheduleWhen } from './schedule-when.js';

export const COMMAND_TIMEOUT_DEFAULT_MINUTES = 10;
export const COMMAND_TIMEOUT_MAX_MINUTES = 60;
/** Short enough to read in full in the confirm dialog. */
export const COMMAND_MAX_CHARS = 2000;
const COMMAND_MAX_LINES = 20;
const NAME_MAX_CHARS = 80;
const MIN_EVERY_MS = 60_000;
const STATE_FILES_MAX = 20;
const ENV_ENTRIES_MAX = 30;
const ENV_VALUE_MAX_CHARS = 2000;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;

/** Control, bidi and zero-width characters: they can make a command read as another. */
const HIDDEN_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;

/** The fields a person confirms. Everything here is sealed. */
export interface CommandDefinition {
  name: string;
  /** A program and its arguments, run without a shell. */
  command: string;
  /** Absolute working folder. */
  cwd: string;
  /** The chat that receives output. */
  threadId: string;
  when: ScheduleWhen;
  /**
   * Absolute paths of the files the command writes to remember what it has seen.
   * Sideboard puts them back after a run that did not finish or could not report.
   */
  stateFiles: string[];
  /** Plain environment variables. Keys are stored apart. */
  variables: Record<string, string>;
  /** Names of this automation's keys. Their values are kept encrypted, apart. */
  keyNames: string[];
  /** Per attempt. */
  timeoutMinutes: number;
  enabled: boolean;
}

/** What the person (or a proposing agent) typed. */
export interface CommandDraft {
  name?: string | null;
  command: string;
  cwd: string;
  threadId: string;
  when: ScheduleWhen;
  /** Full paths, or paths under the working folder. */
  stateFiles?: string[] | null;
  variables?: Record<string, string> | null;
  /** The person's keys. A value left out keeps the saved one. Never from an agent. */
  keys?: Array<{ name: string; value?: string }> | null;
  timeoutMinutes?: number | null;
  enabled?: boolean;
}

export function checkCommand(raw: string): string {
  const command = String(raw ?? '').trim();
  if (!command) throw new Error('A command is required');
  if (HIDDEN_CHARS.test(command)) {
    throw new Error('The command has hidden or control characters. Type it again.');
  }
  if (command.length > COMMAND_MAX_CHARS || command.split('\n').length > COMMAND_MAX_LINES) {
    throw new Error(
      `A command is at most ${COMMAND_MAX_CHARS} characters and ${COMMAND_MAX_LINES} lines. Put longer logic in a script.`,
    );
  }
  splitCommand(command);
  return command;
}

function checkEnvName(raw: string): string {
  const name = String(raw ?? '').trim();
  if (!ENV_NAME.test(name)) throw new Error(`Not a variable name: ${name || '(empty)'}`);
  return name;
}

function checkEnvValue(name: string, raw: unknown): string {
  const value = String(raw ?? '');
  if (HIDDEN_CHARS.test(value) || /[\n\r]/.test(value)) throw new Error(`${name} has hidden characters or a new line`);
  if (value.length > ENV_VALUE_MAX_CHARS) throw new Error(`${name} is longer than ${ENV_VALUE_MAX_CHARS} characters`);
  return value;
}

export function checkVariables(raw: Record<string, string> | null | undefined): Record<string, string> {
  const entries = Object.entries(raw ?? {});
  if (entries.length > ENV_ENTRIES_MAX) throw new Error(`At most ${ENV_ENTRIES_MAX} variables`);
  return Object.fromEntries(entries.map(([key, value]) => [checkEnvName(key), checkEnvValue(key, value)]));
}

/** Key names, and the values the person typed for them. */
export function checkKeys(raw: CommandDraft['keys']): { names: string[]; values: Record<string, string> } {
  const names = new Set<string>();
  const values: Record<string, string> = {};
  for (const entry of raw ?? []) {
    const name = checkEnvName(entry.name);
    if (names.has(name)) throw new Error(`The key ${name} is listed twice`);
    names.add(name);
    const value = checkEnvValue(name, entry.value).trim();
    if (value) values[name] = value;
  }
  if (names.size > ENV_ENTRIES_MAX) throw new Error(`At most ${ENV_ENTRIES_MAX} keys`);
  return { names: [...names].sort(), values };
}

export function checkFolder(raw: string, home: string = homedir()): string {
  const typed = String(raw ?? '').trim();
  const cwd = typed === '~' || typed.startsWith('~/') ? join(home, typed.slice(1)) : typed;
  if (!cwd || !isAbsolute(cwd) || HIDDEN_CHARS.test(cwd) || /[\n\t]/.test(cwd)) {
    throw new Error('The working folder must be a full path, such as ~/scripts');
  }
  let folder = false;
  try {
    folder = statSync(cwd).isDirectory();
  } catch {
    folder = false;
  }
  if (!folder) throw new Error(`No such folder: ${cwd}`);
  return cwd;
}

/** `cwd` is already checked. A file may not exist yet; its folder must. */
export function checkStateFiles(
  raw: readonly string[] | null | undefined,
  cwd: string,
  home: string = homedir(),
): string[] {
  const out = new Set<string>();
  for (const line of raw ?? []) {
    const typed = String(line ?? '').trim();
    if (!typed) continue;
    if (HIDDEN_CHARS.test(typed) || /[\n\t]/.test(typed)) throw new Error('A state file path has hidden characters');
    const path = resolve(cwd, typed === '~' || typed.startsWith('~/') ? join(home, typed.slice(1)) : typed);
    // Putting state back writes these, so none may be Sideboard's own.
    if (`${path}${sep}`.startsWith(`${resolve(appDataDir())}${sep}`)) {
      throw new Error(`A state file cannot be in Sideboard’s data folder: ${path}`);
    }
    let stat: ReturnType<typeof lstatSync> | null = null;
    let folder = false;
    try {
      folder = statSync(dirname(path)).isDirectory();
      stat = lstatSync(path);
    } catch {
      stat = null;
    }
    if (!folder) throw new Error(`No such folder for the state file: ${path}`);
    if (stat && !stat.isFile()) throw new Error(`A state file must be a plain file, not a folder or link: ${path}`);
    out.add(path);
  }
  if (out.size > STATE_FILES_MAX) throw new Error(`Name at most ${STATE_FILES_MAX} state files`);
  return [...out];
}

export function checkCommandWhen(raw: ScheduleWhen): ScheduleWhen {
  const when = normalizeWhen(raw);
  if (when.kind === 'ticket-assigned') throw new Error('A command runs on a clock, not on a ticket');
  if (when.kind === 'every' && (parseDurationMs(when.every) ?? 0) < MIN_EVERY_MS) {
    throw new Error('Run a command at most once a minute (5m, 1h, 1d)');
  }
  computeNextRunAt(when);
  return when;
}

export function commandName(name: string | null | undefined, command: string): string {
  const line = (name?.trim() || command.split('\n', 1)[0]!)
    .replace(new RegExp(HIDDEN_CHARS, 'g'), '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!line) return 'Command automation';
  return line.length > NAME_MAX_CHARS ? `${line.slice(0, NAME_MAX_CHARS - 1).trimEnd()}…` : line;
}

export function checkCommandDraft(draft: CommandDraft): CommandDefinition {
  const command = checkCommand(draft.command);
  const threadId = String(draft.threadId ?? '').trim();
  if (!threadId) throw new Error('Pick the chat that receives the output');
  const timeoutMinutes = draft.timeoutMinutes ?? COMMAND_TIMEOUT_DEFAULT_MINUTES;
  if (!Number.isInteger(timeoutMinutes) || timeoutMinutes < 1 || timeoutMinutes > COMMAND_TIMEOUT_MAX_MINUTES) {
    throw new Error(`The time limit is 1 to ${COMMAND_TIMEOUT_MAX_MINUTES} minutes`);
  }
  const cwd = checkFolder(draft.cwd);
  const variables = checkVariables(draft.variables);
  const { names: keyNames } = checkKeys(draft.keys);
  const both = keyNames.find((name) => name in variables);
  if (both) throw new Error(`${both} is both a variable and a key`);
  return {
    name: commandName(draft.name, command),
    command,
    cwd,
    // `~` in a state file means the command's HOME, which a variable may change.
    stateFiles: checkStateFiles(draft.stateFiles, cwd, variables.HOME || homedir()),
    variables,
    keyNames,
    threadId,
    when: checkCommandWhen(draft.when),
    timeoutMinutes,
    enabled: draft.enabled !== false,
  };
}

let sealKey: Buffer | null = null;
let sealProblem: string | null = null;

/** Set by the desktop app only. A process without it can neither save nor run a command automation. */
export function setCommandSealKey(key: Buffer | null): void {
  sealKey = key && key.length >= 32 ? key : null;
  sealProblem = null;
}

/** The desktop app has a key and cannot read it. Shown on every row, so none stops unseen. */
export function setCommandSealProblem(reason: string): void {
  sealKey = null;
  sealProblem = reason;
}

/** Null when the key is read, and in a process that never has one. */
export function commandSealProblem(): string | null {
  return sealProblem;
}

export function hasCommandSealKey(): boolean {
  return sealKey != null;
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    return `{${Object.keys(rec)
      .filter((key) => rec[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(rec[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Marks a cloud approval this app made: its signing key alone is not enough to make one. */
export function sealCloudApproval(signature: string): string {
  if (!sealKey) throw new Error('Cloud runs are approved only in Sideboard.app.');
  return createHmac('sha256', sealKey).update(`cloud-runs:${signature}`).digest('hex');
}

export function cloudApprovalSealMatches(signature: string, seal: unknown): boolean {
  if (!sealKey) return false;
  const want = Buffer.from(sealCloudApproval(signature), 'hex');
  const got = Buffer.from(String(seal ?? ''), 'hex');
  return want.length === got.length && timingSafeEqual(want, got);
}

/** What the desktop app adds at save time. */
export interface CommandEnvPin {
  /** Saved Settings → Environment keys the command may see. */
  envKeys: string[];
  /** The chat's project folder, so the environment survives the chat. */
  project: string;
}

export type SealedFields = CommandDefinition & CommandEnvPin & { id: string };

function sealedText(row: SealedFields): string {
  const { id, name, command, cwd, stateFiles, variables, keyNames, threadId, when, timeoutMinutes, enabled, envKeys, project } =
    row;
  return stable({ v: 1, id, name, command, cwd, stateFiles, variables, keyNames, threadId, when, timeoutMinutes, enabled, envKeys, project });
}

export function sealCommand(row: SealedFields): string {
  if (!sealKey) throw new Error('Command automations are changed only in Sideboard.app.');
  return createHmac('sha256', sealKey).update(sealedText(row)).digest('hex');
}

export function commandSealMatches(row: SealedFields & { seal: string }): boolean {
  if (!sealKey) return false;
  const want = Buffer.from(sealCommand(row), 'hex');
  const got = Buffer.from(String(row.seal ?? ''), 'hex');
  return want.length === got.length && timingSafeEqual(want, got);
}
