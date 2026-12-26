import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyThread, writeThread } from '../store/thread-store.js';
import { clearTurnLive, noteTurnLiveEvent } from '../store/turn-live.js';
import { isHostContinuePrompt, listPhoneMessages } from './phone-transcript.js';

describe('listPhoneMessages', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-phone-transcript-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it.each([3990, 8000])('keeps the card context note on a %i character message', (length) => {
    const thread = createEmptyThread({
      title: 'Phone',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/phone',
      worktreePath: join(dataDir, 'wt'),
      repoPath: join(dataDir, 'repo'),
      agent: 'claude',
    });
    const messages = [{ role: 'user' as const, text: 'x'.repeat(length), cardContext: true as const, ts: thread.createdAt }];
    const [row] = listPhoneMessages({ ...thread, messages });
    expect(row!.text.endsWith('\n_App card added context_')).toBe(true);
    expect(row!.text).toContain('x'.repeat(3900));
  });

  it('keeps the in-progress reply ahead of queued prompts', () => {
    const thread = createEmptyThread({
      title: 'Phone',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/phone',
      worktreePath: join(dataDir, 'wt'),
      repoPath: join(dataDir, 'repo'),
      agent: 'claude',
    });
    const saved = {
      ...thread,
      status: 'running' as const,
      messages: [{ role: 'user' as const, text: 'Phone\n\nship it', ts: thread.createdAt }],
      queue: ['follow up'],
    };
    writeThread(saved);
    noteTurnLiveEvent(thread.id, { type: 'stdout', data: 'working on it' });
    const live = listPhoneMessages(saved);
    clearTurnLive(thread.id);
    expect(live.map((row) => row.text)).toEqual(['ship it', 'working on it', 'follow up']);
    expect(live[1]?.streaming).toBe(true);
  });

  it('carries the worktree images a finished tool read, minus ones the reply draws inline', () => {
    const wt = join(dataDir, 'wt');
    const thread = createEmptyThread({
      title: 'Phone',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/phone',
      worktreePath: wt,
      repoPath: join(dataDir, 'repo'),
      agent: 'claude',
    });
    const tool = (id: string, filePath: string, status: 'done' | 'error' = 'done') => ({
      type: 'tool' as const,
      id,
      name: 'Read',
      filePath,
      status,
    });
    const saved = {
      ...thread,
      status: 'idle' as const,
      messages: [
        { role: 'user' as const, text: 'Phone\n\ncheck the UI', ts: thread.createdAt },
        {
          role: 'agent' as const,
          text: 'Looks right. ![b](sideboard://file/.context/cli/b.png)',
          ts: thread.createdAt,
          parts: [
            tool('1', `${wt}/.context/cli/a.png`),
            tool('2', `${wt}/.context/cli/b.png`),
            tool('3', `${wt}/src/App.tsx`),
            tool('4', `${wt}/.context/cli/c.png`, 'error'),
            tool('5', '/tmp/outside.png'),
          ],
        },
        {
          role: 'agent' as const,
          text: '',
          ts: thread.createdAt,
          parts: [tool('6', `${wt}/shots/only.png`)],
        },
      ],
    };
    const rows = listPhoneMessages(saved);
    expect(rows[0]?.images).toBeUndefined();
    expect(rows[1]?.images).toEqual(['.context/cli/a.png']);
    // A reply with only a screenshot still shows on the phone.
    expect(rows[2]).toEqual({ id: `${thread.createdAt}~2`, role: 'agent', text: '', images: ['shots/only.png'] });
  });

  it('omits host crash-continue prompts the desktop transcript hides', () => {
    const thread = createEmptyThread({
      title: 'Phone',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/phone',
      worktreePath: join(dataDir, 'wt'),
      repoPath: join(dataDir, 'repo'),
      agent: 'cursor',
    });
    const crash =
      'The previous agent process ended before it finished. Error:\nCursor run failed (run-1): [unavailable] Error — retry the turn (Sideboard will start a fresh Cursor session).';
    const saved = {
      ...thread,
      status: 'idle' as const,
      messages: [
        { role: 'user' as const, text: 'Phone\n\nship it', ts: thread.createdAt },
        { role: 'agent' as const, text: 'On it.', ts: thread.createdAt },
        { role: 'user' as const, text: crash, origin: 'continue' as const, ts: thread.createdAt },
        { role: 'agent' as const, text: 'Picking up from the cutoff.', ts: thread.createdAt },
      ],
      queue: [
        'Detached job still running: pack.',
        'The previous agent process ended before it finished. Error:\nagain',
        'Phone\n\nreal follow up',
      ],
    };
    expect(isHostContinuePrompt(crash)).toBe(true);
    expect(listPhoneMessages(saved).map((row) => row.text)).toEqual([
      'ship it',
      'On it.',
      'Picking up from the cutoff.',
      'real follow up',
    ]);
  });

  it('keeps an MCP app when the agent row has no visible text', () => {
    const thread = createEmptyThread({
      title: 'Phone',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/phone',
      worktreePath: join(dataDir, 'wt'),
      repoPath: join(dataDir, 'repo'),
      agent: 'claude',
    });
    const saved = {
      ...thread,
      status: 'idle' as const,
      messages: [
        { role: 'user' as const, text: 'Phone\n\nroll', ts: thread.createdAt },
        {
          role: 'agent' as const,
          text: '',
          ts: thread.createdAt,
          parts: [
            {
              type: 'tool' as const,
              id: 'toolu_1',
              name: 'mcp__dice__roll',
              status: 'done' as const,
              result: '{"n":4}',
            },
          ],
        },
      ],
    };
    expect(listPhoneMessages(saved)).toEqual([
      { id: thread.createdAt, role: 'user', text: 'roll' },
      { id: `${thread.createdAt}~1`, role: 'agent', text: '', apps: [{ id: 'toolu_1', tool: 'mcp__dice__roll' }] },
    ]);
  });

  it('gives each row a stable id: its timestamp, the live tail, and queued prompts', () => {
    const thread = createEmptyThread({
      title: 'Phone',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/phone',
      worktreePath: join(dataDir, 'wt'),
      repoPath: join(dataDir, 'repo'),
      agent: 'claude',
    });
    const saved = {
      ...thread,
      status: 'running' as const,
      messages: [
        { role: 'user' as const, text: 'Phone\n\nStatus', ts: '2026-12-14T07:18:30.492Z' },
        { role: 'agent' as const, text: '| PR | State |\n|---|---|\n| #584 | Ready |', ts: '2026-12-14T07:19:06.260Z' },
        { role: 'user' as const, text: 'Phone\n\nMerge', ts: '2026-12-14T14:47:27.258Z' },
      ],
      queue: ['Phone\n\nand deploy'],
    };
    writeThread(saved);
    noteTurnLiveEvent(thread.id, { type: 'stdout', data: 'Merging #584 first.' });
    const rows = listPhoneMessages(saved);
    clearTurnLive(thread.id);
    expect(rows.map((row) => row.id)).toEqual([
      '2026-12-14T07:18:30.492Z',
      '2026-12-14T07:19:06.260Z',
      '2026-12-14T14:47:27.258Z',
      'live',
      'queue-0',
    ]);
    // Dropping the oldest row (the 40-message window sliding) keeps every other id.
    const slid = listPhoneMessages({ ...saved, status: 'idle', queue: [], messages: saved.messages.slice(1) });
    expect(slid.map((row) => row.id)).toEqual(['2026-12-14T07:19:06.260Z', '2026-12-14T14:47:27.258Z']);
  });
});
