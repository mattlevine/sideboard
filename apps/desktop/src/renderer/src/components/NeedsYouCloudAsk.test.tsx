import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CloudRow, MacCloudStatus } from '@sideboard-ai/core';
import { NeedsYouCloudAsk } from './NeedsYouCloudAsk';
import { NeedsYouCloudRows } from './NeedsYouCloudRows';

type Ask = CloudRow['asks'][string];

const ask = (content: Ask['content'], header: string, options: string[]): Ask =>
  ({ chatId: 'chat-1', askId: 'q-1', header, options, resolvedBy: null, content }) as Ask;

const draw = (a: Ask) => renderToStaticMarkup(createElement(NeedsYouCloudAsk, { ask: a, busy: false, onAnswer: () => undefined }));

describe('NeedsYouCloudAsk (F2)', () => {
  it('shows every question of a cloud ask with its choices and one Answer button', () => {
    const html = draw(
      ask(
        {
          kind: 'question',
          other: true,
          questions: [
            { question: 'Which fruit?', header: 'Fruit', options: [{ label: 'Apple', description: 'Crisp' }, { label: 'Pear' }] },
            { question: 'Which drinks?', multiSelect: true, options: [{ label: 'Tea' }, { label: 'Water' }] },
          ],
        },
        'Which fruit?',
        [],
      ),
    );
    for (const text of ['Which fruit?', 'Which drinks?', 'Apple', 'Crisp', 'Pear', 'Tea', 'Water', '>Answer<']) expect(html).toContain(text);
  });

  it('shows the command behind a permission prompt, says when some of it is left out, and offers the three answers', () => {
    const html = draw(
      ask(
        { kind: 'permission', tool: 'Bash', title: 'Allow Bash?', detail: 'git push --force', cut: true, session: true },
        'Allow Bash?',
        ['Allow', 'Allow for this session', 'Deny'],
      ),
    );
    expect(html).toContain('<pre class="cloud-ask-detail">git push --force</pre>');
    expect(html).toContain('Not all of it is shown.');
    for (const label of ['>Allow<', '>Allow for this session<', '>Deny<']) expect(html).toContain(label);
  });

  it('shows the plan with Approve, Keep planning and a box for what to change', () => {
    const html = draw(ask({ kind: 'plan', plan: '1. Read the code\n2. Fix it', cut: false }, 'Approve this plan?', ['Approve', 'Keep planning']));
    expect(html).toContain('Read the code');
    expect(html).toContain('>Approve<');
    expect(html).toContain('>Keep planning<');
    expect(html).toContain('What to change (optional)');
  });

  it('keeps a long command or plan scrolling inside the card, so the answers stay reachable', async () => {
    const { readFileSync } = await import('node:fs');
    const css = readFileSync(new URL('../styles/connectors.css', import.meta.url), 'utf8');
    for (const name of ['cloud-ask-detail', 'cloud-ask-plan']) {
      const rule = new RegExp(`\\.${name}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? '';
      expect(rule).toMatch(/max-height/);
      expect(rule).toMatch(/overflow/);
    }
  });

  it('lists only open asks, and says who answered the others', () => {
    const open = ask({ kind: 'permission', tool: 'Bash', title: 'Allow Bash?', detail: 'ls', cut: false, session: false }, 'Allow Bash?', ['Allow', 'Deny']);
    const rows = [
      {
        workspaceId: 'ws-1',
        title: 'Fix login',
        chats: {},
        asks: { 'q-1': open, 'q-2': { ...open, askId: 'q-2', header: 'Old ask', resolvedBy: 'phone' } },
        answered: { 'q-2': 'Answered on your phone at 10:42: Allow' },
      },
    ] as never;
    const status = { view: { kind: 'none' } } as MacCloudStatus;
    const html = renderToStaticMarkup(createElement(NeedsYouCloudRows, { status, rows, refresh: () => undefined }));
    expect(html).toContain('Fix login');
    expect(html).toContain('Allow Bash?');
    expect(html).not.toContain('Old ask');
    expect(html).toContain('Answered on your phone at 10:42: Allow');
  });
});
