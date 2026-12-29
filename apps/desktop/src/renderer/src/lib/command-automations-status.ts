import type { CommandAutomationView, CommandProposalView } from '@sideboard-ai/core';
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
const proposals = follow<CommandProposalView>(() => window.sideboard.listCommandProposals?.());

type Restorable = Record<string, 'command' | 'prompt'>;
const loadRestorable = () => window.sideboard.listRestorableAutomations?.().then((next) => next ?? {});
const restorable = ipcSnapshotStore<Restorable>({}, loadRestorable, (apply) =>
  window.sideboard.onSchedulesChanged?.(() => {
    void loadRestorable()?.then(apply).catch(() => undefined);
  }),
);

export const useCommandAutomations = rows.use;
export const useCommandProposals = proposals.use;
export const useRestorable = restorable.use;

export async function reloadCommandAutomations(): Promise<void> {
  const [nextRows, nextProposals, nextRestorable] = await Promise.all([
    window.sideboard.listCommandAutomations(),
    window.sideboard.listCommandProposals(),
    window.sideboard.listRestorableAutomations(),
  ]);
  rows.apply(nextRows);
  proposals.apply(nextProposals);
  restorable.apply(nextRestorable ?? {});
}
