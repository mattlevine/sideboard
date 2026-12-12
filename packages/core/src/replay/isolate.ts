import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  desktopHostPidPath,
  isDesktopHostAlive,
  thisProcessShouldDrainAgentQueues,
} from '../store/desktop-host.js';
import { isPidAlive } from '../orchestrator/agent-pid.js';
import { appDataDir } from '../store/paths.js';

/** Where a replay's turns ran. Saved in the run file as `host`. */
export interface ReplayHost {
  /** The process that ran every turn (the `sideboard replay run` CLI). */
  pid: number;
  /** The run's own store (`SIDEBOARD_APP_DATA`): chat records, logs, settings. */
  appData: string;
  /** The Sideboard MCP server the agents got (`SIDEBOARD_MCP_ENTRY`); null = Sideboard's own lookup. */
  mcpEntry: string | null;
  /**
   * A desktop app was running on the store this process started with. Without
   * its own store, the replay's turns would have run in that app, with the
   * installed build's prompts.
   */
  desktopWasRunning: boolean;
}

/**
 * Written into every store `isolateReplayStore` makes. `replay rm` deletes only
 * a folder that has it, so a typo'd path, a worktree, or a person's own store
 * is never purged.
 */
export const REPLAY_STORE_MARKER = 'replay-store.json';

interface ReplayStoreMarker {
  /** The `replay run` process; while it is alive the run is still going. */
  pid: number;
  createdAt: string;
}

/** Store files that set what every agent gets: Settings (accounts) and the vault (environment). */
const REPLAY_STORE_SETTINGS = ['settings.json', 'secrets.json'] as const;

export interface ReplayStoreGuard {
  /** Put the settings files back as they were; returns the names that had changed. */
  restore(): string[];
}

function readIfPresent(path: string): Buffer | null {
  return existsSync(path) ? readFileSync(path) : null;
}

/**
 * Snapshot a replay store's settings files. An agent's commands inherit
 * `SIDEBOARD_APP_DATA`, so a test suite at an older base commit can write into
 * the run's store: core's settings tests save an `ANTHROPIC_API_KEY` test value
 * and add an empty Claude account, and every later turn's agent would get them.
 */
export function guardReplayStoreSettings(appData: string): ReplayStoreGuard {
  const snapshot = REPLAY_STORE_SETTINGS.map((name) => {
    const path = join(appData, name);
    return { name, path, before: readIfPresent(path) };
  });
  return {
    restore() {
      const changed: string[] = [];
      for (const { name, path, before } of snapshot) {
        const now = readIfPresent(path);
        // Both absent, or the same bytes.
        if (now === before || (now && before?.equals(now))) continue;
        changed.push(name);
        if (before === null) rmSync(path, { force: true });
        else writeFileSync(path, before, { mode: 0o600 });
      }
      return changed;
    },
  };
}

/** `run-stdio.js` in a built core (`packages/core/dist`), or null when it is not built there. */
export function builtMcpEntry(coreDistDir: string): string | null {
  const entry = join(coreDistDir, 'mcp', 'run-stdio.js');
  return existsSync(entry) ? entry : null;
}

/**
 * Every later store read in this process goes to `appData` (`SIDEBOARD_APP_DATA`).
 * `replay rm` uses it to open a run's store; {@link isolateReplayStore} to start one.
 */
export function useReplayStore(appData: string): string {
  const dir = resolve(appData);
  process.env.SIDEBOARD_APP_DATA = dir;
  return dir;
}

/**
 * Point this process at its own store, so it runs the replay's turns itself.
 *
 * A running desktop app claims `desktop-host.pid` in its store and takes every
 * queued turn there (`thisProcessShouldDrainAgentQueues`). In an empty store
 * nothing has claimed it, so this process spawns the agents with its own core,
 * and the agents' MCP server is `mcpEntry` (this checkout's build) rather than
 * whatever `sideboard` is on PATH. Call it before anything reads the store.
 */
export function isolateReplayStore(opts: { appData: string; mcpEntry: string | null }): ReplayHost {
  const desktopWasRunning = isDesktopHostAlive();
  const appData = useReplayStore(opts.appData);
  mkdirSync(appData, { recursive: true });
  if (opts.mcpEntry) process.env.SIDEBOARD_MCP_ENTRY = opts.mcpEntry;
  if (appDataDir() !== appData || !thisProcessShouldDrainAgentQueues()) {
    throw new Error(
      `Replay store ${appData} is in use by another Sideboard (${desktopHostPidPath()}); use a new folder.`,
    );
  }
  const marker: ReplayStoreMarker = { pid: process.pid, createdAt: new Date().toISOString() };
  writeFileSync(join(appData, REPLAY_STORE_MARKER), `${JSON.stringify(marker)}\n`);
  return { pid: process.pid, appData, mcpEntry: opts.mcpEntry, desktopWasRunning };
}

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** The store Sideboard uses when `SIDEBOARD_APP_DATA` is not set. */
function defaultAppDataDir(): string {
  const override = process.env.SIDEBOARD_APP_DATA;
  delete process.env.SIDEBOARD_APP_DATA;
  try {
    return appDataDir();
  } finally {
    if (override !== undefined) process.env.SIDEBOARD_APP_DATA = override;
  }
}

/**
 * A replay store `replay rm` may delete: the folder exists, it is neither
 * this process's store (call it before any `useReplayStore`) nor Sideboard's
 * default one, and it has the
 * {@link REPLAY_STORE_MARKER} a replay run wrote. Throws otherwise.
 * `running` is true while the run that made it is still alive.
 */
export function openReplayStore(dir: string): { dir: string; pid: number; running: boolean } {
  const path = realPath(dir);
  for (const own of [appDataDir(), defaultAppDataDir()]) {
    if (path === realPath(own)) throw new Error(`${dir} is Sideboard's own store, not a replay store.`);
  }
  let marker: Partial<ReplayStoreMarker>;
  try {
    marker = JSON.parse(readFileSync(join(path, REPLAY_STORE_MARKER), 'utf8')) as Partial<ReplayStoreMarker>;
  } catch {
    throw new Error(`${dir} is not a replay store (no ${REPLAY_STORE_MARKER}); nothing removed.`);
  }
  if (typeof marker.pid !== 'number') throw new Error(`${dir}/${REPLAY_STORE_MARKER} has no run pid.`);
  return { dir: path, pid: marker.pid, running: marker.pid !== process.pid && isPidAlive(marker.pid) };
}
