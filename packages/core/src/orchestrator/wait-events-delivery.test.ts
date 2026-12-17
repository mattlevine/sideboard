import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEmptyThread, readThread, updateThread, writeThread } from '../store/thread-store.js';
import { GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';
import { readOrchestratorSync, recordTurnSyncEvent } from '../store/orchestrator-sync.js';
import { Orchestrator } from './orchestrator.js';
import { buildQueuedWake } from './queued-wake.js';
import { waitForTurnUntilNews, waitForTurnWithEvents } from '../mcp/wait-for-turn.js';
import { handleTurnWait } from '../agent-rpc/handlers.js';
import type { Thread } from '../types/thread.js';

/**
 * A child event is consumed only when a wait result that reaches the caller
 * carries it (`wait-inbox.ts`). From the review of #644: each case lost one.
 */
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'review-wait-events-'));
  vi.stubEnv('SIDEBOARD_APP_DATA', dir);
  writeFileSync(join(dir, 'desktop-host.pid'), `${process.pid}\n`);
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
function thread(title: string, parent?: Thread) {
  const path = join(dir, title);
  mkdirSync(path, { recursive: true });
  const t = createEmptyThread({ title, sourceType: parent ? 'branch' : 'orchestration', sourceRef: 'main', branchName: title,
    worktreePath: path, repoPath: parent ? join(dir, 'repo') : GLOBAL_WORKSPACE_ID, agent: 'claude', parentThreadId: parent?.id, status: 'running' });
  t.messages = [{ role: 'user', text: 'Do the work', ts: new Date(Date.now() - 60000).toISOString() }];
  writeThread(t); return t;
}
function queueFailure(parent: Thread, child: Thread) {
  const eventId = recordTurnSyncEvent({ orchestratorId: parent.id, chatId: child.id, outcome: 'failed', text: 'Runner crashed' });
  const wake = buildQueuedWake(null, [{ childId: child.id, label: child.title!, kind: 'failed', text: 'Runner crashed', at: new Date().toISOString(), eventId }]);
  updateThread(parent.id, { queue: [wake.text], queuedWake: wake });
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

it('a timed-out RPC slice must not consume an event that no response delivers', async () => {
  const parent = thread('parent');
  const a = thread('alpha', parent);
  const b = thread('bravo', parent);
  const orch = new Orchestrator();
  // The handler's default slice: it waits and returns early for news, and takes nothing.
  const slice = (ref: string, timeout: number, caller?: string | null, until?: () => boolean) =>
    waitForTurnUntilNews(orch, ref, timeout, caller, until);
  const ctx = { cwd: dir, threadId: parent.id, notify: () => undefined };
  const reply = await handleTurnWait({ ref: a.id }, ctx, slice, { holdMs: 50 });
  expect(reply.events).toBeUndefined();
  queueFailure(parent, b);
  await sleep(350);
  expect(readThread(parent.id)!.queuedWake, 'No response delivered B, so its wake must remain').toBeTruthy();
  expect(readOrchestratorSync(parent.id).events).toHaveLength(1);
  // The next wait's reply carries it, and only then is it consumed.
  const next = await handleTurnWait({ ref: a.id }, ctx, slice, { holdMs: 2_000 });
  expect(next.events).toEqual([expect.objectContaining({ chatId: b.id, kind: 'failed', summary: 'Runner crashed' })]);
  expect(readThread(parent.id)!.queuedWake ?? null).toBeNull();
  expect(readOrchestratorSync(parent.id).events).toHaveLength(0);
});

it('waiting on a restarted child must preserve the unseen failure of its previous turn', async () => {
  const parent = thread('parent');
  const a = thread('alpha', parent);
  queueFailure(parent, a);
  // A person has restarted A after its failure; its current turn is running.
  updateThread(a.id, { status: 'running' });
  const reply = await waitForTurnWithEvents(new Orchestrator(), a.id, 1000, parent.id);
  expect(reply.stillRunning).toBe(true);
  expect(reply.events, 'Current running fields do not report the previous failed turn').toEqual([
    expect.objectContaining({ chatId: a.id, kind: 'failed', summary: 'Runner crashed' }),
  ]);
});

it('a finished wait result stands in only for that chat’s newest turn end', async () => {
  const parent = thread('parent');
  const a = thread('alpha', parent);
  queueFailure(parent, a); // an earlier turn failed
  const wake = readThread(parent.id)!.queuedWake!;
  const done = buildQueuedWake(wake, [{ childId: a.id, label: 'alpha', kind: 'completed', text: 'Fixed it', at: new Date(Date.now() + 1).toISOString() }]);
  updateThread(parent.id, { queue: [done.text], queuedWake: done });
  updateThread(a.id, { status: 'idle', messages: [...a.messages, { role: 'agent', text: 'Fixed it', ts: new Date().toISOString() }] });
  const reply = await waitForTurnWithEvents(new Orchestrator(), a.id, 1000, parent.id);
  expect(reply.stillRunning).toBe(false);
  expect(reply.events).toEqual([expect.objectContaining({ chatId: a.id, kind: 'failed', summary: 'Runner crashed' })]);
  expect(readThread(parent.id)!.queuedWake ?? null).toBeNull();
});

it('a running Slack parent waiting on A must receive sibling B completion', async () => {
  const { ChildTurnWakes } = await import('./child-turn-wake.js');
  const parent = thread('parent');
  updateThread(parent.id, { sourceRef: 'slack:T1:U1' });
  const a = thread('alpha', parent);
  const b = thread('bravo', parent);
  updateThread(b.id, { status: 'idle', messages: [...b.messages, { role: 'agent', text: 'Done B', ts: new Date().toISOString() }] });
  const send = vi.fn().mockResolvedValue(undefined);
  const wakes = new ChildTurnWakes({
    find: readThread,
    resolveRef: ref => readThread(ref)?.id ?? null,
    isRunning: t => t.id === parent.id,
    turnInFlight: () => false,
    liveParts: () => [{ type: 'tool', id: 'wait', name: 'wait_for_turn', input: { ref: a.id }, status: 'running' }],
    send,
    recordTurn: recordTurnSyncEvent,
    setTimer: fn => setTimeout(fn, 0),
  });
  wakes.turnEnded(b.id, { stopped: false, startedAt: Date.now() - 1000 });
  await sleep(20);
  expect(send, 'A waiting Slack parent needs B as an event, even though idle Slack completion wakes are suppressed').toHaveBeenCalled();
});

describe('a wait whose caller is gone takes nothing (final review of #644)', () => {
  const sliceFor = (orch: Orchestrator) => (ref: string, timeout: number, caller?: string | null, until?: () => boolean) =>
    waitForTurnUntilNews(orch, ref, timeout, caller, until);

  it('an RPC hold whose caller’s turn ended returns early and leaves the news queued', async () => {
    const parent = thread('parent');
    const a = thread('alpha', parent);
    const b = thread('bravo', parent);
    const started = Date.now();
    const pending = handleTurnWait({ ref: a.id }, { cwd: dir, threadId: parent.id, notify: () => undefined }, sliceFor(new Orchestrator()), { holdMs: 20_000 });
    await sleep(50);
    updateThread(parent.id, { status: 'stopped' }); // the caller's turn is over: nobody reads this reply
    queueFailure(parent, b);
    const reply = await pending;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(reply.events).toBeUndefined();
    expect(readThread(parent.id)!.queuedWake, 'B must wait for a turn that reads it').toBeTruthy();
    expect(readOrchestratorSync(parent.id).events).toHaveLength(1);
  });

  it('an RPC hold whose connection closed (a steer) leaves the news queued', async () => {
    const parent = thread('parent');
    const a = thread('alpha', parent);
    const b = thread('bravo', parent);
    const closed = new AbortController();
    const pending = handleTurnWait({ ref: a.id }, { cwd: dir, threadId: parent.id, notify: () => undefined, signal: closed.signal }, sliceFor(new Orchestrator()), { holdMs: 20_000 });
    await sleep(50);
    closed.abort();
    queueFailure(parent, b);
    const reply = await pending;
    expect(reply.events).toBeUndefined();
    expect(readThread(parent.id)!.queuedWake).toBeTruthy();
    expect(readOrchestratorSync(parent.id).events).toHaveLength(1);
  });

  it('an RPC wait knows its caller from params (the hook sends threadId) and delivers to a listening one', async () => {
    const parent = thread('parent');
    const a = thread('alpha', parent);
    const b = thread('bravo', parent);
    queueFailure(parent, b);
    const reply = await handleTurnWait({ ref: a.id, threadId: parent.id }, { cwd: dir, notify: () => undefined }, sliceFor(new Orchestrator()), { holdMs: 2_000 });
    expect(reply.events).toEqual([expect.objectContaining({ chatId: b.id, kind: 'failed' })]);
    expect(readThread(parent.id)!.queuedWake ?? null).toBeNull();
  });

  it('a cancelled MCP wait_for_turn leaves the news queued', async () => {
    const parent = thread('parent');
    const a = thread('alpha', parent);
    const b = thread('bravo', parent);
    queueFailure(parent, b);
    const cancelled = new AbortController();
    cancelled.abort();
    const reply = await waitForTurnWithEvents(new Orchestrator(), a.id, 1_000, parent.id, cancelled.signal);
    expect(reply.events).toBeUndefined();
    expect(readThread(parent.id)!.queuedWake).toBeTruthy();
    expect(readOrchestratorSync(parent.id).events).toHaveLength(1);
  });
});
