import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { openCloudQuestions } from '../lib/cloud-status';
import { NeedsYouCloudNote } from './NeedsYouCloudNote';
import { NeedsYouCloudSetup } from './NeedsYouCloudSetup';

const NOTE = { noteId: 'n_1', chatId: 'c1', text: 'Run the game and check level 2.', branch: 'fix-game', sha: 'abc123', at: 0 };
const setup = (state: string | null) => renderToStaticMarkup(createElement(NeedsYouCloudSetup, { workspaceId: 'ws_1', setup: state, onDone: () => {} }));

describe('a note for this Mac (C5)', () => {
  it('shows the words in full with Run and Dismiss, and counts as something that needs you', () => {
    const html = renderToStaticMarkup(createElement(NeedsYouCloudNote, { workspaceId: 'ws_1', note: NOTE, onDone: () => {} }));
    for (const part of [NOTE.text, 'For your Mac', 'fix-game', '>Run<', '>Dismiss<']) expect(html).toContain(part);
    expect(openCloudQuestions([{ asks: {}, waitingNotes: [NOTE] }])).toBe(1);
  });
});

describe('a cloud workspace’s setup (C5)', () => {
  it('says how it went, and offers to run it again except while it runs', () => {
    expect(setup('setup-timed-out')).toContain('Setup timed out');
    expect(setup('setup-timed-out')).toContain('Run setup again');
    expect(setup('setup-running')).toContain('Setting up');
    expect(setup('setup-running')).not.toContain('Run setup again');
    expect(setup(null)).toBe('');
  });
});
