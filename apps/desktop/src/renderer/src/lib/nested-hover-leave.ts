/**
 * mouseleave for a hover card that can open another hover card from inside it
 * (tool details from the transcript in a chat or workspace card). That card is
 * portaled, so reaching it leaves this one. Instead of leaving at once, watch
 * the pointer: over no hover card → leave; back on this card or its anchor →
 * stop watching (this card's mouseenter, or the trigger's own hover, takes
 * over); over another hover card → keep waiting.
 *
 * DOM-free so it can be tested; `useNestedHoverLeave` binds it to the document.
 */
export interface NestedHoverLeaveDeps<T> {
  /** The outer card's leave (start its close grace). */
  onLeave: () => void;
  /** Pointer target is on this card or its anchor. */
  isHome: (target: T) => boolean;
  /** Pointer target is inside any hover card. */
  isHoverCard: (target: T) => boolean;
  /** Start watching pointer moves; returns the unsubscribe. */
  watch: (onMove: (target: T) => void) => () => void;
}

export function createNestedHoverLeave<T>(deps: NestedHoverLeaveDeps<T>) {
  let stop: (() => void) | null = null;
  const cancel = () => {
    stop?.();
    stop = null;
  };
  /** The card's mouseleave; `related` is where the pointer went. */
  const leave = (related: T | null) => {
    cancel();
    if (related == null || !deps.isHoverCard(related)) {
      deps.onLeave();
      return;
    }
    stop = deps.watch((target) => {
      if (deps.isHome(target)) {
        cancel();
        return;
      }
      if (deps.isHoverCard(target)) return;
      cancel();
      deps.onLeave();
    });
  };
  return { leave, cancel, watching: () => stop != null };
}
