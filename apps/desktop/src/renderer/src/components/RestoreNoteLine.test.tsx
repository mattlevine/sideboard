import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RestoreNoteLine } from './RestoreNoteLine';
import { isPlanAwaitingApproval } from '../lib/plan-ready';
import { openUserText } from '../lib/visible-follow-up-queue';

const note = { role: 'agent' as const, origin: 'restore' as const, text: '[restore] Kept this Mac’s versions of files that run by themselves: `.claude/hooks/start.sh`.', ts: '2026-12-26T10:00:00.000Z' };

describe('the restore note', () => {
  it('is a system line, not a message', () => {
    const html = renderToStaticMarkup(createElement(RestoreNoteLine, { text: note.text }));
    expect(html).toContain('role="note"');
    expect(html).toContain('.claude/hooks/start.sh');
    expect(html).not.toContain('[restore]');
  });

  it('is not taken for the agent’s reply', () => {
    expect(openUserText([{ role: 'user', text: 'hello', ts: note.ts }, note])).toBe('hello');
    const plan = { role: 'agent' as const, text: '', ts: note.ts, parts: [{ type: 'tool' as const, id: 't1', name: 'present_plan', status: 'done' as const }] };
    expect(isPlanAwaitingApproval({ planMode: true, status: 'idle', messages: [plan, note] })).toBe(
      isPlanAwaitingApproval({ planMode: true, status: 'idle', messages: [plan] }),
    );
  });
});
