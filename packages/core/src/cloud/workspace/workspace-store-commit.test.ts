import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceStore, type WsReceipt } from './workspace-store.js';

/** Fail the rename that puts a named file in place, as a full disk or a crash between writes would. */
const failOn = vi.hoisted(() => ({ names: [] as string[], interruptRepair: false }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const events = (p: unknown) => /events-[^/]*\.jsonl$/.test(String(p));
  return {
    ...fs,
    renameSync: (from: string, to: string) => {
      if (failOn.names.some((n) => String(to).endsWith(n))) throw new Error('ENOSPC: no space left on device');
      return fs.renameSync(from, to);
    },
    // A crash in the middle of the tail repair: a rewrite has truncated the file and dies before writing it back;
    // a truncate in place dies before it takes effect.
    writeFileSync: (path: Parameters<typeof fs.writeFileSync>[0], ...rest: unknown[]) => {
      if (failOn.interruptRepair && events(path)) {
        fs.writeFileSync(path, '');
        throw new Error('killed during the repair');
      }
      return (fs.writeFileSync as (...a: unknown[]) => void)(path, ...rest);
    },
    truncateSync: (path: Parameters<typeof fs.truncateSync>[0], len?: number) => {
      if (failOn.interruptRepair && events(path)) throw new Error('killed during the repair');
      return fs.truncateSync(path, len);
    },
  };
});

/**
 * S2d review, finding 10 (§18.4): a transition's event, its ask state and its
 * receipt are one commit. A failure part-way through leaves all of it or none
 * of it after the next start, never an answered ask without its receipt.
 */
describe('a workspace commit is atomic (S2d review 10)', () => {
  let dir = '';
  afterEach(() => {
    failOn.names = [];
    failOn.interruptRepair = false;
    rmSync(dir, { recursive: true, force: true });
  });

  it('an answer whose write fails part-way is whole after the restart: event, answered ask and receipt together', () => {
    dir = mkdtempSync(join(tmpdir(), 'ws-commit-'));
    const ws = 'ws_abcdefgh12';
    const store = new WorkspaceStore(dir, ws);
    const ask = { askId: 'q1', chatId: 'c', header: 'Ship?', options: ['yes', 'no'], state: 'open' as const, at: 1 };
    store.commit(() => {
      store.upsertChat({ chatId: 'c', title: 't', state: 'open', owner: null, turns: [], queue: [], createdAt: 1 });
      store.putAsk(ask);
      return { events: [['ask', { chatId: 'c', askId: 'q1' }]] };
    });
    const receipt: WsReceipt = { opId: 'op-answer', fp: 'fp', owner: `workspace:${ws}`, state: 'applied', outcome: { askId: 'q1', answer: 'yes' }, at: Date.now() };
    // The second durable write of the commit fails (state.json now; receipts.json before the fix).
    failOn.names = ['state.json', 'receipts.json'];
    expect(() =>
      store.commit(() => {
        store.putAsk({ ...ask, state: 'answered', answer: 'yes', by: 'phone', answeredAt: 2 });
        return { events: [['ask-resolved', { chatId: 'c', askId: 'q1', by: 'phone', answer: 'yes' }]], receipt };
      }),
    ).toThrow(/ENOSPC/);
    failOn.names = [];
    const after = new WorkspaceStore(dir, ws);
    const answered = after.ask('q1')?.state === 'answered';
    const hasReceipt = after.receipt('op-answer') !== null;
    const hasEvent = after.eventsAfter(store.wgen, 0).some((e) => e.kind === 'ask-resolved');
    expect({ answered, hasReceipt, hasEvent }).toEqual({ answered: true, hasReceipt: true, hasEvent: true });
    // Applied once: the event is not duplicated by the recovery.
    expect(after.eventsAfter(store.wgen, 0).filter((e) => e.kind === 'ask-resolved')).toHaveLength(1);
  });

  it('a failure before the commit record is in place leaves none of the transition', () => {
    dir = mkdtempSync(join(tmpdir(), 'ws-commit-'));
    const ws = 'ws_abcdefgh12';
    const store = new WorkspaceStore(dir, ws);
    failOn.names = ['commit.wal'];
    expect(() => store.commit(() => ({ events: [['row', { title: 'x' }]], receipt: { opId: 'op1', fp: 'f', owner: 'o', state: 'applied', at: Date.now() } }))).toThrow(/ENOSPC/);
    failOn.names = [];
    const after = new WorkspaceStore(dir, ws);
    expect(after.receipt('op1')).toBeNull();
    expect(after.eventsAfter(store.wgen, 0)).toEqual([]);
  });
  it('follow-up 10. an event append torn by the crash is cut and re-applied from the record, never a SyntaxError', () => {
    dir = mkdtempSync(join(tmpdir(), 'ws-commit-'));
    const ws = 'ws_abcdefgh12';
    const store = new WorkspaceStore(dir, ws);
    store.commit(() => ({ events: [['row', { title: 'first' }]] }));
    // The commit record is in place; the crash comes after the event append started.
    failOn.names = ['state.json'];
    expect(() => store.commit(() => ({ events: [['row', { title: 'second, torn' }]], receipt: { opId: 'op2', fp: 'f', owner: `workspace:${ws}`, state: 'applied', at: Date.now() } }))).toThrow(/ENOSPC/);
    failOn.names = [];
    const events = join(dir, `events-${store.wgen}.jsonl`);
    const text = readFileSync(events, 'utf8');
    writeFileSync(events, text.slice(0, text.length - 12)); // the last line loses its end and its newline
    expect(existsSync(join(dir, 'commit.wal'))).toBe(true);
    const after = new WorkspaceStore(dir, ws);
    const titles = after.eventsAfter(store.wgen, 0).map((e) => e.body.title);
    expect(titles).toEqual(['first', 'second, torn']);
    expect(after.receipt('op2')).not.toBeNull();
  });
  it('third pass 1. a tail repair interrupted part-way loses no committed event: the next start repairs it', () => {
    dir = mkdtempSync(join(tmpdir(), 'ws-commit-'));
    const ws = 'ws_abcdefgh12';
    const store = new WorkspaceStore(dir, ws);
    store.commit(() => ({ events: [['row', { title: 'first' }]] }));
    failOn.names = ['state.json'];
    expect(() => store.commit(() => ({ events: [['row', { title: 'second, torn' }]] }))).toThrow(/ENOSPC/);
    failOn.names = [];
    const events = join(dir, `events-${store.wgen}.jsonl`);
    const text = readFileSync(events, 'utf8');
    writeFileSync(events, text.slice(0, text.length - 12));
    // The process dies in the middle of the repair at the next start.
    failOn.interruptRepair = true;
    expect(() => new WorkspaceStore(dir, ws)).toThrow(/killed during the repair/);
    failOn.interruptRepair = false;
    const after = new WorkspaceStore(dir, ws);
    expect(after.eventsAfter(store.wgen, 0).map((e) => e.body.title)).toEqual(['first', 'second, torn']);
  });
});
