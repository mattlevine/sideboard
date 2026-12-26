import type { FenceWorkspace, Paused } from './fence.js';
import type { ProcRef } from './process-tree.js';

/** What the app and its watchdog say over the watchdog's stdin and stdout, one JSON object a line. */

export type ToWatchdog =
  /** First: what never to signal, how long to wait, and where the paused processes are recorded. */
  | { t: 'init'; protect: number[]; pauseAfterMs: number; file: string }
  | { t: 'arm'; workspaces: FenceWorkspace[] }
  /** The host answered a beat: when it was sent, and how long ago that was by the app's clocks. */
  | { t: 'answered'; sentWall: number; ageMs: number }
  | { t: 'sleep' }
  | { t: 'resume'; key: string; epoch: number }
  | { t: 'release'; key: string }
  | { t: 'keep'; key: string }
  | { t: 'end'; refs: ProcRef[] }
  /** The app is quitting and has asked for all it wants: leave, what is paused staying paused. */
  | { t: 'bye' };

export type FromWatchdog =
  /** Once a second. `overdue`: the deadline passed, so nothing paused may resume on an old answer. */
  | { t: 'state'; paused: Record<string, Paused> }
  | { t: 'error'; message: string };

export function parseLine<T extends { t: string }>(line: string): T | null {
  try {
    const value = JSON.parse(line) as T;
    return value && typeof value.t === 'string' ? value : null;
  } catch {
    return null;
  }
}
