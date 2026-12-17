import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEmptyThread, readThread, updateThread, writeThread } from '../store/thread-store.js';
import { GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';
import { clearTurnLive, noteTurnLiveEvent } from '../store/turn-live.js';
import { updateDefaultsSettings } from '../store/app-settings.js';
import type { MessagePart, Thread } from '../types/thread.js';
import { ChildTurnWakes } from './child-turn-wake.js';
import { notifyOrchestrator, resetNotifyOrchestratorForTests } from './notify-orchestrator.js';
import { Orchestrator } from './orchestrator.js';
import { pruneWakeForDigest } from './wake-drain.js';
import { buildQueuedWake, renderWake, type WakeNotice } from './queued-wake.js';

/**
 * Child → parent notices fold into one queued wake per parent
 * (`queued-wake.ts`). Before this, every notice was its own queue item and
 * the queue drains one item per turn: a child that reported three times while
 * its orchestrator was busy cost three turns, and a `blocked` notice sent from
 * the worker's MCP process (which cannot see the parent's live turn) was glued
 * onto the parent's last prompt each time, queueing growing copies of it.
 */
describe('child → parent wakes coalesce', () => {
  let dataDir: string;
  const orchs: Orchestrator[] = [];

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-wake-coalesce-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    resetNotifyOrchestratorForTests();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  /** This process is the worker's MCP server; the desktop host is another live process. */
  function asMcpProcess() {
    writeFileSync(join(dataDir, 'desktop-host.pid'), `${process.ppid}\n`);
  }
  /** This process is the desktop host, which drains queues and steers. */
  function asDesktopHost() {
    writeFileSync(join(dataDir, 'desktop-host.pid'), `${process.pid}\n`);
  }

  function orchestration(title: string, patch: Partial<Thread> = {}): Thread {
    mkdirSync(join(dataDir, 'global'), { recursive: true });
    const t = createEmptyThread({
      title,
      sourceType: 'orchestration',
      sourceRef: 'Coordinate',
      branchName: 'global',
      worktreePath: join(dataDir, 'global'),
      repoPath: GLOBAL_WORKSPACE_ID,
      agent: 'claude',
      parentThreadId: patch.parentThreadId ?? null,
      subOrchestrator: patch.parentThreadId ? true : undefined,
    });
    // Mid-turn: the parent's own prompt is the last message on disk.
    t.messages = [{ role: 'user', text: 'Ship the release', ts: '2026-12-15T10:00:00.000Z' }];
    Object.assign(t, patch);
    writeThread(t);
    return t;
  }

  function workspace(title: string, parentId: string, patch: Partial<Thread> = {}): Thread {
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
    Object.assign(t, patch);
    writeThread(t);
    return t;
  }

  type Internal = {
    activeTurns: Map<string, { pid: number; kill: () => void; done: Promise<unknown> }>;
    drainQueue: (id: string) => Promise<void>;
    runTurn: (id: string, prompt: string) => Promise<void>;
  };
  function orchestrator(): { orch: Orchestrator; internal: Internal } {
    const orch = new Orchestrator();
    orchs.push(orch);
    return { orch, internal: orch as unknown as Internal };
  }
  /** The parent's turn is running in this desktop process. */
  function busy(internal: Internal, id: string, kill = vi.fn()) {
    internal.activeTurns.set(id, { pid: 1, kill, done: new Promise(() => {}) });
    return kill;
  }

  /** ChildTurnWakes bound to the real store and `orch.send`, with manual timers. */
  function turnWakes(orch: Orchestrator, running: (id: string) => boolean) {
    const timers: Array<() => void> = [];
    let clock = Date.parse('2026-12-15T10:10:00.000Z');
    const wakes = new ChildTurnWakes({
      find: (id) => readThread(id),
      resolveRef: (ref) => readThread(ref)?.id ?? null,
      isRunning: (t) => running(t.id),
      turnInFlight: () => false,
      liveParts: () => [],
      send: (id, prompt, opts) => orch.send(id, prompt, opts),
      recordTurn: () => `ev-${Math.random().toString(36).slice(2)}`,
      now: () => clock,
      setTimer: (fn) => {
        timers.push(fn);
        return fn;
      },
      clearTimer: () => undefined,
    });
    return {
      wakes,
      /** A turn of `id` ends with `reply` as its last line, then the coalescing window closes. */
      async finish(id: string, reply: string) {
        clock += 60_000;
        const t = readThread(id)!;
        updateThread(id, {
          status: 'idle',
          messages: [...t.messages, { role: 'agent', text: reply, ts: new Date(clock).toISOString() }],
        });
        wakes.turnEnded(id, { stopped: false, startedAt: clock - 1_000 });
        for (const fn of timers.splice(0)) fn();
        await new Promise((r) => setTimeout(r, 20));
      },
    };
  }

  describe('the pile-up', () => {
    it('three input-required notices from one child queue one parent turn (was 3)', async () => {
      asMcpProcess();
      const lead = orchestration('Lead', { status: 'running' });
      const child = workspace('panel', lead.id);
      const { orch } = orchestrator();
      for (const q of ['Which color?', 'Which font?', 'Which size?']) {
        resetNotifyOrchestratorForTests(); // each ask comes from a new child turn / MCP process
        await notifyOrchestrator({
          child,
          reason: 'input-required',
          message: `Asked the user: ${q}`,
          send: (id, p, o) => orch.send(id, p, o),
        });
      }
      const after = readThread(lead.id)!;
      expect(after.queue).toHaveLength(1);
      expect(after.queue[0]).toContain('[3 notices folded]');
      for (const q of ['Which color?', 'Which font?', 'Which size?']) expect(after.queue[0]).toContain(q);
      expect(after.queuedWake?.children.map((c) => [c.childId, c.notices])).toEqual([[child.id, 3]]);
    });

    it('three blocked notices from one child: one wake behind the queued prompt, the parent prompt untouched', async () => {
      asMcpProcess();
      const lead = orchestration('Lead', { status: 'running', queue: ['Then tag v2'] });
      const child = workspace('panel', lead.id);
      const { orch } = orchestrator();
      for (const m of ['Waiting on VPN', 'Still no VPN', 'VPN up, CI red']) {
        const r = await notifyOrchestrator({ child, reason: 'blocked', message: m, send: (id, p, o) => orch.send(id, p, o) });
        expect(r.ok).toBe(true);
      }
      const after = readThread(lead.id)!;
      // Was: ['Ship the release\n\n<n1>\n\n<n2>\n\n<n3>', 'Ship the release\n\n<n1>\n\n<n2>', …].
      // Was: the wake steered to the front. It no longer interrupts, so it waits behind the person's message.
      expect(after.queue).toHaveLength(2);
      expect(after.queue[0]).toBe('Then tag v2');
      expect(after.queue[1]).not.toContain('Ship the release');
      expect(after.queue[1]).toContain('"VPN up, CI red"');
      expect(after.queue[1]).toContain('earlier: "Waiting on VPN"; "Still no VPN"');
      expect(after.messages.at(-1)?.text).toBe('Ship the release');
      // Was: handed to the desktop host to interrupt. A child notice never interrupts.
      expect(after.steerRequest ?? null).toBeNull();
    });

    it('a child that ends three turns while its parent runs queues one wake (finished 3 turns)', async () => {
      asDesktopHost();
      const lead = orchestration('Lead', { status: 'running' });
      const child = workspace('panel', lead.id);
      const { orch, internal } = orchestrator();
      internal.drainQueue = vi.fn().mockResolvedValue(undefined);
      busy(internal, lead.id);
      const tw = turnWakes(orch, (id) => id === lead.id);
      await tw.finish(child.id, 'Opened PR #1');
      await tw.finish(child.id, 'Fixed lint');
      await tw.finish(child.id, 'CI green on PR #1');
      const after = readThread(lead.id)!;
      expect(after.queue).toHaveLength(1);
      expect(after.queue[0]).toContain('finished 3 turns; latest: completed — "CI green on PR #1"');
      expect(after.queuedWake?.children[0]?.items.filter((i) => i.eventId)).toHaveLength(3);
    });

    it('several children share the one wake, one line each', async () => {
      asMcpProcess();
      const lead = orchestration('Lead', { status: 'running' });
      const a = workspace('alpha', lead.id);
      const b = workspace('bravo', lead.id);
      const { orch } = orchestrator();
      const send = (id: string, p: string, o: Parameters<Orchestrator['send']>[2]) => orch.send(id, p, o);
      await notifyOrchestrator({ child: a, reason: 'input-required', message: 'Asked the user: deploy?', send });
      await notifyOrchestrator({ child: b, reason: 'input-required', message: 'Asked the user: rename?', send });
      const after = readThread(lead.id)!;
      expect(after.queue).toHaveLength(1);
      expect(after.queue[0]).toContain('news from 2 chats you own');
      expect(after.queue[0]).toContain(`[alpha](sideboard://chat/${a.id}): is waiting on the user — "Asked the user: deploy?"`);
      expect(after.queue[0]).toContain(`[bravo](sideboard://chat/${b.id}): is waiting on the user`);
    });
  });

  describe('never interrupts (was: interrupt or queue)', () => {
    it('a question queues whether or not Settings lets orchestrators answer asks', async () => {
      asMcpProcess();
      const lead = orchestration('Lead', { status: 'running' });
      const child = workspace('panel', lead.id);
      const { orch } = orchestrator();
      await notifyOrchestrator({ child, reason: 'input-required', message: 'Asked the user: A?', send: (id, p, o) => orch.send(id, p, o) });
      expect(readThread(lead.id)!.steerRequest ?? null).toBeNull();
      updateDefaultsSettings({ orchestratorsAnswerAsks: true });
      resetNotifyOrchestratorForTests();
      await notifyOrchestrator({ child, reason: 'input-required', message: 'Asked the user: B?', send: (id, p, o) => orch.send(id, p, o) });
      expect(readThread(lead.id)!.steerRequest ?? null).toBeNull();
      expect(readThread(lead.id)!.queue).toHaveLength(1);
    });

    for (const at of ['between tool calls', 'inside a wait on another child'] as const) {
      it(`the desktop host never stops the turn for a blocked child, ${at}`, async () => {
        asDesktopHost();
        const lead = orchestration('Lead', { status: 'running' });
        const child = workspace('panel', lead.id);
        const { orch, internal } = orchestrator();
        internal.drainQueue = vi.fn().mockResolvedValue(undefined);
        const kill = busy(internal, lead.id);
        if (at === 'between tool calls') {
          noteTurnLiveEvent(lead.id, { type: 'tool_use', id: 'push', name: 'Bash', input: { command: 'git push' } });
          noteTurnLiveEvent(lead.id, { type: 'tool_result', id: 'push', content: 'ok' });
        } else {
          noteTurnLiveEvent(lead.id, { type: 'tool_use', id: 'w', name: 'mcp__sideboard__wait_for_turn', input: { ref: 'other' } });
        }
        try {
          await notifyOrchestrator({ child, reason: 'blocked', message: 'Need creds', send: (id, p, o) => orch.send(id, p, o) });
          await new Promise((r) => setTimeout(r, 1_500));
          expect(kill).not.toHaveBeenCalled();
          expect(readThread(lead.id)!.queue[0]).toContain('Need creds');
        } finally {
          clearTurnLive(lead.id);
        }
      });
    }
  });

  it('a sub-orchestrator chain: grandchild → sub-orchestrator → lead, one wake per level', async () => {
    asDesktopHost();
    const lead = orchestration('Lead', { status: 'running' });
    const sub = orchestration('Docs', { parentThreadId: lead.id, status: 'running' });
    const grandchild = workspace('guide', sub.id);
    const { orch, internal } = orchestrator();
    internal.drainQueue = vi.fn().mockResolvedValue(undefined);
    busy(internal, lead.id);
    busy(internal, sub.id);
    const running = new Set([lead.id, sub.id]);
    const tw = turnWakes(orch, (id) => running.has(id));
    await tw.finish(grandchild.id, 'Draft 1');
    await tw.finish(grandchild.id, 'Draft 2');
    await tw.finish(grandchild.id, 'Draft 3 ready');
    expect(readThread(sub.id)!.queue).toHaveLength(1);
    expect(readThread(sub.id)!.queue[0]).toContain('finished 3 turns');
    expect(readThread(lead.id)!.queue).toHaveLength(0);
    // The sub-orchestrator takes its one wake and ends that turn: the lead hears once.
    updateThread(sub.id, { queue: [], queuedWake: null });
    internal.activeTurns.delete(sub.id);
    running.delete(sub.id);
    await tw.finish(sub.id, 'Guide is ready for review');
    const leadQueue = readThread(lead.id)!.queue;
    expect(leadQueue).toHaveLength(1);
    expect(leadQueue[0]).toContain(`child orchestrator [Docs](sideboard://chat/${sub.id})`);
    expect(leadQueue[0]).not.toContain('guide');
  });

  it('drops news the parent already has when the wake starts, and what a digest delivered', async () => {
    asDesktopHost();
    const lead = orchestration('Lead');
    const a = workspace('alpha', lead.id);
    const b = workspace('bravo', lead.id);
    const c = workspace('charlie', lead.id);
    const ended = '2026-12-15T10:05:00.000Z';
    const turnEnd = (child: Thread, eventId: string): WakeNotice => ({
      childId: child.id,
      label: child.title,
      kind: 'completed',
      text: 'done',
      eventId,
      at: ended,
    });
    const wake = buildQueuedWake(null, [turnEnd(a, 'ev-a'), turnEnd(b, 'ev-b'), turnEnd(c, 'ev-c')]);
    // The parent's last turn read alpha with wait_for_turn after alpha ended.
    updateThread(lead.id, {
      status: 'queued',
      queue: [wake.text],
      queuedWake: wake,
      messages: [
        {
          role: 'agent',
          text: 'Alpha is done.',
          ts: '2026-12-15T10:06:00.000Z',
          parts: [
            {
              type: 'tool',
              id: 'w',
              name: 'mcp__sideboard__wait_for_turn',
              status: 'done',
              input: { ref: a.id },
              result: '{"stillRunning":false}',
              updatedAt: Date.parse('2026-12-15T10:06:00.000Z'),
            } as MessagePart,
          ],
        },
      ],
    });
    const { orch, internal } = orchestrator();
    void orch;
    // A turn that started with a digest delivered bravo's event.
    await pruneWakeForDigest(lead.id, new Set(['ev-b']), () => undefined);
    expect(readThread(lead.id)!.queuedWake?.children.map((x) => x.childId)).toEqual([a.id, c.id]);
    const prompts: string[] = [];
    internal.runTurn = vi.fn(async (_id: string, prompt: string) => {
      prompts.push(prompt);
    });
    const real = Object.getPrototypeOf(orch).drainQueue as Internal['drainQueue'];
    await real.call(orch, lead.id);
    expect(prompts).toEqual([renderWake(wake.children.filter((x) => x.childId === c.id))]);
  });

  it('a wake whose news the parent already has runs no turn', async () => {
    asDesktopHost();
    const lead = orchestration('Lead');
    const a = workspace('alpha', lead.id);
    const wake = buildQueuedWake(null, [{ childId: a.id, label: 'alpha', kind: 'completed', text: 'done', eventId: 'ev-a', at: '2026-12-15T10:05:00.000Z' }]);
    updateThread(lead.id, { status: 'queued', queue: [wake.text], queuedWake: wake });
    const { orch, internal } = orchestrator();
    await pruneWakeForDigest(lead.id, new Set(['ev-a']), () => undefined);
    expect(readThread(lead.id)!.queue).toEqual([]);
    const runTurn = vi.fn();
    internal.runTurn = runTurn;
    await (Object.getPrototypeOf(orch).drainQueue as Internal['drainQueue']).call(orch, lead.id);
    expect(runTurn).not.toHaveBeenCalled();
  });
});
