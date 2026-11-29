import type { DiscoveredListener } from '../listeners/discover.js';

/** Settings → Advanced repo listeners (person enables; agents cannot). */
export interface ListenersIpc {
  listRepoListeners(): Promise<Array<DiscoveredListener & { enabled: boolean }>>;
  setRepoListenerEnabled(
    repoPath: string,
    id: string,
    enabled: boolean,
  ): Promise<Array<DiscoveredListener & { enabled: boolean }>>;
}
