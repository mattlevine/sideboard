import { afterEach, describe, expect, it } from 'vitest';
import { startCloudStack, type CloudStack } from '../testing/cloud-stack.js';
import { openCards, raiseCard } from './host-journal-ops.js';
import { monthStart } from './host-pool.js';
import { closeLastMonthNotices } from './pool-cost.js';

// Last month's budget notices close when the month turns (third review of #626, nit 3).
describe('budget notices across a month', () => {
  let stack: CloudStack | null = null;
  afterEach(async () => {
    await stack?.close();
    stack = null;
  });

  it('closes last month’s spend and machine-hour notices, and keeps this month’s and any other notice', async () => {
    stack = await startCloudStack();
    const host = stack.host;
    const now = Date.UTC(2026, 11, 16);
    const thisMonth = monthStart(now);
    const lastMonth = monthStart(Date.UTC(2026, 10, 20));
    for (const askId of [`spend-80-${lastMonth}`, `budget-100-${lastMonth}`, `spend-100-${thisMonth}`, 'cap-max_running-abc', 'archive-w1']) {
      raiseCard(host, { askId, kind: 'notice', fields: { title: askId } });
    }
    closeLastMonthNotices(host, thisMonth);
    expect(Object.values(openCards(host)).filter((c) => c.kind === 'notice').map((c) => c.askId).sort()).toEqual(['archive-w1', 'cap-max_running-abc', `spend-100-${thisMonth}`].sort());
    expect(host.journal.after(0).filter((e) => e.kind === 'ask-resolved').map((e) => e.body.by)).toEqual(['month-ended', 'month-ended']);
  });
});
