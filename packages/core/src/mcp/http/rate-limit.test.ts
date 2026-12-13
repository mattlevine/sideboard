import { describe, expect, it } from 'vitest';
import { OAUTH_RATE, OAuthRateLimit, TokenBuckets } from './rate-limit.js';

describe('rate limits', () => {
  it('lets a burst through, then refills at the per-minute rate', () => {
    const b = new TokenBuckets(60, 3);
    const t = 1_000_000;
    expect([b.take('k', t), b.take('k', t), b.take('k', t)]).toEqual([0, 0, 0]);
    expect(b.take('k', t)).toBe(1);
    expect(b.take('k', t + 1000)).toBe(0);
  });

  it('holds a bounded number of keys under a spray of sources', () => {
    const b = new TokenBuckets(60, 1, 100);
    for (let i = 0; i < 1000; i += 1) b.take(`src-${i}`, 0);
    expect((b as unknown as { rows: Map<string, unknown> }).rows.size).toBeLessThanOrEqual(100);
  });

  it('limits each address on its own and every request against its origin', () => {
    const limit = new OAuthRateLimit();
    const t = 1_000_000;
    for (let i = 0; i < OAUTH_RATE.perSource.burst; i += 1) expect(limit.take('/register', 'public', '10.0.0.1', t)).toBe(0);
    expect(limit.take('/register', 'public', '10.0.0.1', t)).toBeGreaterThan(0);
    // Another address, and traffic with no address, still pass until the origin's bucket is empty.
    expect(limit.take('/register', 'public', '10.0.0.2', t)).toBe(0);
    let passed = 0;
    while (limit.take('/register', 'public', undefined, t) === 0) passed += 1;
    expect(passed).toBe(OAUTH_RATE.perOrigin.burst - OAUTH_RATE.perSource.burst - 1);
    // Other routes and the loopback origin keep their own budgets.
    expect(limit.take('/token', 'public', undefined, t)).toBe(0);
    expect(limit.take('/register', 'loopback', '127.0.0.1', t)).toBe(0);
  });
});
