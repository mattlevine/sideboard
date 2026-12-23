import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GLOBAL_WORKSPACE_ID, type NotificationPrefs, type Thread } from '@sideboard-ai/core';
import { AttentionNotifier, AttentionOpenQueue, composeNotice, noteWanted, noticePlace, noticeText, type DesktopNotice } from './attention-notify';

const T0 = '2026-12-01T00:00:00.000Z';
const T1 = '2026-12-01T00:01:00.000Z';

function chat(id: string, over: Partial<Thread> = {}): Thread {
  return {
    id,
    title: id,
    sourceType: 'branch',
    sourceRef: 'main',
    branchName: `thread/${id}`,
    worktreePath: `/wt/${id}`,
    repoPath: '/repo',
    agent: 'claude',
    status: 'idle',
    queue: [],
    parentThreadId: null,
    prUrl: null,
    prTitle: null,
    prState: null,
    createdAt: T0,
    updatedAt: T1,
    messages: [],
    attachments: [],
    ...over,
  } as Thread;
}

const ON: NotificationPrefs = { needsInput: true, failed: true, finished: true };

describe('which notes notify', () => {
  it('needs input and failed notify unless you are looking at that chat', () => {
    const away = { focused: false, visibleChatId: 'a' };
    const watching = { focused: true, visibleChatId: 'a' };
    const elsewhere = { focused: true, visibleChatId: 'b' };
    for (const kind of ['needs_input', 'failed'] as const) {
      expect(noteWanted({ chatId: 'a', kind }, ON, away)).toBe(true);
      expect(noteWanted({ chatId: 'a', kind }, ON, elsewhere)).toBe(true);
      expect(noteWanted({ chatId: 'a', kind }, ON, watching)).toBe(false);
    }
  });

  it('finished notifies only while Sideboard is in the background', () => {
    expect(noteWanted({ chatId: 'a', kind: 'finished' }, ON, { focused: false, visibleChatId: null })).toBe(true);
    expect(noteWanted({ chatId: 'a', kind: 'finished' }, ON, { focused: true, visibleChatId: 'b' })).toBe(false);
  });

  it('each toggle turns its kind off', () => {
    const away = { focused: false, visibleChatId: null };
    expect(noteWanted({ chatId: 'a', kind: 'needs_input' }, { ...ON, needsInput: false }, away)).toBe(false);
    expect(noteWanted({ chatId: 'a', kind: 'failed' }, { ...ON, failed: false }, away)).toBe(false);
    expect(noteWanted({ chatId: 'a', kind: 'finished' }, { ...ON, finished: false }, away)).toBe(false);
  });
});

describe('what a notification says', () => {
  it('titles a chat by its workspace or orchestrator name, never an internal id', () => {
    expect(noticePlace(chat('a', { title: 'billing: v2 schema' }))).toBe('billing: v2 schema');
    const orch = chat('o', { title: 'Docs cleanup', sourceType: 'orchestration', repoPath: GLOBAL_WORKSPACE_ID });
    expect(noticePlace(orch)).toBe('Docs cleanup');
    expect(noticePlace(orch)).not.toContain('__global__');
  });

  it('the body is the question, the error, or the reply, in one line', () => {
    const asked = chat('a', {
      agentBlock: { source: 'ask_user', reason: 'Asked the user: Which?', at: T1, onScreen: true, questions: [{ question: 'Review #212\nor #215 first?', options: [{ label: '#212' }] }] },
    });
    expect(noticeText(asked, 'needs_input')).toBe('Review #212 or #215 first?');
    expect(noticeText(chat('b', { status: 'error', lastError: 'gh: authentication required\n(run gh auth login)' }), 'failed')).toBe(
      'gh: authentication required (run gh auth login)',
    );
    expect(noticeText(chat('c', { prUrl: 'https://github.com/o/r/pull/1', prState: 'OPEN', prChecksFailed: true }), 'failed')).toBe('CI failing');
    expect(noticeText(chat('d', { messages: [{ role: 'agent', text: 'Tests pass.\nReady.', ts: T1 }] }), 'finished')).toBe('Tests pass. Ready.');
    expect(noticeText(chat('e'), 'finished')).toBe('Finished');
  });

  it('one chat: its name and line, and clicking opens it', () => {
    expect(composeNotice([{ chatId: 'a', kind: 'failed', place: 'Review #215', text: 'gh: auth' }])).toEqual({
      title: 'Review #215',
      body: 'gh: auth',
      chatId: 'a',
    });
  });

  it('a burst is one notification, "3 agents need you", and clicking opens Needs you', () => {
    expect(
      composeNotice([
        { chatId: 'a', kind: 'needs_input', place: 'Review queue', text: 'q' },
        { chatId: 'b', kind: 'failed', place: 'Docs cleanup', text: 'e' },
        { chatId: 'c', kind: 'needs_input', place: 'billing: API', text: 'q' },
        { chatId: 'd', kind: 'finished', place: 'release', text: 'done' },
      ]),
    ).toEqual({ title: '3 agents need you', body: 'Review queue, Docs cleanup, billing: API', chatId: null });
    expect(
      composeNotice([
        { chatId: 'a', kind: 'finished', place: 'one', text: '' },
        { chatId: 'b', kind: 'finished', place: 'two', text: '' },
      ]),
    ).toEqual({ title: '2 agents finished', body: 'one, two', chatId: null });
  });

  it('a chat noted twice in a burst counts once, its urgent note winning', () => {
    expect(
      composeNotice([
        { chatId: 'a', kind: 'finished', place: 'A', text: 'done' },
        { chatId: 'a', kind: 'needs_input', place: 'A', text: 'Which?' },
      ]),
    ).toEqual({ title: 'A', body: 'Which?', chatId: 'a' });
    expect(composeNotice([])).toBeNull();
    // Failing CI and an unmet Done-when arrive together: the one Needs you shows is the one said.
    expect(
      composeNotice([
        { chatId: 'a', kind: 'failed', place: 'A', text: 'CI failed' },
        { chatId: 'a', kind: 'needs_input', place: 'A', text: 'No test covers it.' },
      ]),
    ).toEqual({ title: 'A', body: 'No test covers it.', chatId: 'a' });
  });
});

