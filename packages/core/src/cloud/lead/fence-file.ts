import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeWorktreePath } from '../../git/worktree-labels.js';
import { readThread } from '../../store/thread-store.js';
import { macCloudDir } from '../mac-state.js';
import type { Paused } from './fence.js';
import type { ProcRef } from './process-tree.js';
import { readPaused } from './watchdog.js';

/**
 * What the app knows about who leads, on disk (docs/system/self-hosted-cloud.md
 * §25.3, F11), so that every process that starts turns, and the app after a
 * crash, sees it. The watchdog's `paused.json` sits beside it.
 */

export type FenceState =
  /** This Mac leads and fences the workspace. */
  | 'armed'
  /** The cloud leads: nothing of it starts here. */
  | 'cloud'
  /** Fenced before a restart or a crash: nothing starts until the host answers. */
  | 'unconfirmed'
  /** The person chose to keep working here; not fenced until the host is reached again. */
  | 'kept';

export type FenceEntry = {
  /** The workspace's id on the mirror list. */
  id: string;
  state: FenceState;
  epoch: number;
  /** The checkout, and the running turns' process roots: what a later app ends if this one dies. */
  path: string;
  roots: ProcRef[];
  since?: number;
  /** The chats running when the cloud took over or the person kept working. */
  threads?: string[];
};

export type FenceFile = {
  v: 1;
  /** The app process that fences: turns in an armed workspace start only there. */
  app: ProcRef | null;
  watchdog: ProcRef | null;
  /** When the last answered beat was sent, this Mac's clock: what the banner counts from. */
  answeredAt: number | null;
  workspaces: Record<string, FenceEntry>;
};

export const leadDir = (dir = macCloudDir()) => join(dir, 'lead');
export const fencePath = (dir?: string) => join(leadDir(dir), 'fence.json');
export const pausedPath = (dir?: string) => join(leadDir(dir), 'paused.json');
export const fenceKey = (worktreePath: string) => normalizeWorktreePath(worktreePath);

const empty = (): FenceFile => ({ v: 1, app: null, watchdog: null, answeredAt: null, workspaces: {} });

export function readFence(dir?: string): FenceFile {
  try {
    const file = JSON.parse(readFileSync(fencePath(dir), 'utf8')) as FenceFile;
    return file?.v === 1 && file.workspaces ? file : empty();
  } catch {
    return empty();
  }
}

export function writeFence(file: FenceFile, dir?: string): void {
  mkdirSync(leadDir(dir), { recursive: true, mode: 0o700 });
  const tmp = `${fencePath(dir)}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(file)}\n`, { mode: 0o600 });
  renameSync(tmp, fencePath(dir));
}

export function updateFence(fn: (file: FenceFile) => void, dir?: string): FenceFile {
  const file = readFence(dir);
  fn(file);
  writeFence(file, dir);
  return file;
}

export const pausedNow = (dir?: string): Record<string, Paused> => readPaused(pausedPath(dir)) ?? {};

/** Whether this checkout may be paused: a record that cannot be read may name it. */
export const maybePaused = (paused: Record<string, Paused> | null, key: string): boolean => paused === null || paused[key] !== undefined;

export type LeadHold = 'cloud' | 'paused' | 'unconfirmed' | 'other-process';

/** Why nothing of this checkout starts in this process now, or null. */
export function leadHold(worktreePath: string, dir?: string): LeadHold | null {
  const file = readFence(dir);
  const key = fenceKey(worktreePath);
  const entry = file.workspaces[key];
  if (!entry || entry.state === 'kept') return null;
  if (entry.state === 'cloud') return 'cloud';
  if (entry.state === 'unconfirmed') return 'unconfirmed';
  if (maybePaused(readPaused(pausedPath(dir)), key)) return 'paused';
  // Turns there are only fenced in the app that armed it.
  return file.app && file.app.pid !== process.pid ? 'other-process' : null;
}

/** Stop fencing a checkout: the person keeps working here. The app resumes what is paused. */
export function keepWorkingHere(worktreePath: string, dir?: string): boolean {
  const key = fenceKey(worktreePath);
  if (readFence(dir).workspaces[key]?.state === 'cloud') return false;
  let changed = false;
  updateFence((file) => {
    const entry = file.workspaces[key];
    if (entry && entry.state !== 'kept') {
      entry.state = 'kept';
      changed = true;
    }
  }, dir);
  return changed;
}

/**
 * The orchestrator's gate: whether this chat's next turn must not start here.
 * It never takes a fence down, whoever queued the message: that is only done
 * by something the person does now ({@link keepWorkingHere}).
 */
export function leadBlocks(threadId: string, dir?: string): boolean {
  if (Object.keys(readFence(dir).workspaces).length === 0) return false;
  const thread = readThread(threadId);
  return Boolean(thread?.worktreePath) && leadHold(thread!.worktreePath, dir) !== null;
}
