import { describe, expect, it } from 'vitest';
import { needsYouSettledEmpty, openCloudQuestions } from './cloud-status';

/** S2d review 14: a lone cloud question keeps the board from saying "Nothing needs you". */
describe('Needs you with cloud questions', () => {
  const quiet = { reviewsReady: true, reviewsError: null, rows: 0, reviews: 0, connectorPending: 0, mcpSignIns: 0, cloud: null };
  const row = (resolvedBy: string | null) => ({ asks: { q1: { resolvedBy } } });

  it('is not empty while the only item is an open cloud question', () => {
    expect(openCloudQuestions([row(null)])).toBe(1);
    expect(needsYouSettledEmpty({ ...quiet, cloudRows: [row(null)] })).toBe(false);
  });

  it('is empty when every cloud question was answered (here or on another device)', () => {
    expect(needsYouSettledEmpty({ ...quiet, cloudRows: [row('phone-key')] })).toBe(true);
    expect(needsYouSettledEmpty({ ...quiet, cloudRows: [] })).toBe(true);
  });
});
