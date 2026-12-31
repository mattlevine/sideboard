/**
 * The Mac's side of an approval (docs/system/cloud-automations-grant.md): the
 * list a person reads, built from the command automation they confirmed and
 * what they name for the cloud, then signed with this Mac's device key.
 *
 * Only the desktop app can do it: both steps need the command automations' seal
 * key, which no agent tool or CLI command loads.
 */
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { getCommandAutomation, type CommandAutomation } from '../../store/command-automations.js';
import { commandSealMatches, hasCommandSealKey, sealCloudApproval } from '../../store/command-definition.js';
import { readCommandKeys } from '../../store/command-keys.js';
import { appDataDir } from '../../store/paths.js';
import { cloudRunsRecord, putCloudRunsRecord } from '../../store/schedule-cloud.js';
import { computeNextRunAt, formatScheduleWhen, parseDurationMs, type ScheduleWhen } from '../../store/schedule-when.js';
import {
  checkLimits,
  keyAsVariable,
  CLOUD_FILES_MAX,
  CLOUD_MIN_INTERVAL_MS,
  CLOUD_TIMEOUT_MAX_MINUTES,
  SOURCE_BYTES_MAX,
  STATE_BYTES_MAX,
  grantHash,
  parseGrant,
  signGrant,
} from './grant.js';
import { NamedFileError, readNamedFile, type NamedFile } from './named-files.js';
import { zonedWhen } from './schedule-zone.js';
import type { AutomationFile, AutomationFileRole, AutomationGrant, AutomationLimits } from './types.js';

export const KEY_WARNING_DAYS = 14;
const DAY_MS = 86_400_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** What the person types under Cloud runs. The rest is the automation itself. */
export interface CloudRunsDraft {
  /** Full paths, `~/` paths, or paths under the working folder. */
  sourceFiles: string[];
  limits: AutomationLimits;
  safeToRunTwice: boolean;
  /** `YYYY-MM-DD` for each key. */
  keyExpiry: Record<string, string>;
}

/** The home folder as it is on disk, so a named path and its real path compare equal. */
export function macHome(): string {
  return realpathSync.native(homedir());
}

/** Folders nothing is ever read from: they hold keys. */
export function privateDirs(cloudDir: string): string[] {
  return [appDataDir(), cloudDir, join(homedir(), '.sideboard')].map((dir) => {
    try {
      return realpathSync.native(dir);
    } catch {
      return resolve(dir);
    }
  });
}

const expand = (typed: string, cwd: string, home: string): string =>
  resolve(cwd, typed === '~' || typed.startsWith('~/') ? join(home, typed.slice(1)) : typed);

/** The grant an automation and a set of choices add up to. */
export function grantFor(
  row: CommandAutomation,
  choices: Pick<AutomationGrant, 'sourceFiles' | 'limits' | 'safeToRunTwice'>,
  home: string = macHome(),
  /** A clock schedule with no zone takes this one: an approved grant keeps the zone it was approved in. */
  zone?: string,
): AutomationGrant {
  const grant: AutomationGrant = {
    id: row.id,
    name: row.name,
    when: zonedWhen(row.when, zone),
    chatId: row.threadId,
    command: row.command,
    cwd: row.cwd,
    home,
    variables: row.variables,
    keyNames: [...row.keyNames].sort(),
    timeoutMinutes: row.timeoutMinutes,
    sourceFiles: [...choices.sourceFiles].sort(),
    stateFiles: [...row.stateFiles].sort(),
    limits: choices.limits,
    safeToRunTwice: choices.safeToRunTwice,
  };
  // Drops `undefined` members, so it signs and compares the same after a save.
  return JSON.parse(JSON.stringify(grant)) as AutomationGrant;
}

const zoneOf = (when: AutomationGrant['when']): string | undefined =>
  when.kind === 'cron' || when.kind === 'weekly' ? when.tz : undefined;

/** Each named file of one role, checked and read. Throws {@link NamedFileError}. */
export function readGrantFiles(
  grant: Pick<AutomationGrant, 'sourceFiles' | 'stateFiles' | 'home'>,
  role: AutomationFileRole,
  dirs: readonly string[],
): Array<NamedFile & { role: AutomationFileRole }> {
  const max = role === 'source' ? SOURCE_BYTES_MAX : STATE_BYTES_MAX;
  let total = 0;
  return (role === 'source' ? grant.sourceFiles : grant.stateFiles).map((path) => {
    const file = readNamedFile(path, { home: grant.home, role, maxBytes: max, privateDirs: dirs });
    total += file.bytes.length;
    if (total > max) {
      throw new NamedFileError(`The ${role} files are over ${max / 1024 / 1024} MB together`);
    }
    return { ...file, role };
  });
}

export const asUpload = (files: Array<NamedFile & { role: AutomationFileRole }>): AutomationFile[] =>
  files.map((f) => ({ path: f.path, role: f.role, mtimeMs: f.mtimeMs, bytes: f.bytes.toString('base64url') }));

