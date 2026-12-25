import { createHash } from 'node:crypto';
import { normalizeWorktreePath } from '../git/worktree-labels.js';
import { readMacCloudState } from './mac-state.js';

/**
 * What the phone's one list is keyed and named by (docs/system/self-hosted-cloud.md
 * §25.7, C9). The Mac's live sidebar and its mirrored copy both use these, so
 * the list reads the same when the Mac goes off. Hashes: no path leaves the Mac.
 */

const short = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 32);

export const listProjectId = (repoPath: string): string => short(repoPath);

export const listWorkspaceId = (repoPath: string, worktreePath: string): string => short(`${repoPath}\n${normalizeWorktreePath(worktreePath)}`);

/** The project's folder name, as the phone lists it. */
export const listProjectName = (repoPath: string): string => repoPath.replace(/\/$/, '').split('/').pop() || repoPath;

/** The cloud host this Mac approved (its relay device id), so the phone knows whose mirrored copy this live list replaces. */
export function listCloudHost(): string | undefined {
  try {
    const state = readMacCloudState();
    return state.ownerBound ? state.relay?.deviceId : undefined;
  } catch {
    return undefined;
  }
}
