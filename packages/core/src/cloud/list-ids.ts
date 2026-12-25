import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseRemoteRepo } from '../git/remote-forge.js';
import { normalizeWorktreePath } from '../git/worktree-labels.js';
import { ensureSlackDeviceIdentity } from '../store/device-identity.js';
import { isKeptOnThisMac, readMirrorSettings } from './mac-mirror-settings.js';
import { macCloudDir, readMacCloudState } from './mac-state.js';

/**
 * What the phone's one list is keyed and named by (docs/system/self-hosted-cloud.md
 * §25.7, C9). The Mac's live sidebar and its mirrored copy both use these, so
 * the list reads the same when the Mac goes off. Hashes: no path leaves the Mac.
 */

const short = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 32);

export const listProjectId = (repoPath: string): string => short(repoPath);

/** With the Mac's own id: two Macs with the same user and clone path are two rows. */
export const listWorkspaceId = (macId: string, repoPath: string, worktreePath: string): string => short(`${macId}\n${repoPath}\n${normalizeWorktreePath(worktreePath)}`);

/** The project's folder name, as the phone lists it. */
export const listProjectName = (repoPath: string): string => repoPath.replace(/\/$/, '').split('/').pop() || repoPath;

/** This Mac on the list: its relay identity, and the name it pairs with. */
export function listMac(): { id: string; name: string } {
  const { deviceId, deviceLabel } = ensureSlackDeviceIdentity();
  return { id: deviceId, name: deviceLabel };
}

/** The cloud host this Mac approved (its relay device id), so the phone knows whose mirrored copy this live list replaces. */
export function listCloudHost(): string | undefined {
  try {
    const state = readMacCloudState();
    return state.ownerBound ? state.relay?.deviceId : undefined;
  } catch {
    return undefined;
  }
}

/** GitHub `owner/name` of a checkout's origin, read from its git config (the sidebar is built synchronously). */
export function listOriginRepo(repoPath: string): string | undefined {
  try {
    const dot = join(repoPath, '.git');
    let dir = statSync(dot).isDirectory() ? dot : resolve(repoPath, readFileSync(dot, 'utf8').replace(/^gitdir:\s*/, '').trim());
    // A linked worktree keeps its config in the common directory.
    if (statSync(join(dir, 'commondir'), { throwIfNoEntry: false })) dir = resolve(dir, readFileSync(join(dir, 'commondir'), 'utf8').trim());
    const origin = readFileSync(join(dir, 'config'), 'utf8').split(/^(?=\[)/m).find((section) => section.startsWith('[remote "origin"]'));
    const url = origin && /^\s*url\s*=\s*(.+)$/m.exec(origin)?.[1];
    const parsed = url ? parseRemoteRepo(url) : null;
    return parsed?.forge === 'github' ? parsed.slug : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What the live sidebar says of a project. `kept` (Keep on this Mac): the phone
 * saves nothing of its chats, not even that one was archived.
 */
export function listProjects(): (repoPath: string) => { id: string; name: string; repo?: string; kept?: true } {
  const settings = readMirrorSettings(macCloudDir());
  return (repoPath) => {
    const repo = listOriginRepo(repoPath);
    return { id: listProjectId(repoPath), name: listProjectName(repoPath), ...(repo ? { repo } : {}), ...(isKeptOnThisMac(settings, repoPath) ? { kept: true as const } : {}) };
  };
}
