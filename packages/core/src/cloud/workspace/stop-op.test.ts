import { describe, expect, it } from 'vitest';
import { applyStop } from './stop-op.js';
import type { OpContext } from './workspace-ops.js';
import type { Chat, WsReceipt } from './workspace-store.js';

/** What the person's Stop is about (docs/system/self-hosted-cloud.md §26.5): which turn, which messages. */

function stop(p: Record<string, unknown>, state: { running?: { turnId: string; sendOpId?: string }; queue?: string[] }) {
  const saved: WsReceipt[] = [];
  const stopped: boolean[] = [];
  const removed: string[] = [];
  const chat = {
    chatId: 'c',
    queue: (state.queue ?? []).map((id) => ({ opId: id, text: `text ${id}`, at: 0 })),
    turns: state.running ? [{ turnId: state.running.turnId, state: 'running', startedAt: 0, sendOpId: state.running.sendOpId }] : [],
  } as unknown as Chat;
  const ctx = {
    workspaceId: 'w',
    // A message in the queue arrived, so it has its receipt.
    store: { receipt: (id: string) => (state.queue?.includes(id) ? { opId: id } : (saved.find((r) => r.opId === id) ?? null)), putReceipt: (r: WsReceipt) => saved.push(r), upsertChat: () => {} },
    running: new Map(state.running ? [['c', { turnId: state.running.turnId }]] : []),
    asks: { stopped: () => {} },
    chats: { stop: (_c: string, o: { clearQueue: boolean }) => stopped.push(o.clearQueue), unqueue: async (_c: string, texts: string[]) => void removed.push(...texts) },
    now: () => 1,
  } as unknown as OpContext;
  const receipt = (s: WsReceipt['state'], outcome: Record<string, unknown>) => ({ opId: 'stop', fp: 'f', owner: 'o', state: s, outcome, at: 1 });
  const done = applyStop(ctx, chat, 'c', p, receipt);
  return { done, saved, stopped, removed, left: chat.queue.map((q) => q.opId), after: () => done.after?.() };
}

describe('the person’s Stop', () => {
  it('stops the turn that answers a message it names, seen or not', async () => {
    const s = stop({ turnId: '', sends: ['a'] }, { running: { turnId: 't1', sendOpId: 'a' } });
    await s.after();
    expect(s.done.receipt.outcome).toMatchObject({ stopped: 't1' });
    expect(s.stopped).toEqual([false]);
  });

  it('leaves a newer turn alone', () => {
    const s = stop({ turnId: 't1', sends: ['a'] }, { running: { turnId: 't2', sendOpId: 'b' } });
    expect(s.done.receipt.outcome).toEqual({ noop: 'already finished' });
    expect(s.done.after).toBeUndefined();
  });

  it('takes a turn still starting by the message it is for', async () => {
    const s = stop({ turnId: '', sends: ['a'] }, { queue: ['a', 'b'] });
    await s.after();
    expect(s.left).toEqual(['b']);
    expect(s.removed).toEqual(['text a']);
    expect(s.stopped).toEqual([false]);
    expect(s.done.receipt.outcome).toMatchObject({ cancelled: ['a'] });
  });

  it('takes an undelivered message out of the queue, and refuses one that has not arrived', async () => {
    const s = stop({ turnId: '', cancel: ['queued', 'late'] }, { running: { turnId: 't1', sendOpId: 'other' }, queue: ['queued', 'keep'] });
    await s.after();
    expect(s.left).toEqual(['keep']);
    expect(s.saved).toMatchObject([{ opId: 'late', fp: '', state: 'refused', outcome: { reason: 'stopped' } }]);
    expect(s.done.receipt.outcome).toMatchObject({ cancelled: ['late', 'queued'] });
    // The running turn is not the one it is about.
    expect(s.stopped).toEqual([]);
  });
});
