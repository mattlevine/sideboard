import { describe, expect, it } from 'vitest';
import type { Thread } from '../types/thread.js';
import { isLeadSlackDm, leadTurnReplyFor } from './lead-inbound.js';

const PROMPT = 'Slack DM\n\nship the fix';
const SENT = '2026-12-12T10:00:00.000Z';

function thread(status: Thread['status'], messages: Array<{ role: string; text: string; ts: string }>): Thread {
  return { status, messages } as unknown as Thread;
}

describe('leadTurnReplyFor', () => {
  it('waits while the DM is still queued behind other work', () => {
    const t = thread('running', [
      { role: 'user', text: 'desktop request', ts: '2026-12-12T09:59:00.000Z' },
      { role: 'agent', text: 'desktop answer', ts: '2026-12-12T10:00:01.000Z' },
    ]);
    expect(leadTurnReplyFor(t, PROMPT, SENT)).toBeNull();
  });

  it('waits while the DM turn is running, and returns only its own text', () => {
    const before = [
      { role: 'user', text: 'desktop request', ts: '2026-12-12T09:59:00.000Z' },
      { role: 'agent', text: 'desktop answer', ts: '2026-12-12T10:00:01.000Z' },
      { role: 'user', text: PROMPT, ts: '2026-12-12T10:00:02.000Z' },
    ];
    expect(leadTurnReplyFor(thread('running', before), PROMPT, SENT)).toBeNull();
    const done = [...before, { role: 'agent', text: 'Shipped.', ts: '2026-12-12T10:00:09.000Z' }];
    expect(leadTurnReplyFor(thread('idle', done), PROMPT, SENT)).toEqual({ text: 'Shipped.', status: 'idle' });
  });

  it('stops at the next request, even while the lead keeps working', () => {
    const t = thread('running', [
      { role: 'user', text: PROMPT, ts: '2026-12-12T10:00:02.000Z' },
      { role: 'agent', text: 'Shipped.', ts: '2026-12-12T10:00:09.000Z' },
      { role: 'user', text: 'desktop: next thing', ts: '2026-12-12T10:00:10.000Z' },
      { role: 'agent', text: 'working on the next thing', ts: '2026-12-12T10:00:11.000Z' },
    ]);
    expect(leadTurnReplyFor(t, PROMPT, SENT)?.text).toBe('Shipped.');
  });

  it('finds a DM joined with another queued prompt, and ignores an older identical DM', () => {
    const t = thread('idle', [
      { role: 'user', text: PROMPT, ts: '2026-12-12T09:00:00.000Z' },
      { role: 'agent', text: 'old answer', ts: '2026-12-12T09:00:05.000Z' },
      { role: 'user', text: `Slack DM\n\nfirst\n\n${PROMPT}`, ts: '2026-12-12T10:00:02.000Z' },
      { role: 'agent', text: 'Both done.', ts: '2026-12-12T10:00:09.000Z' },
    ]);
    expect(leadTurnReplyFor(t, PROMPT, SENT)?.text).toBe('Both done.');
  });

  it('routes DMs to the lead and keeps channel mentions on their coordinator', () => {
    expect(isLeadSlackDm({ kind: 'dm' } as never)).toBe(true);
    expect(isLeadSlackDm({ kind: 'mention' } as never)).toBe(false);
  });
});
