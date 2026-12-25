import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sameWorkspacePath } from '../store/workspaces.js';

/**
 * What this Mac decided about mirroring (docs/system/self-hosted-cloud.md
 * §25.6, F12): `~/.sideboard/cloud/mirror.json`. Nothing is sent until the
 * person was told what goes up and started it (T14); a project kept on this
 * Mac is never sent, not even its name (T15).
 */

export type MirrorSettings = {
  v: 1;
  /** When the person read what mirroring sends and started it. */
  toldAt?: number;
  /** The cloud host they started it for: another one asks again. */
  host?: string;
  /** Mirroring was turned off: the host's copy still has to be deleted. */
  off?: boolean;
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

/** The person was told and said yes. */
export function startMirroring(dir: string, host: string, now = Date.now()): void {
  const { off: _off, ...settings } = readMirrorSettings(dir);
  writeMirrorSettings(dir, { ...settings, toldAt: now, host });
}

export function stopMirroring(dir: string): void {
  const settings = readMirrorSettings(dir);
  if (settings.toldAt) writeMirrorSettings(dir, { ...settings, off: true });
}
