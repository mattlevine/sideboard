import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEmptyThread, readThread, updateThread, writeThread } from '../store/thread-store.js';
import { GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';
import { clearTurnLive, noteTurnLiveEvent } from '../store/turn-live.js';
import { updateAdvancedSettings } from '../store/app-settings.js';
import { readOrchestratorSync, recordTurnSyncEvent } from '../store/orchestrator-sync.js';
import type { MessagePart, Thread } from '../types/thread.js';
import { holdUntilDone } from '../agent-rpc/hold.js';
import { ChildTurnWakes } from './child-turn-wake.js';
import { childHaltNotice } from './child-halt.js';
import { notifyOrchestrator, resetNotifyOrchestratorForTests } from './notify-orchestrator.js';
import { Orchestrator } from './orchestrator.js';
import { takeWaitEvents, waitEventFields, waitInboxReady } from './wait-inbox.js';

/**
 * Child → parent news reaches a parent blocked in a wait inside that wait
 * (`wait-inbox.ts`), never as an interrupt, and never as a turn that repeats
 * what the parent already read.
 */
describe('events delivered into the wait', () => {
  let dataDir: string;
  const liveIds: string[] = [];

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-wait-inbox-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    writeFileSync(join(dataDir, 'desktop-host.pid'), `${process.pid}\n`);
    resetNotifyOrchestratorForTests();
  });

  afterEach(() => {
    for (const id of liveIds.splice(0)) clearTurnLive(id);
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

  function lead(patch: Partial<Thread> = {}): Thread {
    mkdirSync(join(dataDir, 'global'), { recursive: true });
    const t = createEmptyThread({
      title: 'Lead',
      sourceType: 'orchestration',
      sourceRef: 'Coordinate',
      branchName: 'global',
      worktreePath: join(dataDir, 'global'),
      repoPath: GLOBAL_WORKSPACE_ID,
      agent: 'claude',
    });
    t.messages = [{ role: 'user', text: 'Ship the release', ts: new Date(Date.now() - 60_000).toISOString() }];
    Object.assign(t, patch);
    writeThread(t);
    return t;
  }

  function worker(title: string, parentId: string, patch: Partial<Thread> = {}): Thread {
    mkdirSync(join(dataDir, `wt-${title}`), { recursive: true });
    const t = createEmptyThread({
      title,
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: `thread/${title}`,
      worktreePath: join(dataDir, `wt-${title}`),
      repoPath: join(dataDir, 'repo'),
      agent: 'claude',
      parentThreadId: parentId,
      status: 'running',
    });
    t.messages = [{ role: 'user', text: 'Do the task', ts: new Date(Date.now() - 60_000).toISOString() }];
    Object.assign(t, patch);
    writeThread(t);
    return t;
  }

  type Internal = {
    activeTurns: Map<string, { pid: number; kill: () => void; done: Promise<unknown> }>;
    drainQueue: (id: string) => Promise<void>;
    runTurn: (id: string, prompt: string) => Promise<void>;
  };

  /**
   * A desktop host with `parentId`'s turn running here (held drains), and the
   * real wakes over the real store. `realWindow` keeps the 10s coalescing
   * window; otherwise it is cut to 50ms for tests that do not measure it.
   */
  function host(parentId: string, opts: { running?: boolean; realWindow?: boolean } = {}) {
    const orch = new Orchestrator();
    const internal = orch as unknown as Internal;
    internal.drainQueue = vi.fn().mockResolvedValue(undefined);
    const prompts: string[] = [];
    internal.runTurn = vi.fn(async (_id: string, prompt: string) => void prompts.push(prompt));
    const kill = vi.fn();
    const running = new Set<string>();
    if (opts.running !== false) {
      internal.activeTurns.set(parentId, { pid: process.pid, kill, done: new Promise(() => {}) });
      running.add(parentId);
    }
    const live = new Map<string, MessagePart[]>();
    const wakes = new ChildTurnWakes({
      find: (id) => readThread(id),
      resolveRef: (ref) => readThread(ref)?.id ?? null,
      isRunning: (t) => running.has(t.id),
      turnInFlight: () => false,
      liveParts: (id) => live.get(id) ?? [],
      send: (id, prompt, o) => orch.send(id, prompt, o),
      recordTurn: recordTurnSyncEvent,
      ...(opts.realWindow ? {} : { setTimer: (fn: () => void, ms: number) => setTimeout(fn, Math.min(ms, 50)) }),
    });
    return {
      orch,
      internal,
      kill,
      prompts,
      wakes,
      live,
      /** A child's turn settles with `reply` as its last line. */
      finish(id: string, reply: string, status: Thread['status'] = 'idle') {
        const t = readThread(id)!;
        updateThread(id, { status, messages: [...t.messages, { role: 'agent', text: reply, ts: new Date().toISOString() }] });
        wakes.turnEnded(id, { stopped: false, startedAt: Date.now() - 1_000 });
      },
      /** The parent's turn ends with these tool parts; the real drain loop then runs what is queued. */
      async endParentTurn(parts: MessagePart[] = [], text = 'Done for now.') {
        internal.activeTurns.delete(parentId);
        running.delete(parentId);
        const t = readThread(parentId)!;
        updateThread(parentId, {
          status: 'idle',
          messages: [...t.messages, { role: 'agent', text, ts: new Date().toISOString(), parts }],
        });
        await (Orchestrator.prototype as unknown as Internal).drainQueue.call(orch, parentId);
      },
    };
  }

  const waitPart = (ref: string, status: 'running' | 'done', result?: string): MessagePart =>
    ({
      type: 'tool',
      id: `wait-${ref}-${status}`,
      name: 'mcp__sideboard__wait_for_turn',
      status,
      input: { ref },
      ...(result ? { result, updatedAt: Date.now() } : {}),
    }) as MessagePart;

  const getResultPart = (ref: string, result: string): MessagePart =>
    ({ type: 'tool', id: `gtr-${ref}`, name: 'mcp__sideboard__get_turn_result', status: 'done', input: { ref }, result, updatedAt: Date.now() }) as MessagePart;

  it('a parent waiting on A: sibling B finishing returns the wait with B’s event, and no turn is queued after', async () => {
    const parent = lead({ status: 'running' });
    const a = worker('alpha', parent.id);
    const b = worker('bravo', parent.id);
    const h = host(parent.id, { realWindow: true });
    h.live.set(parent.id, [waitPart(a.id, 'running')]);
    const started = Date.now();
    const waiting = h.orch.waitForTurn(a.id, 20_000, { resolveIfStillRunning: true, until: () => waitInboxReady(parent.id) });
    await tick();
    h.finish(b.id, 'PR #7 is ready');
    const returned = await waiting;
    // Not after the 10s coalescing window, and not after the 20s hold: as soon as B settled.
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(returned.id).toBe(a.id);
    expect(returned.status).toBe('running');
    const events = await h.orch.takeWaitEvents(parent.id, { reports: { chatId: a.id, stillRunning: true } });
    expect(events).toEqual([
      expect.objectContaining({ chatId: b.id, title: 'bravo', kind: 'completed', status: 'idle', summary: 'PR #7 is ready' }),
    ]);
    expect(waitEventFields(events).eventsHint).toContain('will not start another turn');
    const after = readThread(parent.id)!;
    expect(after.queue).toEqual([]);
    expect(after.queuedWake ?? null).toBeNull();
    // The next "since your last turn" digest does not repeat it either.
    expect(readOrchestratorSync(parent.id).events.filter((e) => e.chatId === b.id)).toEqual([]);
    await h.endParentTurn([waitPart(a.id, 'done', '{"stillRunning":true}')]);
    expect(h.prompts).toEqual([]);
  });

  it('a parent waiting on A: A finishing is the wait’s own result, and no queued “finished” turn follows', async () => {
    const parent = lead({ status: 'running' });
    const a = worker('alpha', parent.id);
    const h = host(parent.id);
    h.live.set(parent.id, [waitPart(a.id, 'running')]);
    const waiting = h.orch.waitForTurn(a.id, 20_000, { resolveIfStillRunning: true, until: () => waitInboxReady(parent.id) });
    await tick();
    h.finish(a.id, 'Merged #9');
    const returned = await waiting;
    expect(returned.status).toBe('idle');
    await tick(50);
    expect(await h.orch.takeWaitEvents(parent.id, { reports: { chatId: a.id, stillRunning: false } })).toEqual([]);
    expect(readThread(parent.id)!.queue).toEqual([]);
    await h.endParentTurn([waitPart(a.id, 'done', '{"stillRunning":false,"taskState":"completed"}')]);
    expect(h.prompts).toEqual([]);
  });

  it('a wait drops its own child’s turn end even when the parent was between waits when it landed', async () => {
    const parent = lead({ status: 'running' });
    const a = worker('alpha', parent.id);
    const h = host(parent.id);
    // The last wait returned stillRunning; the next has not started yet: the turn end is queued.
    h.live.set(parent.id, [waitPart(a.id, 'done', '{"stillRunning":true}')]);
    h.finish(a.id, 'Merged #9');
    await vi.waitFor(() => expect(readThread(parent.id)!.queue).toHaveLength(1), { timeout: 2_000 });
    expect(waitInboxReady(parent.id)).toBe(true);
    // The next wait_for_turn on A returns A's finish in its own fields, and takes the wake.
    expect(await takeWaitEvents(parent.id, { reports: { chatId: a.id, stillRunning: false } })).toEqual([]);
    expect(readThread(parent.id)!.queue).toEqual([]);
  });

  it('a notice queued while the parent ran get_turn_result on that child is dropped, not run', async () => {
    const parent = lead({ status: 'running' });
    const b = worker('bravo', parent.id);
    const c = worker('charlie', parent.id);
    const h = host(parent.id);
    // A turn end, and a block reported by notify_orchestrator, while the parent is busy (no wait in flight).
    h.finish(b.id, 'Tests green');
    await notifyOrchestrator({ child: c, reason: 'blocked', message: 'Need the staging token', send: (id, p, o) => h.orch.send(id, p, o) });
    await vi.waitFor(() => expect(readThread(parent.id)!.queuedWake?.children).toHaveLength(2), { timeout: 2_000 });
    await tick(5);
    // The parent read both chats afterwards in the same turn.
    await h.endParentTurn([
      getResultPart(b.id, '{"stillRunning":false,"taskState":"completed"}'),
      getResultPart(c.id, '{"stillRunning":true,"taskState":"working","blockedReason":"Need the staging token"}'),
    ]);
    expect(h.prompts).toEqual([]);
    expect(readThread(parent.id)!.queue).toEqual([]);
  });

  it('a read in the parent’s previous turn counts too', async () => {
    const parent = lead({ status: 'running', queue: ['Then tag v2'] });
    const b = worker('bravo', parent.id);
    const h = host(parent.id);
    h.finish(b.id, 'Tests green');
    await vi.waitFor(() => expect(readThread(parent.id)!.queuedWake).toBeTruthy(), { timeout: 2_000 });
    await tick(5);
    // This turn read B; the person's queued message runs next, then the wake.
    const t = readThread(parent.id)!;
    updateThread(parent.id, {
      messages: [
        ...t.messages,
        { role: 'agent', text: 'Checked bravo.', ts: new Date().toISOString(), parts: [getResultPart(b.id, '{"stillRunning":false,"taskState":"completed"}')] },
        { role: 'user', text: 'Then tag v2', ts: new Date().toISOString() },
      ],
    });
    await h.endParentTurn([], 'Tagged v2.');
    expect(h.prompts).toEqual(['Then tag v2']);
  });

  it('three undelivered notices become one turn', async () => {
    const parent = lead({ status: 'running' });
    const a = worker('alpha', parent.id);
    const b = worker('bravo', parent.id, { lastError: 'exit 1' });
    const c = worker('charlie', parent.id);
    const h = host(parent.id);
    h.finish(a.id, 'Opened PR #1');
    h.finish(b.id, '', 'error');
    await notifyOrchestrator({ child: c, reason: 'blocked', message: 'Need creds', send: (id, p, o) => h.orch.send(id, p, o) });
    await vi.waitFor(() => expect(readThread(parent.id)!.queuedWake?.children).toHaveLength(3), { timeout: 2_000 });
    expect(readThread(parent.id)!.queue).toHaveLength(1);
    await h.endParentTurn();
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain('news from 3 chats you own');
    for (const name of ['alpha', 'bravo', 'charlie']) expect(h.prompts[0]).toContain(name);
  });

  it('with Follow-up on steer, a waiting parent is not interrupted: a halt and a block arrive in its wait', async () => {
    updateAdvancedSettings({ followUpBehavior: 'steer' });
    const parent = lead({ status: 'running' });
    liveIds.push(parent.id);
    const a = worker('alpha', parent.id);
    const b = worker('bravo', parent.id, { status: 'error', lastError: 'runner crashed' });
    const c = worker('charlie', parent.id);
    const h = host(parent.id, { realWindow: true });
    noteTurnLiveEvent(parent.id, { type: 'text', text: 'Waiting on alpha.' } as never);
    noteTurnLiveEvent(parent.id, { type: 'tool_use', id: 'w', name: 'mcp__sideboard__wait_for_turn', input: { ref: a.id } });
    h.live.set(parent.id, [waitPart(a.id, 'running')]);
    const waiting = h.orch.waitForTurn(a.id, 20_000, { resolveIfStillRunning: true, until: () => waitInboxReady(parent.id) });
    await h.wakes.childHalted(b, parent.id, childHaltNotice(b, 'error'), { immediate: true });
    await notifyOrchestrator({ child: c, reason: 'blocked', message: 'Need creds', send: (id, p, o) => h.orch.send(id, p, o) });
    await waiting;
    await tick(1_500); // past the old deferred-interrupt retry
    expect(h.kill).not.toHaveBeenCalled();
    expect(readThread(parent.id)!.steerRequest ?? null).toBeNull();
    const events = await h.orch.takeWaitEvents(parent.id, { reports: { chatId: a.id, stillRunning: true } });
    expect(events.map((e) => [e.title, e.kind])).toEqual(
      expect.arrayContaining([
        ['bravo', 'failed'],
        ['charlie', 'blocked'],
      ]),
    );
    expect(readThread(parent.id)!.queue).toEqual([]);
  });

  it('an idle parent is still woken by a halt', async () => {
    const parent = lead({ status: 'idle' });
    const b = worker('bravo', parent.id, { status: 'error', lastError: 'runner crashed' });
    const h = host(parent.id, { running: false });
    const internal = h.internal;
    // The real drain loop for this parent.
    internal.drainQueue = (Orchestrator.prototype as unknown as Internal).drainQueue.bind(h.orch);
    await h.wakes.childHalted(b, parent.id, childHaltNotice(b, 'error'), { immediate: true });
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    expect(h.prompts[0]).toContain('bravo');
    expect(h.prompts[0]).toContain('error before finishing');
  });

  it('an orchestrator run from another app gets its held wake in the wait, then nothing held', async () => {
    const parent = lead({
      status: 'idle',
      externalHost: { label: 'Claude', claimedAt: new Date().toISOString(), lastSeenAt: new Date().toISOString() },
    });
    const c = worker('charlie', parent.id);
    const orch = new Orchestrator();
    await notifyOrchestrator({ child: c, reason: 'blocked', message: 'Need creds', send: (id, p, o) => orch.send(id, p, o) });
    expect(waitInboxReady(parent.id)).toBe(true);
    const events = await orch.takeWaitEvents(parent.id);
    expect(events).toEqual([expect.objectContaining({ chatId: c.id, kind: 'blocked', summary: 'Need creds' })]);
    const after = readThread(parent.id)!;
    expect(after.queue).toEqual([]);
    expect(after.status).not.toBe('queued');
  });

  it('an Agent RPC hold ends when the caller has news, not only when the chat stops running', async () => {
    let calls = 0;
    let news = false;
    const last = await holdUntilDone({
      holdMs: 5_000,
      sliceMs: 1_000,
      // The second slice returns early because news arrived; it takes nothing itself.
      slice: async () => ((news = ++calls === 2), { stillRunning: true }),
      onProgress: () => undefined,
      done: () => news,
    });
    expect(calls).toBe(2);
    expect(last).toEqual({ stillRunning: true });
  });
});
