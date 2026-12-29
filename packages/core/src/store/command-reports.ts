/**
 * What command automation runs had to say, stored on its own so that later OK
 * runs do not push it out of the run history.
 * One file per report, `<ms>-<n>.<state>.json`: `waiting` could not go to a
 * chat, or came from the cloud (show only), and is shown in Needs you, and is
 * never dropped until dismissed.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appDataDir } from './paths.js';
import { PRIVATE_FILE_MODE } from './private-file.js';

/** Reports kept per automation, on top of any still waiting. */
export const COMMAND_REPORT_LIMIT = 100;

export interface CommandReport {
  id: string;
  at: string;
  /** The chat that took it; null when it is in Needs you instead. */
  sentTo: string | null;
  /** Why it did not go to the chat. */
  reason: string | null;
  text: string;
  /** Of the message as sent, to find this again if the chat drops it unread. */
  digest?: string;
  /** From a run in the person's cloud: shown only, never sent to a chat. */
  cloud?: true;
}

type ReportState = 'sent' | 'waiting' | 'seen';
const NAME_RE = /^(\d+)-(\d+)\.(sent|waiting|seen)\.json$/;

export function commandReportsDir(id: string): string {
  return join(appDataDir(), 'command-reports', id.replace(/[^A-Za-z0-9-]/g, ''));
}

interface ReportFile {
  name: string;
  stamp: number;
  seq: number;
  state: ReportState;
}

/** Newest first. */
function files(id: string): ReportFile[] {
  const dir = commandReportsDir(id);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .flatMap((name) => {
      const match = NAME_RE.exec(name);
      return match ? [{ name, stamp: Number(match[1]), seq: Number(match[2]), state: match[3] as ReportState }] : [];
    })
    .sort((a, b) => b.stamp - a.stamp || b.seq - a.seq);
}

function read(id: string, file: ReportFile): CommandReport | null {
  try {
    const row = JSON.parse(readFileSync(join(commandReportsDir(id), file.name), 'utf8')) as CommandReport;
    return typeof row.text === 'string' ? { ...row, id: file.name } : null;
  } catch {
    return null;
  }
}

/** Throws when it cannot be written, so the caller keeps the output and the state copy. */
export function saveCommandReport(id: string, report: Omit<CommandReport, 'id'>, now: number = Date.now()): void {
  const dir = commandReportsDir(id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const last = files(id)[0];
  const stamp = Math.max(now, last?.stamp ?? 0);
  const seq = last && last.stamp === stamp ? last.seq + 1 : 0;
  const name = `${stamp}-${seq}.${report.sentTo ? 'sent' : 'waiting'}.json`;
  const tmp = join(dir, `${name}.tmp`);
  writeFileSync(tmp, JSON.stringify(report), { mode: PRIVATE_FILE_MODE });
  renameSync(tmp, join(dir, name));
  for (const old of files(id).filter((file) => file.state !== 'waiting').slice(COMMAND_REPORT_LIMIT)) {
    rmSync(join(dir, old.name), { force: true });
  }
}

export function commandMessageDigest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Touched when a report changes outside the runner, so the window reloads. */
export function commandReportsChangedPath(): string {
  return join(appDataDir(), 'command-reports.changed');
}

export function noteCommandReportsChanged(): void {
  writeFileSync(commandReportsChangedPath(), new Date().toISOString(), { mode: PRIVATE_FILE_MODE });
}

/** Put the newest sent report of this message back to waiting. False when none is kept. */
export function holdSentReport(id: string, digest: string, reason: string): boolean {
  const dir = commandReportsDir(id);
  for (const file of files(id)) {
    if (file.state !== 'sent') continue;
    const report = read(id, file);
    if (report?.digest !== digest) continue;
    const { id: _name, ...rest } = report;
    const target = join(dir, `${file.stamp}-${file.seq}.waiting.json`);
    writeFileSync(`${target}.tmp`, JSON.stringify({ ...rest, sentTo: null, reason }), { mode: PRIVATE_FILE_MODE });
    renameSync(`${target}.tmp`, target);
    rmSync(join(dir, file.name), { force: true });
    return true;
  }
  return false;
}

export function listCommandReports(id: string): CommandReport[] {
  return files(id).flatMap((file) => read(id, file) ?? []);
}

/** What Needs you shows: how many are waiting, and the newest. */
export function waitingCommandReports(id: string): { count: number; latest: CommandReport | null } {
  const waiting = files(id).filter((file) => file.state === 'waiting');
  return { count: waiting.length, latest: waiting[0] ? read(id, waiting[0]) : null };
}

/** The person has seen them. They stay in the kept output. */
export function dismissCommandReports(id: string): void {
  const dir = commandReportsDir(id);
  for (const file of files(id)) {
    if (file.state !== 'waiting') continue;
    renameSync(join(dir, file.name), join(dir, `${file.stamp}-${file.seq}.seen.json`));
  }
}

export function removeCommandReports(id: string): void {
  rmSync(commandReportsDir(id), { recursive: true, force: true });
}
