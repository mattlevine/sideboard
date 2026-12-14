import { describe, expect, it, vi } from 'vitest';
import type { ChatPreviewFields, Thread } from '@sideboard-ai/core';
import { createChatPreviewCache } from './chat-preview-cache';
import { chatPreviewModel, relativeAge, resolveChatRef } from './chat-preview-model';

const NOW = Date.parse('2026-12-04T12:00:00.000Z');

function thread(patch: Partial<Thread> = {}): Thread {
  return {
    id: 'abc12345-0000',
    title: 'Fix the login bug',
    sourceType: 'issue',
    branchName: 'matt/fix-login',
    agent: 'claude',
    status: 'idle',
    queue: [],
    prUrl: null,
    prState: null,
    updatedAt: '2026-12-04T11:00:00.000Z',
    messages: [{ role: 'agent', text: 'List preview', ts: '2026-12-04T11:50:00.000Z' }],
    ...patch,
  } as Thread;
}

function fields(patch: Partial<ChatPreviewFields> = {}): ChatPreviewFields {
  return {
    id: 'abc12345-0000',
    reply: '## Done\n\n- shipped',
    replyAt: '2026-12-04T11:50:00.000Z',
    replyClipped: false,
    lastActivityAt: '2026-12-04T11:57:00.000Z',
    ...patch,
  };
}

describe('chatPreviewModel', () => {
  it('maps the idle card: title, agent, branch, PR, reply and last activity', () => {
    const model = chatPreviewModel(
      thread({ prUrl: 'https://github.com/o/r/pull/42', prState: 'OPEN', prIsDraft: true }),
      { fields: fields(), now: NOW },
    );
    expect(model).toMatchObject({
      title: 'Fix the login bug',
      agentLabel: 'Claude',
      status: 'idle',
      branch: 'matt/fix-login',
      pr: { number: '42', label: 'Draft' },
      progress: null,
      blockedReason: null,
      reply: '## Done\n\n- shipped',
      replyLoading: false,
      lastActivityAt: '2026-12-04T11:57:00.000Z',
      lastActivityLabel: '3m ago',
    });
  });

  it('shows the list preview while the hover fetch is in flight', () => {
    const model = chatPreviewModel(thread(), { now: NOW });
    expect(model.reply).toBe('List preview');
    expect(model.replyLoading).toBe(true);
  });

  it('adds live progress for a running chat from the live parts', () => {
    const model = chatPreviewModel(thread({ status: 'running' }), {
      now: NOW,
      liveParts: [
        { type: 'tool', id: 't1', name: 'Bash', status: 'running', description: 'Run tests' },
      ] as never,
    });
    expect(model.progress).toBeTruthy();
    expect(model.progress).not.toBe('Working…');
  });

  it('surfaces blockedReason from the agent block', () => {
    const model = chatPreviewModel(
      thread({
        status: 'idle',
        agentBlock: { reason: 'Which database?', source: 'reported', at: '2026-12-04T11:00:00.000Z' },
      } as Partial<Thread>),
      { now: NOW },
    );
    expect(model.blockedReason).toBe('Which database?');
  });

  it('carries a pending ask_user question, header and all, for the card to render', () => {
    const model = chatPreviewModel(
      thread({
        status: 'idle',
        agentBlock: {
          reason: 'Asked the user: Which `vite` config?',
          source: 'ask_user',
          at: '2026-12-04T11:55:00.000Z',
          onScreen: true,
          questions: [{ question: 'Which `vite` config?', header: ' Pick **one** ', options: [{ label: 'TS' }] }],
        },
      } as Partial<Thread>),
      { now: NOW },
    );
    expect(model.askQuestions).toEqual([{ question: 'Which `vite` config?', header: 'Pick **one**' }]);
    expect(chatPreviewModel(thread(), { now: NOW }).askQuestions).toBeNull();
  });

  it('omits the branch for an orchestration chat', () => {
    expect(chatPreviewModel(thread({ sourceType: 'orchestration' }), { now: NOW }).branch).toBeNull();
  });
});

describe('resolveChatRef', () => {
  const list = [thread(), thread({ id: 'zzz99999', title: 'Other', branchName: 'b2' })];
  it('matches id, id prefix, branch and title', () => {
    expect(resolveChatRef(list, 'abc12345-0000')?.id).toBe('abc12345-0000');
    expect(resolveChatRef(list, 'abc1')?.id).toBe('abc12345-0000');
    expect(resolveChatRef(list, 'b2')?.id).toBe('zzz99999');
    expect(resolveChatRef(list, 'Other')?.id).toBe('zzz99999');
    expect(resolveChatRef(list, 'nope')).toBeNull();
  });
});

describe('relativeAge', () => {
  it('formats minutes, hours and days', () => {
    expect(relativeAge('2026-12-04T11:59:40.000Z', NOW)).toBe('just now');
    expect(relativeAge('2026-12-04T09:00:00.000Z', NOW)).toBe('3h ago');
    expect(relativeAge('2026-12-01T12:00:00.000Z', NOW)).toBe('3d ago');
  });
});

describe('createChatPreviewCache', () => {
  it('dedupes in-flight loads and serves hits within the TTL', async () => {
    let now = 0;
    const fetcher = vi.fn(async () => fields());
    const cache = createChatPreviewCache(fetcher, { ttlMs: 5000, now: () => now });
    await Promise.all([cache.load('a', 'v1'), cache.load('a', 'v1')]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(cache.peek('a', 'v1')).toEqual(fields());
    now = 4000;
    await cache.load('a', 'v1');
    expect(fetcher).toHaveBeenCalledTimes(1);
    now = 6000;
    expect(cache.peek('a', 'v1')).toBeUndefined();
    await cache.load('a', 'v1');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('refetches early when the chat moved (new updatedAt)', async () => {
    const fetcher = vi.fn(async () => fields());
    const cache = createChatPreviewCache(fetcher, { now: () => 0 });
    await cache.load('a', 'v1');
    expect(cache.peek('a', 'v2')).toBeUndefined();
    await cache.load('a', 'v2');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
