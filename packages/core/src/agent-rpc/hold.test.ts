import { describe, expect, it } from 'vitest';
import { LateJobDeltas } from './hold.js';

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('LateJobDeltas', () => {
  it('drops the least recently carried job past its cap', async () => {
    const deltas = new LateJobDeltas(2);
    deltas.keep('a', Promise.resolve({ delta: 'a1' }));
    deltas.keep('b', Promise.resolve({ delta: 'b1' }));
    await flush();
    // Carrying more for `a` makes `b` the oldest.
    deltas.keep('a', Promise.resolve({ delta: 'a2' }));
    deltas.keep('c', Promise.resolve({ delta: 'c1' }));
    await flush();
    expect(deltas.size).toBe(2);
    expect(deltas.merge('b', { delta: 'next' }).delta).toBe('next');
    expect(deltas.merge('a', { delta: 'next' }).delta).toBe('a1\na2\nnext');
    expect(deltas.merge('c', { delta: '' }).delta).toBe('c1');
    expect(deltas.size).toBe(0);
  });

  it('never holds more than the default cap for abandoned jobs', async () => {
    const deltas = new LateJobDeltas();
    for (let i = 0; i < 100; i += 1) deltas.keep(`job-${i}`, Promise.resolve({ delta: `line ${i}` }));
    await flush();
    expect(deltas.size).toBe(32);
    expect(deltas.merge('job-0', { delta: 'x' }).delta).toBe('x');
    expect(deltas.merge('job-99', { delta: 'x' }).delta).toBe('line 99\nx');
  });

  it('carries a late read of one blank line, with its place in the log', async () => {
    const deltas = new LateJobDeltas();
    deltas.keep('a', Promise.resolve({ delta: '', fromLine: 4, toLine: 5 }));
    await flush();
    expect(deltas.merge('a', { delta: 'next', fromLine: 5, toLine: 6 })).toMatchObject({
      delta: '\nnext',
      fromLine: 4,
      toLine: 6,
    });
  });
});
