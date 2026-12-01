import { describe, expect, it } from 'vitest';
import { headerHasWork, rowReason, withPhoneViewport } from '../../../../apps/mobile/phone-display.ts';

describe('rowReason', () => {
  it('drops the chat title the reason repeats', () => {
    expect(rowReason('Waiting for plan approval: Answer from the phone', 'Answer from the phone')).toBe(
      'Waiting for plan approval',
    );
    expect(rowReason('Which action should the empty Board lead with?', 'Empty state')).toBe(
      'Which action should the empty Board lead with?',
    );
    expect(rowReason(undefined, 'x')).toBe('');
  });
});

describe('headerHasWork', () => {
  const base = { branch: 'b', additions: 0, deletions: 0, unpushed: 0, dirty: false, ready: true };
  it('hides the Create PR row on a fresh workspace', () => {
    expect(headerHasWork(base)).toBe(false);
    expect(headerHasWork({ ...base, dirty: true })).toBe(true);
    expect(headerHasWork({ ...base, unpushed: 2 })).toBe(true);
    expect(headerHasWork({ ...base, prNumber: '12' })).toBe(true);
  });
});

describe('withPhoneViewport', () => {
  it('adds a device-width viewport once', () => {
    const doc = '<!DOCTYPE html><html><head><title>T</title></head><body><header>x</header></body></html>';
    const out = withPhoneViewport(doc);
    expect(out).toContain('<head><meta name="viewport" content="width=device-width, initial-scale=1"><title>');
    expect(withPhoneViewport(out)).toBe(out);
    expect(withPhoneViewport('<html><body><header>x</header></body></html>')).toContain(
      '<html><head><meta name="viewport"',
    );
  });
});
