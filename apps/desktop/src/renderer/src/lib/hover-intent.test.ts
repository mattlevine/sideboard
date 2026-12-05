import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HOVER_CLOSE_GRACE_MS,
  HOVER_OPEN_DELAY_MS,
  createHoverIntent,
  placeHoverCard,
} from './hover-intent';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('createHoverIntent', () => {
  it('opens only after the hover delay', () => {
    const hover = createHoverIntent<string>();
    hover.enterTrigger('a', 'A');
    vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS - 1);
    expect(hover.getState().key).toBeNull();
    vi.advanceTimersByTime(1);
    expect(hover.getState()).toEqual({ key: 'a', payload: 'A' });
  });

  it('does not open when the pointer leaves before the delay', () => {
    const hover = createHoverIntent<string>();
    hover.enterTrigger('a', 'A');
    vi.advanceTimersByTime(100);
    hover.leaveTrigger('a');
    vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS);
    expect(hover.getState().key).toBeNull();
  });

  it('cancelPending drops a scheduled open (wheel scroll under a still pointer)', () => {
    const hover = createHoverIntent<string>();
    hover.enterTrigger('a', 'A');
    hover.cancelPending();
    vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS * 2);
    expect(hover.getState().key).toBeNull();
  });

  it('stays open while the pointer crosses into the card, then closes after the grace', () => {
    const hover = createHoverIntent<string>();
    hover.enterTrigger('a', 'A');
    vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS);
    hover.leaveTrigger('a');
    vi.advanceTimersByTime(HOVER_CLOSE_GRACE_MS - 50);
    hover.enterCard();
    vi.advanceTimersByTime(HOVER_CLOSE_GRACE_MS * 4);
    expect(hover.getState().key).toBe('a');
    hover.leaveCard();
    vi.advanceTimersByTime(HOVER_CLOSE_GRACE_MS - 1);
    expect(hover.getState().key).toBe('a');
    vi.advanceTimersByTime(1);
    expect(hover.getState().key).toBeNull();
  });

  it('switches instantly to a sibling while one is open (no flicker down a list)', () => {
    const hover = createHoverIntent<string>();
    const seen: Array<string | null> = [];
    hover.subscribe(() => seen.push(hover.getState().key));
    hover.enterTrigger('a', 'A');
    vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS);
    hover.leaveTrigger('a');
    hover.enterTrigger('b', 'B');
    expect(hover.getState().key).toBe('b');
    vi.advanceTimersByTime(HOVER_CLOSE_GRACE_MS * 2);
    expect(hover.getState().key).toBe('b');
    // a → b directly: never a closed frame in between.
    expect(seen).toEqual(['a', 'b']);
  });

  it('close() drops a pending open (a click before the delay opens the chat, not the card)', () => {
    const hover = createHoverIntent<string>();
    hover.enterTrigger('a', 'A');
    hover.close();
    vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS * 2);
    expect(hover.getState().key).toBeNull();
  });

  it('close() (Esc) clears pending and open state', () => {
    const hover = createHoverIntent<string>();
    hover.enterTrigger('a', 'A');
    vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS);
    hover.enterTrigger('b', 'B');
    hover.close();
    vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS * 2);
    expect(hover.getState().key).toBeNull();
  });
});

describe('createHoverIntent — a trigger owner that unmounts', () => {
  type P = { owner: string };

  it('release() closes a card whose owner unmounted, so the next hover waits the delay', () => {
    const hover = createHoverIntent<P>();
    hover.enterTrigger('m1:t1', { owner: 'm1' });
    vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS);
    hover.release((p) => p.owner === 'm1');
    expect(hover.getState().key).toBeNull();
    hover.enterTrigger('m2:t1', { owner: 'm2' });
    // Normal delay, not an instant switch from a leftover card.
    vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS - 1);
    expect(hover.getState().key).toBeNull();
    vi.advanceTimersByTime(1);
    expect(hover.getState().key).toBe('m2:t1');
  });

  it("release() leaves another owner's card alone and drops the owner's pending open", () => {
    const hover = createHoverIntent<P>();
    hover.enterTrigger('m2:t1', { owner: 'm2' });
    vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS);
    hover.release((p) => p.owner === 'm1');
    expect(hover.getState().key).toBe('m2:t1');
    hover.close();
    hover.enterTrigger('m1:t1', { owner: 'm1' });
    hover.release((p) => p.owner === 'm1');
    vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS * 2);
    expect(hover.getState().key).toBeNull();
  });

  it('isLive: a hover-only card left by an unmounted row does not skip the next delay', () => {
    const live = new Set(['m2']);
    const hover = createHoverIntent<P>({ isLive: (p) => live.has(p.owner) });
    live.add('m1');
    hover.enterTrigger('m1:t1', { owner: 'm1' });
    vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS);
    live.delete('m1'); // row unmounted under the pointer: no mouseleave
    hover.enterTrigger('m2:t1', { owner: 'm2' });
    expect(hover.getState().key).toBeNull();
    vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS);
    expect(hover.getState().key).toBe('m2:t1');
  });
});

describe('placeHoverCard', () => {
  const viewport = { width: 1200, height: 800 };
  const size = { width: 360, height: 300 };

  it('opens below a link when there is room and keeps the card on screen', () => {
    const out = placeHoverCard({
      anchor: { top: 100, bottom: 118, left: 1100, right: 1160 },
      size,
      viewport,
      prefer: 'below',
    });
    expect(out.top).toBe(124);
    expect(out.left + size.width).toBeLessThanOrEqual(viewport.width - 8);
  });

  it('flips above a link near the bottom', () => {
    const out = placeHoverCard({
      anchor: { top: 700, bottom: 718, left: 100, right: 160 },
      size,
      viewport,
      prefer: 'below',
    });
    expect(out.top + size.height).toBeLessThanOrEqual(700);
  });

  it('never covers the focused composer below the anchor', () => {
    const composer = { top: 600, bottom: 780, left: 300, right: 1100 };
    const out = placeHoverCard({
      anchor: { top: 450, bottom: 468, left: 400, right: 460 },
      size,
      viewport,
      prefer: 'below',
      avoid: composer,
    });
    const bottom = out.top + Math.min(size.height, out.maxHeight);
    expect(bottom).toBeLessThanOrEqual(composer.top);
  });

  it('sits to the right of a sidebar row and clamps inside the viewport', () => {
    const out = placeHoverCard({
      anchor: { top: 760, bottom: 790, left: 0, right: 280 },
      size,
      viewport,
      prefer: 'right',
    });
    expect(out.left).toBe(286);
    expect(out.top + size.height).toBeLessThanOrEqual(viewport.height - 8);
  });
});
