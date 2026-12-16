import { describe, expect, it } from 'vitest';
import type { CloudClient } from './cloud-client.js';
import { openCloudCards, openNotices } from './mcp-asks.js';

// The host's notices (budget 80% and reached, caps) reach Needs you (review of #626, 5).
const card = (askId: string, kind: string, fields: Record<string, unknown>, resolvedBy: string | null = null, boot = 'b1') => ({ askId, kind, boot, fields, seq: 1, resolvedBy });

describe('host notices for Needs you', () => {
  it('lists open notices of any boot, and leaves asks to openMcpAsks', () => {
    const client = {
      boot: 'b2',
      state: {
        cards: [
          card('spend-80-1', 'notice', { title: 'Cloud workspaces spent $24.10 of $30.00 this month' }),
          card('spend-100-0', 'notice', { title: 'Monthly spend budget reached' }, 'budget-raised'),
          card('ask-1', 'mcp-write', { tool: 'delete', serverId: 's', workspace: 'w', launch: 'l' }, null, 'b2'),
        ],
      },
    } as unknown as CloudClient;
    expect(openNotices(client)).toEqual([{ askId: 'spend-80-1', title: 'Cloud workspaces spent $24.10 of $30.00 this month' }]);
    const cards = openCloudCards(client);
    expect(cards.notices.map((n) => n.askId)).toEqual(['spend-80-1']);
    expect(cards.asks.map((a) => a.askId)).toEqual(['ask-1']);
    expect(openNotices(null)).toEqual([]);
  });
});
