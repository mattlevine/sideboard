import type { CloudKeyWarning } from '@sideboard-ai/core';
import { ipcSnapshotStore } from './ipc-snapshot-store';

/** Keys of cloud automations that expire within 14 days, reloaded when main reports a change. */
const load = () => window.sideboard.listCloudKeyWarnings?.().then((next) => next ?? []);
const store = ipcSnapshotStore<CloudKeyWarning[]>([], load, (apply) => {
  const refresh = () => void load()?.then(apply).catch(() => undefined);
  window.sideboard.onSchedulesChanged?.(refresh);
  window.sideboard.onCloudChanged?.(refresh);
});

export const useCloudKeyWarnings = store.use;
