import { useEffect, useRef, useSyncExternalStore, type FocusEvent, type MouseEvent } from 'react';
import type { HoverIntent, HoverIntentState, Rect } from './hover-intent';

/** Every hover card root carries this attribute (wheel / blur checks). */
export const HOVER_CARD_ATTR = 'data-hover-card';

export function useHoverIntentState<P>(intent: HoverIntent<P>): HoverIntentState<P> {
  return useSyncExternalStore(intent.subscribe, intent.getState, intent.getState);
}

/**
 * Subscribe to one slice of a shared controller. Every transcript message
 * listens to the tool controller; with a slice (its own payload or null) only
 * the message whose card opens or closes re-renders. `select` must return a
 * value already in the state (no fresh objects) so the snapshot is stable.
 */
export function useHoverIntentSlice<P, T>(intent: HoverIntent<P>, select: (s: HoverIntentState<P>) => T): T {
  const snap = () => select(intent.getState());
  return useSyncExternalStore(intent.subscribe, snap, snap);
}

/** On unmount, close or cancel this owner's card in a shared controller. */
export function useReleaseHoverOnUnmount<P>(intent: HoverIntent<P>, match: (p: P) => boolean): void {
  const matchRef = useRef(match);
  matchRef.current = match;
  useEffect(() => () => intent.release((p) => matchRef.current(p)), [intent]);
}

function insideHoverCard(node: EventTarget | null): boolean {
  return node instanceof Element && Boolean(node.closest(`[${HOVER_CARD_ATTR}]`));
}

/**
 * A wheel scroll slides rows under a still pointer, which fires mouseenter on
 * each. Drop the pending open so scrolling a transcript does not pop cards.
 */
export function useWheelCancelsHover<P>(intent: HoverIntent<P>): void {
  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      if (!insideHoverCard(e.target)) intent.cancelPending();
    };
    window.addEventListener('wheel', onWheel, { capture: true, passive: true });
    return () => window.removeEventListener('wheel', onWheel, { capture: true });
  }, [intent]);
}

export type HoverTriggerProps = {
  onMouseEnter: (e: MouseEvent<HTMLElement>) => void;
  onMouseLeave: () => void;
  onFocus: (e: FocusEvent<HTMLElement>) => void;
  onBlur: (e: FocusEvent<HTMLElement>) => void;
};

/**
 * Pointer hover and keyboard focus (`:focus-visible` only — a mouse click
 * focuses a button too, and that should not double as a hover).
 */
export function hoverTriggerProps<P>(
  intent: HoverIntent<P>,
  key: string,
  payload: (el: HTMLElement) => P,
): HoverTriggerProps {
  return {
    onMouseEnter: (e) => intent.enterTrigger(key, payload(e.currentTarget)),
    onMouseLeave: () => intent.leaveTrigger(key),
    onFocus: (e) => {
      if (e.currentTarget.matches(':focus-visible')) intent.enterTrigger(key, payload(e.currentTarget));
    },
    onBlur: (e) => {
      if (!insideHoverCard(e.relatedTarget)) intent.leaveTrigger(key);
    },
  };
}

export function rectOf(el: Element): Rect {
  const r = el.getBoundingClientRect();
  return { top: r.top, left: r.left, right: r.right, bottom: r.bottom };
}

/** The composer box while it has focus — a hover card must not cover typing. */
export function focusedComposerRect(): Rect | null {
  const active = document.activeElement;
  const box = active?.closest?.('.composer-box');
  return box ? rectOf(box) : null;
}