describe('AttentionNotifier', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('batches a burst into one notification after the delay, and skips what you are watching', () => {
    const shown: DesktopNotice[] = [];
    const threads = new Map([
      ['a', chat('a', { title: 'Review queue', agentBlock: { source: 'plan', reason: 'Plan is ready', at: T1 } })],
      ['b', chat('b', { title: 'Docs cleanup', status: 'error', lastError: 'boom' })],
      ['c', chat('c', { title: 'watched', status: 'error', lastError: 'boom' })],
    ]);
    const notifier = new AttentionNotifier({
      prefs: () => ON,
      focus: () => ({ focused: true, visibleChatId: 'c' }),
      thread: (id) => threads.get(id) ?? null,
      show: (n) => shown.push(n),
      delayMs: 1000,
    });
    notifier.push([{ chatId: 'a', kind: 'needs_input' }]);
    notifier.push([{ chatId: 'b', kind: 'failed' }, { chatId: 'c', kind: 'failed' }, { chatId: 'gone', kind: 'failed' }]);
    expect(shown).toEqual([]);
    vi.advanceTimersByTime(1000);
    expect(shown).toEqual([{ title: '2 agents need you', body: 'Review queue, Docs cleanup', chatId: null }]);
    notifier.push([{ chatId: 'b', kind: 'failed' }]);
    vi.advanceTimersByTime(1000);
    expect(shown[1]).toEqual({ title: 'Docs cleanup', body: 'boom', chatId: 'b' });
    notifier.dispose();
  });

  it('shows nothing when every note is filtered out', () => {
    const show = vi.fn();
    const notifier = new AttentionNotifier({
      prefs: () => ({ needsInput: false, failed: false, finished: false }),
      focus: () => ({ focused: false, visibleChatId: null }),
      thread: () => chat('a'),
      show,
      delayMs: 10,
    });
    notifier.push([{ chatId: 'a', kind: 'needs_input' }, { chatId: 'a', kind: 'finished' }]);
    vi.advanceTimersByTime(50);
    expect(show).not.toHaveBeenCalled();
  });
});

describe('review fixes', () => {
  it('a click waits for the renderer: the destination is kept until it is taken, once', () => {
    const opens = new AttentionOpenQueue();
    expect(opens.take()).toBeNull();
    opens.push({ chatId: 'a' });
    opens.push({ chatId: 'b' });
    expect(opens.take()).toEqual({ chatId: 'b' });
    expect(opens.take()).toBeNull();
    opens.push({ chatId: null });
    expect(opens.take()).toEqual({ chatId: null });
  });

  it('a failure explained by the reply (lastError cleared) notifies with that reply, before and after the store catches up', () => {
    const messages = [
      { role: 'user' as const, text: 'go', ts: T0 },
      { role: 'agent' as const, text: "You've hit your session limit", ts: T1 },
    ];
    expect(noticeText(chat('a', { status: 'error', lastError: null, messages }), 'failed')).toBe("You've hit your session limit");
    expect(noticeText(chat('a', { status: 'running', lastError: null, messages }), 'failed')).toBe("You've hit your session limit");
  });

  it('a crash notifies as failed with its note', () => {
    const crash = chat('c', { status: 'stopped', lastError: 'Process died (agent exited)', stop: { kind: 'crash', reason: 'Process died (agent exited)', at: T1 } });
    expect(noticeText(crash, 'failed')).toBe('Process died (agent exited)');
  });
});
