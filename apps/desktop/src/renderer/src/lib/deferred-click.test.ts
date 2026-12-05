import { describe, expect, it, vi } from 'vitest';
import { createDeferredClick, DOUBLE_CLICK_MS } from './deferred-click';

describe('createDeferredClick', () => {
  function setup() {
    vi.useFakeTimers();
    const opened: string[] = [];
    const d = createDeferredClick();
    const click = (id: string, detail: number) => d.click(() => opened.push(id), detail);
    return { d, opened, click };
  }

  it('opens a single click after the double-click window', () => {
    const { opened, click } = setup();
    click('a', 1);
    vi.advanceTimersByTime(DOUBLE_CLICK_MS - 1);
    expect(opened).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(opened).toEqual(['a']);
    vi.useRealTimers();
  });

  it('never opens when the click is the first half of a double-click', () => {
    const { opened, click } = setup();
    click('a', 1);
    vi.advanceTimersByTime(120);
    click('a', 2);
    vi.advanceTimersByTime(DOUBLE_CLICK_MS * 4);
    expect(opened).toEqual([]);
    vi.useRealTimers();
  });

  it('opens keyboard activation (detail 0) at once', () => {
    const { opened, click } = setup();
    click('a', 0);
    expect(opened).toEqual(['a']);
    vi.useRealTimers();
  });

  it('a later single click replaces a pending one; cancel drops it', () => {
    const { d, opened, click } = setup();
    click('a', 1);
    click('b', 1);
    vi.advanceTimersByTime(DOUBLE_CLICK_MS);
    expect(opened).toEqual(['b']);
    click('c', 1);
    d.cancel();
    vi.advanceTimersByTime(DOUBLE_CLICK_MS);
    expect(opened).toEqual(['b']);
    vi.useRealTimers();
  });
});
