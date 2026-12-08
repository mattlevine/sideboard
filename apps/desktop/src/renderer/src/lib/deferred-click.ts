/**
 * Tell a single click from the first half of a double-click. Browsers do not
 * expose the OS double-click interval, so this waits DOUBLE_CLICK_MS; a second
 * click (`detail >= 2`) inside that window cancels the pending action.
 */
export const DOUBLE_CLICK_MS = 250;

export interface Timers {
  set: (fn: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
}

const browserTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface DeferredClick {
  /**
   * `detail` is the MouseEvent's click count: 0 = keyboard activation (runs
   * now), 1 = maybe a double-click (runs after the window), 2+ = the second
   * click of a double-click (cancels).
   */
  click: (run: () => void, detail: number) => void;
  cancel: () => void;
}

export function createDeferredClick(delay = DOUBLE_CLICK_MS, timers: Timers = browserTimers): DeferredClick {
  let pending: unknown = null;
  const cancel = () => {
    if (pending !== null) timers.clear(pending);
    pending = null;
  };
  return {
    cancel,
    click(run, detail) {
      cancel();
      if (detail >= 2) return;
      if (detail <= 0) {
        run();
        return;
      }
      pending = timers.set(() => {
        pending = null;
        run();
      }, delay);
    },
  };
}
