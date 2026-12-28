import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sameWorkspacePath } from '../store/workspaces.js';

/**
 * What this Mac decided about mirroring (docs/system/self-hosted-cloud.md
 * §25.6, F12): `~/.sideboard/cloud/mirror.json`. Approving a cloud host is the
 * yes that starts copying to it, and the approval sheet says so (T14, decided
 * 2026-12-27); a project kept on this Mac is never sent, not even its name (T15).
 */

export type MirrorSettings = {
  v: 1;
  /** When copying was started: by approving the host, by the person, or by an update. */
  toldAt?: number;
  /** The cloud host it was started for: nothing goes to another. */
  host?: string;
  /** Mirroring was turned off: the host's copy still has to be deleted. */
  off?: boolean;
  /** The host the person said no to, or turned copying off for: nothing starts it for that one again. */
  declined?: string;
  /** Project folders kept on this Mac. */
  keep: string[];
};

const path = (dir: string) => join(dir, 'mirror.json');

/** A file that cannot be read starts nothing: no `toldAt`, so nothing is sent. */
export function readMirrorSettings(dir: string): MirrorSettings {
  if (!existsSync(path(dir))) return { v: 1, keep: [] };
  try {
    const raw = JSON.parse(readFileSync(path(dir), 'utf8')) as Partial<MirrorSettings>;
    return {
      v: 1,
      ...(typeof raw.toldAt === 'number' ? { toldAt: raw.toldAt } : {}),
      ...(typeof raw.host === 'string' ? { host: raw.host } : {}),
      ...(raw.off === true ? { off: true } : {}),
      ...(typeof raw.declined === 'string' ? { declined: raw.declined } : {}),
      keep: Array.isArray(raw.keep) ? raw.keep.filter((k): k is string => typeof k === 'string') : [],
    };
  } catch {
    return { v: 1, keep: [] };
  }
}

export function writeMirrorSettings(dir: string, settings: MirrorSettings): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path(dir)}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(settings)}\n`, { mode: 0o600 });
  renameSync(tmp, path(dir));
}

export const isKeptOnThisMac = (settings: MirrorSettings, repoPath: string): boolean => settings.keep.some((kept) => sameWorkspacePath(kept, repoPath));

export function setKeptOnThisMac(dir: string, repoPath: string, kept: boolean): void {
  const settings = readMirrorSettings(dir);
  const keep = settings.keep.filter((k) => !sameWorkspacePath(k, repoPath));
  writeMirrorSettings(dir, { ...settings, keep: kept ? [...keep, repoPath] : keep });
}

/** Copying is on: the person approved `host`, or turned it on. */
export function startMirroring(dir: string, host: string, now = Date.now()): void {
  const { off: _off, declined: _declined, ...settings } = readMirrorSettings(dir);
  writeMirrorSettings(dir, { ...settings, toldAt: now, host });
  clearCopyingNotice(dir);
}

/** Copying to `host` is on. */
export function copyingOn(dir: string, host: string): boolean {
  const settings = readMirrorSettings(dir);
  return Boolean(settings.toldAt) && settings.host === host && !settings.off;
}

/** A file that is there and cannot be read may name projects kept here: nothing starts by itself over it. */
function unreadable(dir: string): boolean {
  if (!existsSync(path(dir))) return false;
  try {
    JSON.parse(readFileSync(path(dir), 'utf8'));
    return false;
  } catch {
    return true;
  }
}

/** The person approved `host`, on a sheet that says their chats are copied to it. */
export function startOnApproval(dir: string, host: string): void {
  if (!unreadable(dir)) startMirroring(dir, host);
}

/**
 * A host approved before approving started copying, never answered: it starts
 * now, with a notice until the person has seen it. No to it stays no.
 */
export function startByUpdate(dir: string, host: string): boolean {
  if (!copyingUndecided(dir, host) || unreadable(dir)) return false;
  const settings = readMirrorSettings(dir);
  // Stop once left nothing in mirror.json: projects sent with no yes or no on file is that.
  if (!settings.toldAt && !settings.declined && readTold(dir).known.length) return false;
  startMirroring(dir, host);
  writeTold(dir, { ...readTold(dir), notice: { host } });
  return true;
}

/** Turns copying off, or says no to it before it began (`host`: the one asked about). */
export function stopMirroring(dir: string, host?: string): void {
  const settings = readMirrorSettings(dir);
  const declined = host ?? settings.host;
  writeMirrorSettings(dir, { ...settings, ...(declined ? { declined } : {}), ...(settings.toldAt ? { off: true } : {}) });
  clearCopyingNotice(dir);
}

/** Copying to this host was never started, nor said no to. */
export function copyingUndecided(dir: string, host: string): boolean {
  const settings = readMirrorSettings(dir);
  return !(settings.toldAt && settings.host === host) && settings.declined !== host;
}

/**
 * Which projects have been sent, and which of those the person has not been
 * told of: a project is said once, when it first goes, so one added later, or
 * one a host's answer let in, is seen. Its own file: writing it must not end a
 * pass as a change of choices does.
 */
type Told = { known: string[]; unseen: string[]; notice?: { host: string; notified?: boolean } };

const toldPath = (dir: string) => join(dir, 'mirror-told.json');
const has = (paths: string[], repoPath: string) => paths.some((p) => sameWorkspacePath(p, repoPath));

function readTold(dir: string): Told {
  try {
    const raw = JSON.parse(readFileSync(toldPath(dir), 'utf8')) as Partial<Told>;
    const strings = (v: unknown) => (Array.isArray(v) ? v.filter((p): p is string => typeof p === 'string') : []);
    return { known: strings(raw.known), unseen: strings(raw.unseen), ...(typeof raw.notice?.host === 'string' ? { notice: { host: raw.notice.host, notified: raw.notice.notified === true } } : {}) };
  } catch {
    return { known: [], unseen: [] };
  }
}

function writeTold(dir: string, told: Told): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(toldPath(dir), `${JSON.stringify(told)}\n`, { mode: 0o600 });
}

/** Projects about to be sent: the ones never sent before wait to be said. */
export function noteProjectsSent(dir: string, repoPaths: string[]): void {
  const told = readTold(dir);
  const first = repoPaths.filter((p) => !has(told.known, p));
  if (first.length) writeTold(dir, { ...told, known: [...told.known, ...first], unseen: [...told.unseen, ...first] });
}

export const unseenProjects = (dir: string): string[] => readTold(dir).unseen;

/** The person saw these. */
export function markProjectsSeen(dir: string, repoPaths: string[]): void {
  const told = readTold(dir);
  writeTold(dir, { ...told, unseen: told.unseen.filter((p) => !has(repoPaths, p)) });
}

/** An update started copying to `host` and the person has not said they saw that. */
export const copyingNotice = (dir: string, host: string): boolean => readTold(dir).notice?.host === host && copyingOn(dir, host);

export function clearCopyingNotice(dir: string): void {
  const { notice, ...told } = readTold(dir);
  if (notice) writeTold(dir, told);
}

/** True once: for the one macOS notification the notice gets. */
export function claimCopyingNotice(dir: string): boolean {
  const told = readTold(dir);
  if (!told.notice || told.notice.notified) return false;
  writeTold(dir, { ...told, notice: { ...told.notice, notified: true } });
  return true;
}
