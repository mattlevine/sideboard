import type { DiscoveredListener } from '../listeners/discover.js';

/** One Settings row: discovery fields plus host state the person sees. */
export type RepoListenerSettingsRow = DiscoveredListener & {
  enabled: boolean;
  /** Settled USD of wakes this listener started. */
  spentUsd: number;
  /** Kept lines waiting for the batch window (0 when none or not batched). */
  bufferedCount: number;
};

/** Settings → Advanced repo listeners (person enables; agents cannot). */
export interface ListenersIpc {
  listRepoListeners(): Promise<RepoListenerSettingsRow[]>;
  setRepoListenerEnabled(
    repoPath: string,
    id: string,
    enabled: boolean,
  ): Promise<RepoListenerSettingsRow[]>;
}
