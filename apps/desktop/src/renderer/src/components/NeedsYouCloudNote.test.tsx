import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { openCloudQuestions } from '../lib/cloud-status';
import { NeedsYouCloudNote, NoteDetails } from './NeedsYouCloudNote';
import { NeedsYouCloudSetup } from './NeedsYouCloudSetup';

const NOTE = { noteId: 'n_1', chatId: 'c1', script: 'game', text: 'Check level 2.', branch: 'fix-game', sha: 'abc1234', at: 0 };
const PREVIEW = { script: 'game', command: 'electron ./game', setup: 'pnpm install', commit: 'abc1234', target: { threadId: 't1', title: 'Level two' }, held: ['.claude/settings.json'], lfs: [] as string[], problem: null, seen: 's' };
const setup = (state: string | null, machine = 'started') => renderToStaticMarkup(createElement(NeedsYouCloudSetup, { workspaceId: 'ws_1', setup: state, machine, onDone: () => {} }));

describe('a note for this Mac (C5)', () => {
  it('shows the Mac’s command, the chat, the commit and what stays out before a tap', () => {
    const html = renderToStaticMarkup(createElement(NoteDetails, { note: NOTE, preview: PREVIEW }));
    for (const part of ['game', 'Check level 2.', 'electron ./game', 'Level two', 'fix-game', 'abc1234', 'pnpm install', '.claude/settings.json', 'not brought into the checkout']) expect(html).toContain(part);
  });

  it('says when files will arrive as LFS pointers, and why a later merge can be refused', () => {
    const html = renderToStaticMarkup(createElement(NoteDetails, { note: NOTE, preview: { ...PREVIEW, lfs: ['art/hero.png'] } }));
    for (const part of ['art/hero.png', 'arrive as pointers', 'git lfs pull', 'merging main there is refused']) expect(html).toContain(part);
    expect(renderToStaticMarkup(createElement(NoteDetails, { note: NOTE, preview: PREVIEW }))).not.toContain('pointers');
  });

  it('cannot run before it knows what it would run, and counts as something that needs you', () => {
    const html = renderToStaticMarkup(createElement(NeedsYouCloudNote, { workspaceId: 'ws_1', note: NOTE, onDone: () => {} }));
    expect(html).toContain('Checking the branch…');
    expect(html).toMatch(/<button[^>]*class="primary"[^>]*disabled=""[^>]*>Run<\/button>/);
    expect(openCloudQuestions([{ asks: {}, waitingNotes: [NOTE] }])).toBe(1);
    expect(openCloudQuestions([{ asks: {}, upgrade: true }])).toBe(1);
  });
});

describe('a cloud workspace’s setup (C5)', () => {
  it('says how it went, and offers to run it again except while it runs', () => {
    expect(setup('setup-timed-out')).toContain('Setup timed out');
    expect(setup('setup-timed-out')).toContain('Run setup again');
    expect(setup('setup-running')).toContain('Setting up');
    expect(setup('setup-running')).not.toContain('Run setup again');
    // The machine stopped under it: the person can still start it over.
    expect(setup('setup-running', 'stopped')).toContain('Run setup again');
    expect(setup(null)).toBe('');
    // Finished: nothing to do, so no line above the composer.
    expect(setup('setup-done')).toBe('');
  });
});
