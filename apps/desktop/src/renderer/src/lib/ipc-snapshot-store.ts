import { useSyncExternalStore } from 'react';

/**
 * A main-process snapshot the renderer mirrors: loaded once, then replaced on
 * every push. One app-lifetime subscription per store, shared by every view.
 */
export function ipcSnapshotStore<T>(
  initial: T,
  load: () => Promise<T> | undefined,
  onChange: (apply: (next: T) => void) => unknown,
): { use(): T; apply(next: T): void } {
  let current = initial;
  let started = false;
  const listeners = new Set<() => void>();
  const apply = (next: T) => {
    current = next;
    for (const fn of listeners) fn();
  };
  const subscribe = (fn: () => void) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };
  return {
    apply,
    use() {
      if (!started) {
        started = true;
        void load()?.then(apply).catch(() => undefined);
        onChange(apply);
      }
      return useSyncExternalStore(subscribe, () => current);
    },
  };
}
