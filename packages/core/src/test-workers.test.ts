import { describe, expect, it } from 'vitest';
import { testWorkers } from '../vitest.config';

describe('testWorkers', () => {
  const workers = (value: string | undefined, cores = 18) =>
    testWorkers(value === undefined ? {} : { SIDEBOARD_TEST_WORKERS: value }, cores);

  it('uses a whole positive SIDEBOARD_TEST_WORKERS', () => {
    expect(workers('4')).toBe(4);
    expect(workers('8')).toBe(8);
  });

  it('falls back to the cap for anything else', () => {
    for (const value of ['50%', '0', 'abc', '', '2.5', '-3', '1e3', undefined]) {
      expect(workers(value), String(value)).toBe(4);
    }
  });

  it('caps at 4, or half the cores on a smaller machine', () => {
    expect(workers(undefined, 18)).toBe(4);
    expect(workers(undefined, 4)).toBe(2);
    expect(workers(undefined, 1)).toBe(1);
  });
});
