/**
 * Hover intent for one family of hover cards (chat-reference previews, tool
 * details). One card is open per controller: hovering a sibling trigger while
 * a card is showing switches at once, so a list of rows does not flicker.
 *
 * Pure state + injected timers so the timing is unit-tested without a DOM.
 */

export const HOVER_OPEN_DELAY_MS = 300;
/** Long enough to cross the gap from trigger to card. */
export const HOVER_CLOSE_GRACE_MS = 200;

export interface HoverIntentTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface HoverIntentState<P> {
  key: string | null;
  payload: P | null;
  /** Opened by click: stays until clicked again, Esc, ×, or an outside click. */
  pinned: boolean;
}

export interface HoverIntent<P> {
  getState(): HoverIntentState<P>;
  subscribe(listener: () => void): () => void;
  /** Pointer entered (or keyboard focus reached) a trigger. */
  enterTrigger(key: string, payload: P): void;
  leaveTrigger(key: string): void;
  enterCard(): void;
  leaveCard(): void;
  /** Click: pin this key open, or unpin-and-close when it is already pinned. */
  togglePin(key: string, payload: P): void;
  close(): void;
  /** Drop a pending open (wheel scroll moved rows under a still pointer). */
  cancelPending(): void;
  /**
   * The trigger's owner went away (a message unmounted mid-hover, pinned or
   * not). Close the card and drop a pending open when its payload matches.
   */
  release(match: (payload: P) => boolean): void;
}

const CLOSED = { key: null, payload: null, pinned: false } as const;

const realTimers: HoverIntentTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function createHoverIntent<P>(opts?: {
  openDelayMs?: number;
  closeDelayMs?: number;
  timers?: HoverIntentTimers;
  /**
   * False once a payload's trigger is gone (its anchor left the DOM). A stale
   * card is treated as closed on the next hover or click, so a pin whose row
   * unmounted cannot block every other trigger, and a leftover card cannot
   * make the next hover skip the delay.
   */
  isLive?: (payload: P) => boolean;
}): HoverIntent<P> {
  const openDelay = opts?.openDelayMs ?? HOVER_OPEN_DELAY_MS;
  const closeDelay = opts?.closeDelayMs ?? HOVER_CLOSE_GRACE_MS;
  const timers = opts?.timers ?? realTimers;
  let state: HoverIntentState<P> = CLOSED;
  let openTimer: unknown = null;
  let pendingKey: string | null = null;
  let pendingPayload: P | null = null;
  let closeTimer: unknown = null;
  const listeners = new Set<() => void>();

  function emit(next: HoverIntentState<P>) {
    if (
      next.key === state.key &&
      next.payload === state.payload &&
      next.pinned === state.pinned
    ) {
      return;
    }
    state = next;
    for (const l of listeners) l();
  }

  function clearOpen() {
    if (openTimer != null) timers.clear(openTimer);
    openTimer = null;
    pendingKey = null;
    pendingPayload = null;
  }

  function clearClose() {
    if (closeTimer != null) timers.clear(closeTimer);
    closeTimer = null;
  }

  function scheduleClose() {
    clearClose();
    closeTimer = timers.set(() => {
      closeTimer = null;
      emit(CLOSED);
    }, closeDelay);
  }

  function dropStale() {
    if (state.payload != null && opts?.isLive && !opts.isLive(state.payload)) {
      clearClose();
      emit(CLOSED);
    }
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    enterTrigger(key, payload) {
      dropStale();
      if (state.pinned) {
        if (state.key === key) clearClose();
        return;
      }
      clearClose();
      if (state.key != null) {
        // A card is showing (or in its close grace): switch without the delay.
        clearOpen();
        emit({ key, payload, pinned: false });
        return;
      }
      if (pendingKey === key) return;
      clearOpen();
      pendingKey = key;
      pendingPayload = payload;
      openTimer = timers.set(() => {
        openTimer = null;
        pendingKey = null;
        pendingPayload = null;
        emit({ key, payload, pinned: false });
      }, openDelay);
    },
    leaveTrigger(key) {
      if (pendingKey === key) clearOpen();
      if (state.key === key && !state.pinned) scheduleClose();
    },
    enterCard() {
      clearClose();
    },
    leaveCard() {
      if (state.key != null && !state.pinned) scheduleClose();
    },
    togglePin(key, payload) {
      dropStale();
      clearOpen();
      clearClose();
      if (state.pinned && state.key === key) {
        emit(CLOSED);
        return;
      }
      emit({ key, payload, pinned: true });
    },
    close() {
      clearOpen();
      clearClose();
      emit(CLOSED);
    },
    cancelPending() {
      clearOpen();
    },
    release(match) {
      if (pendingPayload != null && match(pendingPayload)) clearOpen();
      if (state.payload != null && match(state.payload)) {
        clearClose();
        emit(CLOSED);
      }
    },
  };
}

export interface Rect {
  top: number;
  left: number;
  right: number;
  bottom: number;
}

/**
 * Where a hover card goes: next to its anchor, inside the viewport, and never
 * over `avoid` (the composer while it has focus) when the anchor sits above it.
 */
export function placeHoverCard(input: {
  anchor: Rect;
  size: { width: number; height: number };
  viewport: { width: number; height: number };
  prefer: 'below' | 'right';
  avoid?: Rect | null;
  gap?: number;
  pad?: number;
}): { top: number; left: number; maxHeight: number } {
  const { anchor, size, viewport, prefer, avoid } = input;
  const gap = input.gap ?? 6;
  const pad = input.pad ?? 8;
  const minH = 96;
  const topLimit = pad;
  let bottomLimit = viewport.height - pad;
  if (avoid && anchor.top < avoid.top) bottomLimit = Math.min(bottomLimit, avoid.top - gap);
  const width = Math.min(size.width, viewport.width - pad * 2);
  const clampLeft = (left: number) => Math.max(pad, Math.min(left, viewport.width - pad - width));

  if (prefer === 'right') {
    let left = anchor.right + gap;
    if (left + width > viewport.width - pad) left = anchor.left - gap - width;
    const maxHeight = Math.max(minH, bottomLimit - topLimit);
    const height = Math.min(size.height, maxHeight);
    const top = Math.max(topLimit, Math.min(anchor.top - 4, bottomLimit - height));
    return { top, left: clampLeft(left), maxHeight };
  }

  const spaceBelow = bottomLimit - (anchor.bottom + gap);
  const spaceAbove = anchor.top - gap - topLimit;
  const left = clampLeft(anchor.left);
  if (size.height <= spaceBelow || spaceBelow >= spaceAbove) {
    return { top: anchor.bottom + gap, left, maxHeight: Math.max(minH, spaceBelow) };
  }
  const maxHeight = Math.max(minH, spaceAbove);
  const height = Math.min(size.height, maxHeight);
  return { top: Math.max(topLimit, anchor.top - gap - height), left, maxHeight };
}
