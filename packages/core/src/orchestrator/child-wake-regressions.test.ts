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
import { clearAgentBlock, stampAskUserBlock, stampNotifyBlock } from './agent-block.js';
import { ChildTurnWakes } from './child-turn-wake.js';
import { notifyOrchestrator, resetNotifyOrchestratorForTests } from './notify-orchestrator.js';
import { Orchestrator } from './orchestrator.js';
import { peekOrchestratorTurnInbox } from './sync-digest.js';
import { takeWaitEvents } from './wait-inbox.js';
import { pruneWakeForDigest } from './wake-drain.js';

/** Longer than the old deferred-interrupt retry (1s): a child notice that still interrupted would have by now. */
const AFTER_OLD_RETRY_MS = 1_500;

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

  describe('2. a child notice never interrupts the parent (was: a deferred interrupt bound to its wake)', () => {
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
      expect(readThread(parent.id)!.steerRequest ?? null).toBeNull();
      host.drains.mockClear();
      host.orch.stop(parent.id, { clearQueue: false, notifyParent: false });
      host.internal.activeTurns.delete(parent.id); // the killed turn unwinds
      noteTurnLiveEvent(parent.id, { type: 'tool_result', id: 'push', content: 'ok' });
      await tick(AFTER_OLD_RETRY_MS);
      expect(host.drains).not.toHaveBeenCalled();
      expect(host.kill).toHaveBeenCalledOnce(); // the Stop, not the notice
      expect(readThread(parent.id)!.status).toBe('stopped');
    });

    it('an older build’s interrupt bound to the wake is claimed by Stop and lapses on reconcile', async () => {
      asDesktopHost();
      const parent = lead({ status: 'running' });
      parentIdForLive = parent.id;
      const child = worker('panel', parent.id);
      const host = busyHost(parent.id);
      await notifyOrchestrator({ child, reason: 'blocked', message: 'Need creds', send: send(host.orch) });
      const wakeId = readThread(parent.id)!.queuedWake!.id;
      updateThread(parent.id, { steerRequest: { requestId: 'old', requestedAt: new Date().toISOString(), wakeId } });
      // Reconcile while the turn runs: a wake at the front never stops it.
      host.orch.adoptPersistedQueues();
      await tick(50);
      expect(host.kill).not.toHaveBeenCalled();
      expect(readThread(parent.id)!.steerRequest?.claimedAt).toBeTruthy();
      updateThread(parent.id, { steerRequest: { requestId: 'old2', requestedAt: new Date().toISOString(), wakeId } });
      host.orch.stop(parent.id, { clearQueue: false, notifyParent: false });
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
        expect(readThread(parent.id)!.queue[1]).toContain('Need creds');
        if (how === 'removed') await host.orch.removeQueuedMessage(parent.id, 1);
        else await host.orch.editQueuedMessage(parent.id, 1, 'Ignore the creds note');
        // The push ends and an unrelated deploy runs; reconcile and the retry both look.
        noteTurnLiveEvent(parent.id, { type: 'tool_result', id: 'push', content: 'ok' });
        noteTurnLiveEvent(parent.id, { type: 'tool_use', id: 'deploy', name: 'Bash', input: { command: 'fly deploy' } });
        host.orch.adoptPersistedQueues();
        await tick(AFTER_OLD_RETRY_MS);
        expect(host.kill).not.toHaveBeenCalled();
        expect(readThread(parent.id)!.queuedWake ?? null).toBeNull();
      });
    }
  });

  /**
   * Agent turns for the real drain loop: `runTurn` is the only stand-in. Each
   * turn counts its slot, registers a handle whose kill unwinds it a beat
   * later (as a real agent does), and settles like runTurn's finally.
   */
  function agentTurns(orch: Orchestrator) {
    const internal = internalOf(orch);
    const turns: Array<{ id: string; prompt: string; kill: ReturnType<typeof vi.fn>; end: () => void }> = [];
    internal.runTurn = vi.fn(async (id: string, prompt: string) => {
      internal.runningCount += 1;
      let end!: () => void;
      const done = new Promise<void>((r) => (end = r));
      const kill = vi.fn(() => void setTimeout(end, 30));
      internal.activeTurns.set(id, { pid: process.pid, kill, done });
      updateThread(id, { status: 'running' });
      turns.push({ id, prompt, kill, end });
      try {
        await done;
      } finally {
        internal.activeTurns.delete(id);
        internal.runningCount -= 1;
        if (readThread(id)?.status === 'running') updateThread(id, { status: 'idle' });
      }
    });
    return turns;
  }
  const turnsOf = (turns: ReturnType<typeof agentTurns>, id: string) => turns.filter((t) => t.id === id);

  describe('2c. the person’s Stop holds against a wake (real drain loop)', () => {
    it('a wake that arrives while the stopped turn is still unwinding runs nothing', async () => {
      asDesktopHost();
      const parent = lead({ status: 'queued', queue: ['Ship it', 'Then tag v2'] });
      const child = worker('panel', parent.id);
      const orch = new Orchestrator();
      const turns = agentTurns(orch);
      const drain = realDrain(orch, parent.id);
      await tick(50);
      expect(turnsOf(turns, parent.id).map((t) => t.prompt)).toEqual(['Ship it']);
      orch.stop(parent.id, { clearQueue: false, notifyParent: false }); // the Stop button
      // The killed agent has not exited yet when the child reports.
      await notifyOrchestrator({ child, reason: 'blocked', message: 'Need creds', send: send(orch) });
      await drain;
      await tick(300);
      const after = readThread(parent.id)!;
      expect(turnsOf(turns, parent.id)).toHaveLength(1);
      expect(after.status).toBe('stopped');
      expect(after.queue).toHaveLength(2);
      expect(after.queue[0]).toBe('Then tag v2');
      expect(after.queue[1]).toContain('Need creds');
    });

    it('a wake that arrives while the stopped queue waits for a slot runs nothing', async () => {
      asDesktopHost();
      const orch = new Orchestrator({ maxConcurrent: 1 });
      const turns = agentTurns(orch);
      const other = worker('other', lead().id, { status: 'queued', queue: ['Hold the slot'] });
      const parent = lead({ status: 'queued', queue: ['Then tag v2'] });
      const child = worker('panel', parent.id);
      void realDrain(orch, other.id);
      await tick(50);
      const drain = realDrain(orch, parent.id); // waits for the slot
      await tick(50);
      expect(turnsOf(turns, parent.id)).toHaveLength(0);
      orch.stop(parent.id, { clearQueue: false, notifyParent: false });
      await notifyOrchestrator({ child, reason: 'blocked', message: 'Need creds', send: send(orch) });
      turnsOf(turns, other.id)[0]!.end(); // the slot frees
      await drain;
      await tick(600);
      const after = readThread(parent.id)!;
      expect(turnsOf(turns, parent.id)).toHaveLength(0);
      expect(after.status).toBe('stopped');
      expect(after.queue).toHaveLength(2);
    });
  });

  describe('2d. a question the orchestrator may answer never stops its turn (real drain loop)', () => {
    let liveId = '';
    afterEach(() => clearTurnLive(liveId));

    async function deferredQuestion() {
      asDesktopHost();
      updateDefaultsSettings({ orchestratorsAnswerAsks: true });
      const parent = lead({ status: 'queued', queue: ['Ship it'] });
      liveId = parent.id;
      const child = worker('panel', parent.id);
      const orch = new Orchestrator();
      const turns = agentTurns(orch);
      const drain = realDrain(orch, parent.id);
      await tick(50);
      noteTurnLiveEvent(parent.id, { type: 'tool_use', id: 'push', name: 'Bash', input: { command: 'git push' } });
      await askUser(orch, child, [{ question: 'Use pnpm?' }]);
      const first = turnsOf(turns, parent.id)[0]!;
      expect(first.kill).not.toHaveBeenCalled();
      expect(readThread(parent.id)!.steerRequest ?? null).toBeNull(); // was: a deferred interrupt
      return { parent, child, orch, turns, drain, first };
    }

    it('a question answered while the steer waited does not stop the turn, and no stale turn runs', async () => {
      const { parent, child, turns, drain, first } = await deferredQuestion();
      clearAgentBlock(child.id); // the person answered it in the worker's chat
      noteTurnLiveEvent(parent.id, { type: 'tool_result', id: 'push', content: 'ok' });
      await tick(AFTER_OLD_RETRY_MS);
      expect(first.kill).not.toHaveBeenCalled();
      first.end(); // the parent's turn ends on its own
      await drain;
      await tick(100);
      expect(turnsOf(turns, parent.id)).toHaveLength(1);
      expect(readThread(parent.id)!.queue).toEqual([]);
    });

    it('a question replaced by a forPerson one does not stop the turn; the news runs after it', async () => {
      const { parent, child, orch, turns, drain, first } = await deferredQuestion();
      resetNotifyOrchestratorForTests();
      await askUser(orch, child, [{ question: 'Your preferred name?', forPerson: true }]);
      noteTurnLiveEvent(parent.id, { type: 'tool_result', id: 'push', content: 'ok' });
      await tick(AFTER_OLD_RETRY_MS);
      expect(first.kill).not.toHaveBeenCalled();
      first.end();
      await tick(200);
      const ran = turnsOf(turns, parent.id);
      expect(ran).toHaveLength(2);
      expect(ran[1]!.prompt).toContain('Your preferred name?');
      expect(ran[1]!.prompt).not.toContain('Use pnpm?');
      ran[1]!.end();
      await drain;
    });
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

  it('8. no question interrupts, forPerson or one orchestrators may answer', async () => {
    asMcpProcess();
    updateDefaultsSettings({ orchestratorsAnswerAsks: true });
    const parent = lead({ status: 'running' });
    const child = worker('panel', parent.id);
    const orch = new Orchestrator();
    await askUser(orch, child, [{ question: 'Your preferred name?', forPerson: true }]);
    expect(readThread(parent.id)!.steerRequest ?? null).toBeNull();
    expect(readThread(parent.id)!.queue).toHaveLength(1);
    // Was: a plain question from the same child interrupted. It folds into the same wake.
    resetNotifyOrchestratorForTests();
    await askUser(orch, child, [{ question: 'Use pnpm?' }]);
    expect(readThread(parent.id)!.steerRequest ?? null).toBeNull();
    expect(readThread(parent.id)!.queue).toHaveLength(1);
  });

  describe('9. a report survives the parent reading its child: it leaves no block for the read to carry', () => {
    /** A busy parent gets a worker's report, then reads that worker before the queued wake runs. */
    async function reportedThenRead() {
      asDesktopHost();
      const parent = lead({ status: 'running' });
      const child = worker('panel', parent.id);
      const host = busyHost(parent.id);
      const reason = stampNotifyBlock(child.id, undefined, 'PR #7 merged; the flag is off.');
      await notifyOrchestrator({ child, reason, message: 'PR #7 merged; the flag is off.', send: send(host.orch) });
      await tick(5);
      const read = {
        type: 'tool' as const,
        id: 'r',
        name: 'mcp__sideboard__get_turn_result',
        status: 'done' as const,
        input: { ref: child.id },
        result: '{"taskState":"completed","stillRunning":false,"blockedReason":null}',
        updatedAt: Date.now(),
      };
      const before = readThread(parent.id)!;
      updateThread(parent.id, {
        messages: [...before.messages, { role: 'agent', text: 'Checked panel.', ts: new Date().toISOString(), parts: [read] }],
      });
      return { parent, host };
    }

    it('runs as the parent’s next turn', async () => {
      const { parent, host } = await reportedThenRead();
      host.internal.activeTurns.delete(parent.id);
      updateThread(parent.id, { status: 'idle' });
      await realDrain(host.orch, parent.id);
      expect(host.prompts).toHaveLength(1);
      expect(host.prompts[0]).toContain('PR #7 merged; the flag is off.');
    });

    it('reaches a parent that takes it in a wait', async () => {
      const { parent } = await reportedThenRead();
      const events = await takeWaitEvents(parent.id);
      expect(events).toMatchObject([{ kind: 'report', summary: 'PR #7 merged; the flag is off.' }]);
      expect(readThread(parent.id)!.queue).toEqual([]);
    });
  });
});
