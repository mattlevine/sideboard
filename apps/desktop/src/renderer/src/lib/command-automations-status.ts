import type { CommandAutomationView, CommandProposal } from '@sideboard-ai/core';
import { ipcSnapshotStore } from './ipc-snapshot-store';

/** Command automations and agent proposals, reloaded whenever main reports a change. */
function follow<T>(load: () => Promise<T[]> | undefined) {
  const list = () => load()?.then((next) => next ?? []);
  return ipcSnapshotStore<T[]>([], list, (apply) =>
    window.sideboard.onSchedulesChanged?.(() => {
      void list()?.then(apply).catch(() => undefined);
    }),
  );
}

const rows = follow<CommandAutomationView>(() => window.sideboard.listCommandAutomations?.());
const proposals = follow<CommandProposal>(() => window.sideboard.listCommandProposals?.());

export const useCommandAutomations = rows.use;
export const useCommandProposals = proposals.use;

export async function reloadCommandAutomations(): Promise<void> {
  const [nextRows, nextProposals] = await Promise.all([
    window.sideboard.listCommandAutomations(),
    window.sideboard.listCommandProposals(),
  ]);
  rows.apply(nextRows);
  proposals.apply(nextProposals);
}
