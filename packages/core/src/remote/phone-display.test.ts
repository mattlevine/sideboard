import { describe, expect, it } from 'vitest';
import {
  canAnswerInline,
  chatUnderWorktreeLabel,
  headerHasWork,
  rowReason,
  rowShowsAsk,
  withPhoneViewport,
} from '../../../../apps/mobile/phone-display.ts';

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

describe('rowShowsAsk', () => {
  it('is true only for a plain ask with choices that nothing else answers first', () => {
    const ask = { questions: [{ options: [{ label: 'A' }] }] };
    expect(rowShowsAsk({ ask })).toBe(true);
    expect(rowShowsAsk({ ask: { questions: [{ options: [] }] } })).toBe(false);
    expect(rowShowsAsk({ ask, permission: { id: 'p' } })).toBe(false);
    expect(rowShowsAsk({ ask, plan: { text: 'Implement' } })).toBe(false);
    expect(rowShowsAsk({})).toBe(false);
  });
});

describe('canAnswerInline', () => {
  it('answers a permission, plan, decision, or an ask with choices in place', () => {
    expect(canAnswerInline({ permission: { id: 'p' } })).toBe(true);
    expect(canAnswerInline({ plan: { text: 'Implement' } })).toBe(true);
    expect(canAnswerInline({ decision: { fields: [{}] } })).toBe(true);
    expect(canAnswerInline({ ask: { questions: [{ options: [{}] }] } })).toBe(true);
    expect(canAnswerInline({ ask: { questions: [{ options: [] }] } })).toBe(false);
    expect(canAnswerInline({})).toBe(false);
  });
});

describe('chatUnderWorktreeLabel', () => {
  const chat = { id: 'c', needsYou: true, blockedReason: 'CI failing' };
  it('drops a reason the workspace label already says', () => {
    expect(chatUnderWorktreeLabel(chat, { label: 'CI failing' }).blockedReason).toBeUndefined();
    expect(chatUnderWorktreeLabel(chat, { label: 'CI failing' }).needsYou).toBe(true);
  });
  it('keeps any other reason, and keeps it with no label (Needs you lists the chat as is)', () => {
    expect(chatUnderWorktreeLabel({ ...chat, blockedReason: 'gh: auth' }, { label: 'CI failing' }).blockedReason).toBe('gh: auth');
    expect(chatUnderWorktreeLabel(chat, { label: 'Pending' }).blockedReason).toBe('CI failing');
    expect(chatUnderWorktreeLabel(chat, undefined).blockedReason).toBe('CI failing');
  });
});