/** A clock that fires more often than a cloud automation may. */
function tooOften(when: ScheduleWhen): boolean {
  if (when.kind === 'every') return (parseDurationMs(when.every) ?? 0) < CLOUD_MIN_INTERVAL_MS;
  if (when.kind !== 'cron') return false;
  let at = computeNextRunAt(when, new Date());
  for (let i = 0; i < 100; i += 1) {
    const next = computeNextRunAt(when, at);
    if (next.getTime() - at.getTime() < CLOUD_MIN_INTERVAL_MS) return true;
    at = next;
  }
  return false;
}

function confirmedRow(id: string): CommandAutomation {
  if (!hasCommandSealKey()) throw new Error('Cloud runs are approved only in Sideboard.app.');
  const row = getCommandAutomation(id);
  if (!row || row.id !== id) throw new Error(`Automation not found: ${id}`);
  if (!commandSealMatches(row)) {
    throw new Error('This automation was changed outside Sideboard. Open it and save it first.');
  }
  return row;
}

function checkExpiry(keyNames: readonly string[], raw: Record<string, string>, now: number): Record<string, string> {
  return Object.fromEntries(
    keyNames.map((name) => {
      const date = String(raw?.[name] ?? '').trim();
      if (!DATE.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00`))) {
        throw new Error(`Give the date ${name} expires`);
      }
      if (Date.parse(`${date}T00:00:00`) + DAY_MS <= now) throw new Error(`${name} expired on ${date}. Add a new key.`);
      return [name, date];
    }),
  );
}

export interface PreparedCloudRuns {
  grant: AutomationGrant;
  keyExpiry: Record<string, string>;
  /** Everything being approved, in words, for the confirmation. */
  detail: string;
}

function describeLimits(limits: AutomationLimits): string[] {
  const { supabase, vercel } = limits;
  return [
    ...(supabase
      ? [
          `Supabase: projects ${supabase.projects.join(', ')}; read-only SQL and logs over at most ${supabase.maxWindowMinutes} minutes; setting fields ${supabase.settingFields.join(', ') || 'none'}`,
        ]
      : []),
    ...(vercel ? [`Vercel: team ${vercel.teamId}; projects ${vercel.projects.join(', ')}; metrics over at most ${vercel.maxWindowMinutes} minutes. A platform query over the whole team still covers every project in it.`] : []),
    `At most ${limits.maxRequestsPerRun} requests in a run`,
  ];
}

function detailOf(grant: AutomationGrant, expiry: Record<string, string>, chat: string): string {
  const variables = Object.entries(grant.variables).map(([k, v]) => `${k}=${v}`);
  return [
    grant.command,
    '',
    `Folder: ${grant.cwd}`,
    ...(variables.length ? [`Variables: ${variables.join(', ')}`] : []),
    `Runs: ${formatScheduleWhen(grant.when)}, at most ${grant.timeoutMinutes} minutes, retried once`,
    `Output goes to: ${chat}`,
    'Except from your cloud: that is shown in Needs you. It is not sent to a chat and starts no agent turn.',
    '',
    'Files copied to your cloud host, and again whenever they change, with no further question:',
    ...grant.sourceFiles.map((path) => `• ${path}`),
    ...(grant.stateFiles.length ? ['State files, copied too:', ...grant.stateFiles.map((path) => `• ${path}`)] : []),
    '',
    ...(grant.keyNames.length
      ? [`Keys copied to your cloud host: ${grant.keyNames.map((k) => `${k} (expires ${expiry[k]})`).join(', ')}`]
      : []),
    ...describeLimits(grant.limits),
    grant.safeToRunTwice
      ? 'You say it only reads and reports: when this Mac and the cloud cannot reach each other, both may run it.'
      : 'When this Mac and the cloud cannot reach each other, it may not run.',
    '',
    'Whoever can edit these files on this Mac changes what runs in your cloud, inside these limits.',
  ].join('\n');
}

/** Checked as it will be sent, every file read once, before the person is asked. */
export function prepareCloudRuns(
  id: string,
  draft: CloudRunsDraft,
  opts: { cloudDir: string; now?: number; chatName?: (chatId: string) => string },
): PreparedCloudRuns {
  const row = confirmedRow(id);
  const home = macHome();
  if (tooOften(row.when)) throw new Error('A cloud automation runs at most every 5 minutes');
  if (row.timeoutMinutes > CLOUD_TIMEOUT_MAX_MINUTES) {
    throw new Error(`The time limit is at most ${CLOUD_TIMEOUT_MAX_MINUTES} minutes for cloud runs`);
  }
  const cwd = (() => {
    try {
      return realpathSync.native(row.cwd);
    } catch {
      return null;
    }
  })();
  if (cwd !== row.cwd || (cwd !== home && !cwd.startsWith(`${home}/`))) {
    throw new Error('The working folder must be a real folder under your home folder, not a link');
  }
  const typed = (draft.sourceFiles ?? []).map((line) => String(line ?? '').trim()).filter(Boolean);
  const sourceFiles = [...new Set(typed.map((path) => expand(path, row.cwd, home)))];
  if (!sourceFiles.length) throw new Error('Name the files the command needs, one per line');
  if (sourceFiles.length > CLOUD_FILES_MAX || row.stateFiles.length > CLOUD_FILES_MAX) {
    throw new Error(`Name at most ${CLOUD_FILES_MAX} files`);
  }
  const state = sourceFiles.find((path) => row.stateFiles.includes(path));
  if (state) throw new Error(`A file cannot be both a source and a state file: ${state}`);
  const keys = readCommandKeys(id);
  const missing = row.keyNames.find((name) => !keys[name]);
  if (missing) throw new Error(`Add a value for the key ${missing} first`);
  const plain = keyAsVariable(row.variables);
  if (plain) throw new Error(`${plain} is a key: add it under Keys, not as a variable`);
  const limits = checkLimits(draft.limits, row.keyNames);
  const grant = grantFor(row, { sourceFiles, limits, safeToRunTwice: draft.safeToRunTwice === true }, home);
  const dirs = privateDirs(opts.cloudDir);
  readGrantFiles(grant, 'source', dirs);
  try {
    readGrantFiles(grant, 'state', dirs);
  } catch (err) {
    if (err instanceof NamedFileError && err.message.startsWith('No such file')) {
      throw new NamedFileError(`${err.message}. Run it once on this Mac first: the cloud never runs without its state.`);
    }
    throw err;
  }
  if (!parseGrant(grant)) throw new Error('This automation cannot be sent as it is: a name, path or variable is too long');
  const keyExpiry = checkExpiry(grant.keyNames, draft.keyExpiry, opts.now ?? Date.now());
  return { grant, keyExpiry, detail: detailOf(grant, keyExpiry, opts.chatName?.(row.threadId) ?? `chat ${row.threadId}`) };
}

/** The person confirmed `prepared`. Sign it with this Mac's key and keep it. */
export function commitCloudRuns(
  prepared: PreparedCloudRuns,
  signing: { device: { secretKey: string; publicKey: string }; host: string; now?: number },
): void {
  const { grant } = prepared;
  const row = confirmedRow(grant.id);
  if (grantHash(grantFor(row, grant, grant.home, zoneOf(grant.when))) !== grantHash(grant)) {
    throw new Error('The automation changed while you were reading. Nothing was approved.');
  }
  const previous = cloudRunsRecord(grant.id);
  // Later than the approval before it too, stopped or not: the host may never have had that one.
  const at = Math.max(signing.now ?? Date.now(), (previous?.signedAt ?? 0) + 1);
  const approval = signGrant(signing.device, { grant, host: signing.host, at });
  putCloudRunsRecord({
    id: grant.id,
    approval,
    signedAt: at,
    seal: sealCloudApproval(approval.sig),
    keyExpiry: prepared.keyExpiry,
    removed: false,
    warned: previous?.warned ?? [],
  });
}

/** Stop cloud runs: no approval needed. The host's copy goes with the next pass. */
export function stopCloudRuns(id: string): void {
  const record = cloudRunsRecord(id);
  if (record) putCloudRunsRecord({ ...record, approval: null, seal: '', removed: true });
}

/** What the automation says now that the approved grant does not: it waits for the person. */
export function grantChanges(approved: AutomationGrant, row: CommandAutomation): string[] {
  const now = grantFor(row, approved, approved.home, zoneOf(approved.when));
  const list = (v: readonly string[]) => v.join(', ') || 'none';
  const vars = (v: Record<string, string>) => list(Object.entries(v).map(([k, val]) => `${k}=${val}`).sort());
  const rows: Array<[string, string, string]> = [
    ['Name', approved.name, now.name],
    ['Command', approved.command, now.command],
    ['Folder', approved.cwd, now.cwd],
    ['Variables', vars(approved.variables), vars(now.variables)],
    ['Schedule', formatScheduleWhen(approved.when), formatScheduleWhen(now.when)],
    ['Chat', approved.chatId.slice(0, 8), now.chatId.slice(0, 8)],
    ['Time limit', `${approved.timeoutMinutes} minutes`, `${now.timeoutMinutes} minutes`],
    ['Keys', list(approved.keyNames), list(now.keyNames)],
    ['State files', list(approved.stateFiles), list(now.stateFiles)],
  ];
  return rows.filter(([, a, b]) => a !== b).map(([label, a, b]) => `${label}: ${a} → ${b}`);
}

export interface CloudKeyWarning {
  id: string;
  name: string;
  key: string;
  /** `YYYY-MM-DD`. */
  expires: string;
  /** Whole days left; 0 or less once it has expired. */
  days: number;
}

/** The keys of one automation's approval that expire within 14 days. */
export function keyWarningsFor(id: string, name: string, expiry: Record<string, string>, now: number): CloudKeyWarning[] {
  return Object.entries(expiry)
    .map(([key, expires]) => ({ id, name, key, expires, days: Math.ceil((Date.parse(`${expires}T00:00:00`) - now) / DAY_MS) }))
    .filter((w) => w.days <= KEY_WARNING_DAYS);
}
