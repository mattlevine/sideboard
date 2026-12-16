import { describe, expect, it } from 'vitest';
import { needsYouReviewRows } from './needs-you-review-rows.js';

const chat = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  sourceType: 'pr' as const,
  prUrl: `https://github.com/acme/app/pull/${id}`,
  prState: 'OPEN',
  prAuthorLogin: 'sam',
  ...extra,
});

describe('needsYouReviewRows', () => {
  it('drops a requested review whose CI is failing: CI failing wins, so it is not also Ready for review', () => {
    const threads = [chat('1', { prChecksFailed: true })];
    // Listed under Failed already.
    expect(needsYouReviewRows([{ chatId: '1' }], threads, new Set(['1']))).toEqual([]);
    // The agent is working on it (not a Needs you row): still not ready for your review.
    expect(needsYouReviewRows([{ chatId: '1' }], threads, new Set())).toEqual([]);
  });

  it('does not list a chat twice when it already needs input', () => {
    expect(needsYouReviewRows([{ chatId: '2' }], [chat('2')], new Set(['2']))).toEqual([]);
  });

  it('names each row with the shared label: Review, or the state that outranks it', () => {
    const rows = needsYouReviewRows(
      [{ chatId: '3' }, { chatId: '4' }, { url: 'no-chat' } as { chatId?: string }],
      [chat('3'), chat('4', { prMergeable: 'CONFLICTING' })],
      new Set(),
    );
    expect(rows.map((row) => row.label.word)).toEqual(['Review', 'Conflicts', 'Review']);
  });
});
