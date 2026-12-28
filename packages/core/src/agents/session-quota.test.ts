import { describe, expect, it } from 'vitest';
import {
  isSessionQuotaLimit,
  parseSessionQuotaResetAt,
  sessionLimitNotice,
  resolveQuotaFallbackAgent,
} from './session-quota.js';

describe('isSessionQuotaLimit', () => {
  it('matches Claude session limit copy', () => {
    expect(
      isSessionQuotaLimit(
        "You've hit your session limit · resets 7:10pm (America/Los_Angeles)",
      ),
    ).toBe(true);
  });

  it('rejects credits and context overflow', () => {
    expect(isSessionQuotaLimit('Credit balance is too low')).toBe(false);
    expect(isSessionQuotaLimit('Prompt is too long')).toBe(false);
    expect(isSessionQuotaLimit('context window exceeded')).toBe(false);
  });
});

describe('parseSessionQuotaResetAt', () => {
  it('parses absolute reset with timezone', () => {
    // Fixed "now" so the test is stable: before 7:10pm LA on that calendar day.
    const now = new Date('2026-08-09T18:00:00.000Z'); // 11am LA
    const at = parseSessionQuotaResetAt(
      "You've hit your session limit · resets 7:10pm (America/Los_Angeles)",
      now,
    );
    expect(at).not.toBeNull();
    expect(at!.getTime()).toBeGreaterThan(now.getTime());
    // 7:10pm America/Los_Angeles in August is PDT (UTC-7) → 02:10 UTC next calendar day… or 02:10 same UTC day depending.
    // Just assert wall time in zone.
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: 'numeric',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(at!);
    const hour = parts.find((p) => p.type === 'hour')?.value;
    const minute = parts.find((p) => p.type === 'minute')?.value;
    expect(hour).toBe('19');
    expect(minute).toBe('10');
  });

  it('parses relative reset', () => {
    const now = new Date('2026-08-09T12:00:00.000Z');
    const at = parseSessionQuotaResetAt('Usage limit — resets in 2 hours', now);
    expect(at?.getTime()).toBe(now.getTime() + 2 * 60 * 60 * 1000);
  });
});

describe('resolveQuotaFallbackAgent', () => {
  it('skips the limited agent', () => {
    expect(resolveQuotaFallbackAgent('claude', 'cursor')).toBe('cursor');
    expect(resolveQuotaFallbackAgent('cursor', 'cursor')).toBe('codex');
    expect(resolveQuotaFallbackAgent('claude')).toBe('cursor');
  });
});

/** As Codex 0.180 prints it (`codex-rs/protocol/src/error.rs`), curly apostrophe and all. */
const codexLimit = (when: string) =>
  `You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at ${when}.`;

describe('parseSessionQuotaResetAt, Codex “try again at”', () => {
  const now = new Date(2026, 11, 28, 6, 0, 0);

  it('reads a bare time as today, in this computer’s zone', () => {
    expect(isSessionQuotaLimit(codexLimit('8:58 AM'))).toBe(true);
    expect(parseSessionQuotaResetAt(codexLimit('8:58 AM'), now)).toEqual(
      new Date(2026, 11, 28, 8, 58),
    );
    expect(parseSessionQuotaResetAt(codexLimit('10:28 PM'), now)).toEqual(
      new Date(2026, 11, 28, 22, 28),
    );
  });

  it('reads the dated form of a longer window', () => {
    expect(parseSessionQuotaResetAt(codexLimit('Jan 3rd, 2027 8:58 AM'), now)).toEqual(
      new Date(2027, 0, 3, 8, 58),
    );
    expect(
      parseSessionQuotaResetAt('You’ve hit your usage limit. Try again at Dec 31st, 2026 12:05 AM.', now),
    ).toEqual(new Date(2026, 11, 31, 0, 5));
  });

  it('never moves a bare time to tomorrow when its minute has already started', () => {
    const late = new Date(2026, 11, 28, 8, 58, 30);
    expect(parseSessionQuotaResetAt(codexLimit('8:58 AM'), late)).toEqual(
      new Date(late.getTime() + 60_000),
    );
  });

  it('has no time for “try again later”', () => {
    expect(
      parseSessionQuotaResetAt('You’ve hit your usage limit. Try again later.', now),
    ).toBeNull();
  });
});

describe('parseSessionQuotaResetAt, “resets” without minutes or with a date', () => {
  const now = new Date('2026-12-28T12:00:00Z');

  it.each([
    ['resets 7pm (UTC)', '2026-12-28T19:00:00.000Z'],
    ['resets Dec 30, 5pm (UTC)', '2026-12-30T17:00:00.000Z'],
    ['resets Jan 3 at 5:30am (UTC)', '2027-01-03T05:30:00.000Z'],
  ])('%s', (text, at) => {
    expect(parseSessionQuotaResetAt(`You've hit your weekly limit · ${text}`, now)?.toISOString()).toBe(
      at,
    );
  });
});

describe('parseSessionQuotaResetAt, a reset that is about now', () => {
  const at = (now: string) =>
    parseSessionQuotaResetAt(
      "You've hit your session limit · resets 7pm (UTC)",
      new Date(now),
    )?.toISOString();

  it('is today until the time has passed, however close it is', () => {
    expect(at('2026-12-28T18:59:45Z')).toBe('2026-12-28T19:00:00.000Z');
  });

  it('is a minute away while the named minute is still running', () => {
    expect(at('2026-12-28T19:00:20Z')).toBe('2026-12-28T19:01:20.000Z');
  });

  it('is tomorrow once that minute is over', () => {
    expect(at('2026-12-28T19:01:00Z')).toBe('2026-12-29T19:00:00.000Z');
  });
});

describe('parseSessionQuotaResetAt on a daylight-saving day', () => {
  it.each([
    ['Mar 14', '2027-03-14T12:00:00.000Z'], // clocks went forward at 2am: PDT
    ['Nov 7', '2027-11-07T13:00:00.000Z'], // clocks went back at 2am: PST
  ])('keeps 5am Los Angeles at 5am on %s', (day, expected) => {
    const at = parseSessionQuotaResetAt(
      `You've hit your weekly limit · resets ${day}, 5am (America/Los_Angeles)`,
      new Date('2027-03-01T00:00:00Z'),
    );
    expect(at?.toISOString()).toBe(expected);
  });
});

describe('sessionLimitNotice', () => {
  it('finds the limit line in Codex error output', () => {
    const line = codexLimit('8:58 AM');
    expect(
      sessionLimitNotice(`Reading prompt from stdin...\nERROR: ${line}\nsomething after`),
    ).toBe(`ERROR: ${line}`);
  });

  it('accepts Claude’s line', () => {
    const line = "You've hit your session limit · resets 7:10pm (America/Los_Angeles)";
    expect(sessionLimitNotice(line)).toBe(line);
  });

  it('ignores text that only quotes a limit, and other failures', () => {
    expect(
      sessionLimitNotice('The review failed with "You\'ve hit your usage limit" yesterday.'),
    ).toBeNull();
    expect(sessionLimitNotice('Credit balance is too low')).toBeNull();
    expect(sessionLimitNotice('429 Too Many Requests')).toBeNull();
  });
});
