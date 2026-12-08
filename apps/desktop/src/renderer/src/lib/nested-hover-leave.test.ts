import { describe, expect, it } from 'vitest';
import { createNestedHoverLeave } from './nested-hover-leave';

type Spot = 'card' | 'anchor' | 'tool' | 'page';

function setup() {
  let leaves = 0;
  let onMove: ((t: Spot) => void) | null = null;
  const c = createNestedHoverLeave<Spot>({
    onLeave: () => {
      leaves += 1;
    },
    isHome: (t) => t === 'card' || t === 'anchor',
    isHoverCard: (t) => t === 'card' || t === 'tool',
    watch: (fn) => {
      onMove = fn;
      return () => {
        onMove = null;
      };
    },
  });
  return {
    c,
    leaves: () => leaves,
    move: (t: Spot) => onMove?.(t),
    listening: () => onMove != null,
  };
}

describe('createNestedHoverLeave', () => {
  it('leaves at once when the pointer goes to the page', () => {
    const s = setup();
    s.c.leave('page');
    expect(s.leaves()).toBe(1);
    expect(s.listening()).toBe(false);
  });

  it('leaves at once when there is no related target (window edge)', () => {
    const s = setup();
    s.c.leave(null);
    expect(s.leaves()).toBe(1);
  });

  it('waits while the pointer is on the tool details, then leaves once it is on no card', () => {
    const s = setup();
    s.c.leave('tool');
    expect(s.leaves()).toBe(0);
    s.move('tool');
    expect(s.leaves()).toBe(0);
    s.move('page');
    expect(s.leaves()).toBe(1);
    expect(s.listening()).toBe(false);
  });

  it('stops watching without leaving when the pointer comes back to the card', () => {
    const s = setup();
    s.c.leave('tool');
    s.move('card');
    expect(s.leaves()).toBe(0);
    expect(s.listening()).toBe(false);
  });

  it('hands off to the trigger when the pointer reaches the anchor', () => {
    const s = setup();
    s.c.leave('tool');
    s.move('anchor');
    expect(s.leaves()).toBe(0);
    expect(s.c.watching()).toBe(false);
  });

  it('cancel (card mouseenter) drops a pending leave', () => {
    const s = setup();
    s.c.leave('tool');
    s.c.cancel();
    s.move('page');
    expect(s.leaves()).toBe(0);
  });
});
