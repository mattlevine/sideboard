import { describe, expect, it } from 'vitest';
import { isListenerExpired, parseListenerExpire } from './expire.js';

describe('parseListenerExpire', () => {
  it('returns ISO for a valid instant', () => {
    expect(parseListenerExpire('2026-12-01T00:00:00.000Z')).toBe('2026-12-01T00:00:00.000Z');
  });

  it('uses the first non-empty line and ignores trailing noise', () => {
    expect(parseListenerExpire('\n  2026-06-15T12:00:00Z  \n# comment\n')).toBe(
      '2026-06-15T12:00:00.000Z',
    );
  });

  it('returns null for empty, blank, or invalid bodies', () => {
    expect(parseListenerExpire(null)).toBeNull();
    expect(parseListenerExpire(undefined)).toBeNull();
    expect(parseListenerExpire('')).toBeNull();
    expect(parseListenerExpire('   \n')).toBeNull();
    expect(parseListenerExpire('not-a-date')).toBeNull();
    expect(parseListenerExpire('tomorrow')).toBeNull();
  });
});

describe('isListenerExpired', () => {
  const now = Date.parse('2026-11-29T22:00:00.000Z');

  it('is false when there is no expire', () => {
    expect(isListenerExpired({ expiresAt: null }, now)).toBe(false);
  });

  it('is false before the until instant', () => {
    expect(isListenerExpired({ expiresAt: '2026-11-29T22:00:01.000Z' }, now)).toBe(false);
  });

  it('is true at and after the until instant', () => {
    expect(isListenerExpired({ expiresAt: '2026-11-29T22:00:00.000Z' }, now)).toBe(true);
    expect(isListenerExpired({ expiresAt: '2026-11-29T21:59:59.000Z' }, now)).toBe(true);
  });
});
