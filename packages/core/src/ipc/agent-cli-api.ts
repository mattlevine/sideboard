import type { CliUpdateId, CliVersionsSnapshot } from '../agents/cli-update.js';

/** Installed vs latest agent CLIs and the outdated notice (main: `cli-update-ipc.ts`). */
export interface AgentCliIpc {
  /** Cached unless `refresh` (a new npm lookup) or `fresh` (re-read `--version`). */
  getAgentCliVersions(opts?: { refresh?: boolean; fresh?: boolean }): Promise<CliVersionsSnapshot>;
  /** Install or update these CLIs one after another, then the new snapshot. */
  updateAgentClis(ids: CliUpdateId[]): Promise<{ snapshot: CliVersionsSnapshot; failed: Array<{ id: CliUpdateId; message: string }> }>;
  /** A lookup or the idle Claude update changed versions. */
  onAgentCliVersions(listener: (snapshot: CliVersionsSnapshot) => void): () => void;
}
