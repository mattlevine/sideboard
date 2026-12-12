import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  desktopHostPidPath,
  isDesktopHostAlive,
  thisProcessShouldDrainAgentQueues,
} from '../store/desktop-host.js';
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
  return { pid: process.pid, appData, mcpEntry: opts.mcpEntry, desktopWasRunning };
}
