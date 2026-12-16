import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEmptyThread, readThread, updateThread, writeThread } from '../store/thread-store.js';
import { GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';
import { clearTurnLive, noteTurnLiveEvent } from '../store/turn-live.js';
import { updateDefaultsSettings } from '../store/app-settings.js';
import { recordTurnSyncEvent } from '../store/orchestrator-sync.js';
import type { Thread } from '../types/thread.js';
import { clearAgentBlock, stampAskUserBlock } from './agent-block.js';
import { ChildTurnWakes } from './child-turn-wake.js';
import { notifyOrchestrator, resetNotifyOrchestratorForTests } from './notify-orchestrator.js';
import { Orchestrator } from './orchestrator.js';
import { peekOrchestratorTurnInbox } from './sync-digest.js';
import { pruneWakeForDigest, WAKE_STEER_RETRY_MS } from './wake-drain.js';

/**
 * Regressions from the review of the coalesced wake (#612), each through the
 * real path: the real store, `notifyOrchestrator` after `stampAskUserBlock`
 * (what ask_user's `onAsked` runs), `ChildTurnWakes` with the real turn-event
 * sidecar, the real digest, `drainQueue`, `stop`, and startup `reconcile`.
 */
describe('coalesced wake regressions', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-wake-regress-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    resetNotifyOrchestratorForTests();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const asDesktopHost = () => writeFileSync(join(dataDir, 'desktop-host.pid'), `${process.pid}\n`);
  const asMcpProcess = () => writeFileSync(join(dataDir, 'desktop-host.pid'), `${process.ppid}\n`);
  const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
  /** A pid no process has (macOS and Linux cap well below this). */
  const DEAD_PID = 4_000_000;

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
    t.messages = [{ role: 'user', text: 'Ship the release', ts: '2026-12-15T09:00:00.000Z' }];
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
    });
    t.messages = [{ role: 'user', text: 'Do the task', ts: '2026-12-15T09:00:00.000Z' }];
    Object.assign(t, patch);
    writeThread(t);
    return t;
  }

  type Internal = {
    activeTurns: Map<string, { pid: number; kill: () => void; done: Promise<unknown> }>;
    drainQueue: (id: string) => Promise<void>;
    runTurn: (id: string, prompt: string) => Promise<void>;
    runningCount: number;
  };
  const internalOf = (orch: Orchestrator) => orch as unknown as Internal;
  const realDrain = (orch: Orchestrator, id: string) =>
    (Orchestrator.prototype as unknown as Internal).drainQueue.call(orch, id);

  /** A desktop orchestrator whose own drains are held, with `parentId`'s turn running here. */
  function busyHost(parentId: string) {
    const orch = new Orchestrator();
    const internal = internalOf(orch);
    const drains = vi.fn().mockResolvedValue(undefined);
    internal.drainQueue = drains;
    const kill = vi.fn();
    internal.activeTurns.set(parentId, { pid: process.pid, kill, done: new Promise(() => {}) });
    const prompts: string[] = [];
    internal.runTurn = vi.fn(async (_id: string, prompt: string) => {
      prompts.push(prompt);
    });
    return { orch, internal, drains, kill, prompts };
  }

  const send = (orch: Orchestrator) => (id: string, p: string, o: Parameters<Orchestrator['send']>[2]) => orch.send(id, p, o);

  /** What ask_user's onAsked runs in the worker's MCP server. */
  async function askUser(orch: Orchestrator, child: Thread, questions: Array<{ question: string; forPerson?: boolean }>) {
    const asked = questions.map((q) => ({ ...q, options: [{ label: 'Yes' }, { label: 'No' }] }));
    const message = stampAskUserBlock(() => child, asked);
    return notifyOrchestrator({ child, reason: 'input-required', message, send: send(orch) });
  }

  /** ChildTurnWakes on the real store and sidecar, real clock, manual window. */
  function turnWakes(orch: Orchestrator, running: (id: string) => boolean) {
    const timers: Array<() => void> = [];
    const wakes = new ChildTurnWakes({
      find: (id) => readThread(id),
      resolveRef: (ref) => readThread(ref)?.id ?? null,
      isRunning: (t) => running(t.id),
      turnInFlight: () => false,
      liveParts: () => [],
      send: (id, prompt, opts) => orch.send(id, prompt, opts),
      haltFollowUp: () => 'steer',
      recordTurn: recordTurnSyncEvent,
      setTimer: (fn) => (timers.push(fn), fn),
      clearTimer: () => undefined,
    });
    return {
      async turn(id: string, reply: string) {
        await tick(5);
        const t = readThread(id)!;
        updateThread(id, { status: 'idle', messages: [...t.messages, { role: 'agent', text: reply, ts: new Date().toISOString() }] });
        wakes.turnEnded(id, { stopped: false, startedAt: Date.now() - 1_000 });
      },
      async closeWindow() {
        for (const fn of timers.splice(0)) fn();
        await tick(50);
      },
    };
  }

  /** A real orchestrator turn start: build its digest, deliver it, prune the queued wake by what it carried. */
  async function digestTurn(parentId: string) {
    let delivered: ReadonlySet<string> = new Set();
    const inbox = peekOrchestratorTurnInbox(readThread(parentId)!, (d) => (delivered = d));
    inbox?.deliver();
    await pruneWakeForDigest(parentId, delivered, () => undefined);
    return inbox?.block ?? '';
  }

  it('1. a question asked mid-turn survives until its wake runs, and goes once answered', async () => {
    asDesktopHost();
    const parent = lead({ status: 'running' });
    // The child is mid-turn (working) when ask_user wakes its orchestrator.
    const child = worker('panel', parent.id, { status: 'running' });
    const host = busyHost(parent.id);
    await askUser(host.orch, child, [{ question: 'Ship to prod?' }]);
    host.internal.activeTurns.delete(parent.id);
    updateThread(parent.id, { status: 'idle' });
    await realDrain(host.orch, parent.id);
    expect(host.prompts).toHaveLength(1);
    expect(host.prompts[0]).toContain('Ship to prod?');

    // Asked again, then answered before the wake runs: no turn for a stale question.
    resetNotifyOrchestratorForTests();
    host.internal.activeTurns.set(parent.id, { pid: 1, kill: vi.fn(), done: new Promise(() => {}) });
    await askUser(host.orch, child, [{ question: 'Which region?' }]);
    clearAgentBlock(child.id); // the person's answer starts the child's next turn
    host.internal.activeTurns.delete(parent.id);
    await realDrain(host.orch, parent.id);
    expect(host.prompts).toHaveLength(1);
  });

  describe('2. a deferred interrupt is bound to its wake', () => {
    afterEach(() => clearTurnLive(parentIdForLive));
    let parentIdForLive = '';

    it('Stop cancels it: a stopped parent is not resumed', async () => {
      asDesktopHost();
      const parent = lead({ status: 'running' });
      parentIdForLive = parent.id;
      const child = worker('panel', parent.id);
      const host = busyHost(parent.id);
      noteTurnLiveEvent(parent.id, { type: 'tool_use', id: 'push', name: 'Bash', input: { command: 'git push' } });
      await notifyOrchestrator({ child, reason: 'blocked', message: 'Need creds', send: send(host.orch) });
      expect(readThread(parent.id)!.steerRequest?.wakeId).toBe(readThread(parent.id)!.queuedWake?.id);
      host.drains.mockClear();
      host.orch.stop(parent.id, { clearQueue: false, notifyParent: false });
      host.internal.activeTurns.delete(parent.id); // the killed turn unwinds
      noteTurnLiveEvent(parent.id, { type: 'tool_result', id: 'push', content: 'ok' });
      await tick(WAKE_STEER_RETRY_MS + 500);
      expect(host.drains).not.toHaveBeenCalled();
      expect(readThread(parent.id)!.status).toBe('stopped');
      expect(readThread(parent.id)!.steerRequest?.claimedAt).toBeTruthy();
    });

    for (const how of ['removed', 'edited'] as const) {
      it(`a wake the person ${how} never interrupts the turn for something else`, async () => {
        asDesktopHost();
        const parent = lead({ status: 'running', queue: ['Then tag v2'] });
        parentIdForLive = parent.id;
        const child = worker('panel', parent.id);
        const host = busyHost(parent.id);
        noteTurnLiveEvent(parent.id, { type: 'tool_use', id: 'push', name: 'Bash', input: { command: 'git push' } });
        await notifyOrchestrator({ child, reason: 'blocked', message: 'Need creds', send: send(host.orch) });
        expect(readThread(parent.id)!.queue[0]).toContain('Need creds');
        if (how === 'removed') await host.orch.removeQueuedMessage(parent.id, 0);
        else await host.orch.editQueuedMessage(parent.id, 0, 'Ignore the creds note');
        // The push ends and an unrelated deploy runs; reconcile and the retry both look.
        noteTurnLiveEvent(parent.id, { type: 'tool_result', id: 'push', content: 'ok' });
        noteTurnLiveEvent(parent.id, { type: 'tool_use', id: 'deploy', name: 'Bash', input: { command: 'fly deploy' } });
        host.orch.adoptPersistedQueues();
        await tick(WAKE_STEER_RETRY_MS + 500);
        expect(host.kill).not.toHaveBeenCalled();
        expect(readThread(parent.id)!.queuedWake ?? null).toBeNull();
      });
    }
  });

  it('2c. a child that reports after Stop does not restart the stopped parent', async () => {
    asDesktopHost();
    const parent = lead({ status: 'running' });
    const child = worker('panel', parent.id);
    const host = busyHost(parent.id);
    const tw = turnWakes(host.orch, (id) => id === parent.id);
    host.orch.stop(parent.id, { clearQueue: false, notifyParent: false }); // the Stop button
    host.internal.activeTurns.delete(parent.id);
    host.drains.mockClear();
    await tw.turn(child.id, 'Finished after the Stop');
    await tw.closeWindow();
    await notifyOrchestrator({ child, reason: 'blocked', message: 'Need creds', send: send(host.orch) });
    host.orch.adoptPersistedQueues(); // what the desktop's store watcher runs
    await tick(WAKE_STEER_RETRY_MS + 300);
    const after = readThread(parent.id)!;
    expect(after.status).toBe('stopped');
    expect(after.queue).toHaveLength(1); // kept for the person's next message
    expect(after.queue[0]).toContain('Need creds');
    expect(host.drains).not.toHaveBeenCalled();
    expect(host.kill).toHaveBeenCalledTimes(1); // only the Stop itself
  });

  it('3. two chat queues never pass maxConcurrent while a drain awaits', async () => {
    asDesktopHost();
    const orch = new Orchestrator({ maxConcurrent: 1 });
    const internal = internalOf(orch);
    const a = worker('alpha', lead().id, { status: 'queued', queue: ['go'] });
    const b = worker('bravo', lead().id, { status: 'queued', queue: ['go'] });
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    internal.runTurn = vi.fn(async (id: string) => {
      internal.runningCount += 1; // what runTurn does before its first await
      started.push(id);
      await gate;
      internal.runningCount -= 1;
    });
    const both = Promise.all([realDrain(orch, a.id), realDrain(orch, b.id)]);
    await tick(150);
    expect(started).toHaveLength(1);
    release();
    await both;
    expect(started.sort()).toEqual([a.id, b.id].sort());
  });

  it('4. a digest that delivered one turn end keeps the blocker it did not deliver', async () => {
    asDesktopHost();
    const parent = lead({ status: 'running' });
    const child = worker('panel', parent.id);
    const host = busyHost(parent.id);
    const tw = turnWakes(host.orch, (id) => id === parent.id);
    await notifyOrchestrator({ child, reason: 'blocked', message: 'Need VPN access', send: send(host.orch) });
    await tw.turn(child.id, 'Tried again, still blocked');
    await tw.closeWindow();
    expect(readThread(parent.id)!.queuedWake?.children[0]?.items.map((i) => i.kind)).toEqual(['blocked', 'completed']);
    await digestTurn(parent.id);
    const after = readThread(parent.id)!;
    expect(after.queuedWake?.children[0]?.items.map((i) => i.kind)).toEqual(['blocked']);
    expect(after.queue).toHaveLength(1);
    expect(after.queue[0]).toContain('Need VPN access');
  });

  describe('5. startup reconcile', () => {
    async function crashWithWake(stopFirst: boolean) {
      asDesktopHost();
      const parent = lead({ status: 'running', agentPid: DEAD_PID });
      const child = worker('panel', parent.id);
      const before = busyHost(parent.id);
      await askUser(before.orch, child, [{ question: 'Rename the flag?' }]);
      if (stopFirst) before.orch.stop(parent.id, { clearQueue: false, notifyParent: false });
      // The app restarts: a fresh orchestrator, the parent's agent is gone.
      const after = new Orchestrator();
      const prompts: string[] = [];
      internalOf(after).runTurn = vi.fn(async (_id: string, prompt: string) => void prompts.push(prompt));
      await after.reconcile(undefined, { reclaimStaleTurns: true });
      await tick(200);
      return { parent, prompts };
    }

    it('a crash restart runs the parent’s queued wake', async () => {
      const { parent, prompts } = await crashWithWake(false);
      expect(readThread(parent.id)!.stop?.kind).toBe('crash');
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain('Rename the flag?');
    });

    it('a Stop stays stopped across the restart', async () => {
      const { parent, prompts } = await crashWithWake(true);
      expect(prompts).toEqual([]);
      expect(readThread(parent.id)!.status).toBe('stopped');
      expect(readThread(parent.id)!.queue).toHaveLength(1);
    });
  });

  it('6. a window of three turn ends and a newer blocker folds to 3 turns, latest blocked', async () => {
    asDesktopHost();
    const parent = lead({ status: 'running' });
    const child = worker('panel', parent.id);
    const host = busyHost(parent.id);
    const tw = turnWakes(host.orch, (id) => id === parent.id);
    await tw.turn(child.id, 'Opened PR #1');
    await tw.turn(child.id, 'Fixed lint');
    await tw.turn(child.id, 'CI red on e2e');
    await tick(5);
    // The blocker is newer but reaches the queue before the window closes.
    await notifyOrchestrator({ child, reason: 'blocked', message: 'e2e needs a staging token', send: send(host.orch) });
    await tw.closeWindow();
    const wake = readThread(parent.id)!.queuedWake!;
    const entry = wake.children[0]!;
    expect(entry.items.filter((i) => i.eventId)).toHaveLength(3);
    expect(entry.items.at(-1)?.kind).toBe('blocked');
    expect(wake.text).toContain('is blocked (after 3 turns) — "e2e needs a staging token"');
  });

  it('7. a question the digest delivered does not run again; a new question still wakes', async () => {
    asDesktopHost();
    const parent = lead({ status: 'running' });
    const child = worker('panel', parent.id);
    const host = busyHost(parent.id);
    await askUser(host.orch, child, [{ question: 'Which color?' }]);
    // The child's turn ends on the question; a parent turn starts with the digest.
    const asked = readThread(child.id)!;
    updateThread(child.id, {
      status: 'idle',
      messages: [...asked.messages, { role: 'agent', text: 'Which color?', ts: new Date().toISOString() }],
    });
    const block = await digestTurn(parent.id);
    expect(block).toContain('waits on the person');
    expect(readThread(parent.id)!.queue).toEqual([]);
    // A different question is news.
    resetNotifyOrchestratorForTests();
    await tick(5);
    await askUser(host.orch, child, [{ question: 'Which font?' }]);
    const after = readThread(parent.id)!;
    expect(after.queue).toHaveLength(1);
    expect(after.queue[0]).toContain('Which font?');
  });

  it('8. a forPerson question never interrupts, even when orchestrators may answer asks', async () => {
    asMcpProcess();
    updateDefaultsSettings({ orchestratorsAnswerAsks: true });
    const parent = lead({ status: 'running' });
    const child = worker('panel', parent.id);
    const orch = new Orchestrator();
    await askUser(orch, child, [{ question: 'Your preferred name?', forPerson: true }]);
    expect(readThread(parent.id)!.steerRequest ?? null).toBeNull();
    expect(readThread(parent.id)!.queue).toHaveLength(1);
    // A plain question from the same child still may.
    resetNotifyOrchestratorForTests();
    await askUser(orch, child, [{ question: 'Use pnpm?' }]);
    expect(readThread(parent.id)!.steerRequest?.requestId).toBeTruthy();
  });
});
