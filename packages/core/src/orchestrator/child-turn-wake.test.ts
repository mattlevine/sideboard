import { describe, expect, it, vi } from 'vitest';
import { createEmptyThread } from '../store/thread-store.js';
import { GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';
import type { MessagePart, Thread } from '../types/thread.js';
import { resolveOrchestratorAncestor } from './orchestrator-ancestor.js';
import {
  ChildTurnWakes,
  CHILD_WAKE_COALESCE_MS,
  observeChild,
  settledTurn,
  type ChildTurnWakeHost,
} from './child-turn-wake.js';

const T0 = Date.parse('2026-12-13T10:00:00.000Z');

function orch(title: string): Thread {
  return {
    ...createEmptyThread({
      title,
      sourceType: 'orchestration',
      sourceRef: title,
      branchName: 'global',
      worktreePath: '/tmp/global',
      repoPath: GLOBAL_WORKSPACE_ID,
      agent: 'claude',
    }),
    status: 'idle',
  };
}

function worker(title: string, parent: Thread | null, patch: Partial<Thread> = {}): Thread {
  return {
    ...createEmptyThread({
      title,
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: `thread/${title}`,
      worktreePath: `/tmp/wt-${title}`,
      repoPath: '/tmp/repo',
      agent: 'claude',
      parentThreadId: parent?.id ?? null,
    }),
    status: 'idle',
    messages: [
      { role: 'user', text: 'do it', ts: '2026-12-13T10:00:00.000Z' },
      { role: 'agent', text: 'Working on it.\nDone: PR #12 is open.', ts: '2026-12-13T10:05:00.000Z' },
    ],
    ...patch,
  };
}

function waitPart(ref: string, patch: Partial<Extract<MessagePart, { type: 'tool' }>> = {}, name = 'mcp__sideboard__wait_for_turn'): MessagePart {
  return { type: 'tool', id: `t-${ref}-${patch.status}`, name, input: { ref }, status: 'done', ...patch } as MessagePart;
}

/** A fake desktop host: in-memory chats, manual timers, recorded sends and turn events. */
function harness(threads: Thread[]) {
  const byId = new Map(threads.map((t) => [t.id, t]));
  const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
  const sends: Array<{ id: string; prompt: string; followUp: string }> = [];
  const recorded: Array<{ id: string; orchestratorId: string; chatId: string; outcome: string; text: string }> = [];
  const running = new Set<string>();
  const inFlight = new Set<string>();
  const live = new Map<string, MessagePart[]>();
  let clock = T0 + 10 * 60_000;
  const host: ChildTurnWakeHost = {
    find: (id) => byId.get(id) ?? null,
    resolveRef: (ref) => (byId.has(ref) ? ref : [...byId.values()].find((t) => t.title === ref)?.id ?? null),
    isRunning: (t) => running.has(t.id),
    turnInFlight: (id) => inFlight.has(id),
    liveParts: (id) => live.get(id) ?? [],
    send: async (id, prompt, opts) => {
      sends.push({ id, prompt, followUp: opts.followUp });
    },
    recordTurn: (input) => {
      const id = `ev-${recorded.length + 1}`;
      recorded.push({ id, ...input });
      return id;
    },
    now: () => clock,
    setTimer: (fn, ms) => {
      const t = { fn, ms, live: true };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => {
      (t as { live: boolean }).live = false;
    },
  };
  const wakes = new ChildTurnWakes(host);
  return {
    wakes,
    sends,
    recorded,
    running,
    inFlight,
    live,
    timers,
    put: (t: Thread) => byId.set(t.id, t),
    tick: (ms: number) => {
      clock += ms;
    },
    now: () => clock,
    fire: () => {
      for (const t of timers.splice(0)) if (t.live) t.fn();
    },
    /** A turn of `id` ends the way runTurn's finally reports it. */
    ended: (id: string, stopped = false) => wakes.turnEnded(id, { stopped, startedAt: T0 }),
  };
}

describe('child turn wakes', () => {
  it('coalesces children that finish within the window into one queued wake, and records each turn', () => {
    const lead = orch('Lead');
    const a = worker('alpha', lead);
    const b = worker('bravo', lead);
    const h = harness([lead, a, b]);
    h.ended(a.id);
    h.tick(3_000);
    h.ended(b.id);
    expect(h.timers.filter((t) => t.live)).toHaveLength(1);
    expect(h.timers[0]!.ms).toBe(CHILD_WAKE_COALESCE_MS);
    expect(h.recorded.map((r) => [r.chatId, r.outcome, r.text])).toEqual([
      [a.id, 'completed', 'Done: PR #12 is open.'],
      [b.id, 'completed', 'Done: PR #12 is open.'],
    ]);
    h.fire();
    expect(h.sends).toHaveLength(1);
    expect(h.sends[0]).toMatchObject({ id: lead.id, followUp: 'queue' });
    expect(h.sends[0]!.prompt).toContain('2 chats you own finished their turns');
    expect(h.sends[0]!.prompt).toContain(`sideboard://chat/${a.id}`);
    expect(h.sends[0]!.prompt).toContain(`sideboard://chat/${b.id}`);
  });

  it('records a turn that asked the person without waking (ask_user already did)', () => {
    const lead = orch('Lead');
    const asked = worker('asked', lead, {
      messages: [
        { role: 'user', text: 'go', ts: '2026-12-13T10:00:00.000Z' },
        {
          role: 'agent',
          text: 'Which one?',
          ts: '2026-12-13T10:01:00.000Z',
          parts: [{ type: 'tool', id: 'q', name: 'mcp__sideboard__ask_user', status: 'done', input: { questions: [{ question: 'Which one?' }] } }],
        },
      ],
    });
    const h = harness([lead, asked]);
    h.ended(asked.id);
    expect(h.recorded.map((r) => r.outcome)).toEqual(['asked']);
    expect(h.wakes.pendingFor(lead.id)).toEqual([]);
  });

  it('queues a turn the orchestrator is waiting on at once, for that wait to take (was: dropped)', () => {
    // A wait in flight has delivered nothing yet: if the chat restarts before the
    // wait reads it, dropping this turn end would lose it. The wait that takes the
    // wake drops it only when its own result is that finished turn (wait-inbox.ts).
    const lead = orch('Lead');
    const a = worker('alpha', lead);
    const h = harness([lead, a]);
    h.running.add(lead.id);
    h.live.set(lead.id, [waitPart(a.id, { status: 'running', startedAt: h.now() - 5_000 })]);
    h.ended(a.id);
    h.fire();
    expect(h.sends).toHaveLength(1);
    expect(h.sends[0]!.followUp).toBe('queue');
    expect(h.wakes.pendingFor(lead.id)).toEqual([]);
  });

  it('queues a completed turn behind a running orchestrator (on disk) instead of holding it in memory', () => {
    // Whether the orchestrator's turn read it is checked when the wake starts
    // (Orchestrator.drainQueue → pruneWakeAtStart; child-wake-coalesce.test.ts).
    const lead = orch('Lead');
    const a = worker('alpha', lead);
    const b = worker('bravo', lead);
    const h = harness([lead, a, b]);
    h.running.add(lead.id);
    h.ended(a.id);
    h.ended(b.id);
    h.fire();
    expect(h.wakes.pendingFor(lead.id)).toEqual([]);
    expect(h.sends).toHaveLength(1);
    expect(h.sends[0]!.followUp).toBe('queue');
    expect(h.sends[0]!.prompt).toContain(`sideboard://chat/${a.id}`);
    expect(h.sends[0]!.prompt).toContain(`sideboard://chat/${b.id}`);
  });

  it('folds halts into one queued wake, never an interrupt, and records each once', async () => {
    const lead = orch('Lead');
    const a = worker('alpha', lead, { status: 'error', lastError: 'exit 1' });
    const b = worker('bravo', lead, { status: 'error', lastError: 'quota' });
    const h = harness([lead, a, b]);
    h.running.add(lead.id);
    h.inFlight.add(a.id).add(b.id);
    h.live.set(lead.id, [waitPart(b.id, { result: '{"stillRunning":true}', updatedAt: h.now() })]);
    void h.wakes.childHalted(a, lead.id, 'Sideboard: child worktree alpha error before finishing');
    void h.wakes.childHalted(b, lead.id, 'Sideboard: child worktree bravo error before finishing');
    expect(h.recorded).toEqual([]); // the turns are still unwinding
    h.fire();
    await vi.waitFor(() => expect(h.sends).toHaveLength(1));
    // Was: alpha's halt steered the running lead. A child notice never interrupts:
    // both fold into the one queued wake (a wait in that turn takes it).
    expect(h.sends[0]).toMatchObject({ id: lead.id, followUp: 'queue' });
    expect(h.sends[0]!.prompt).toContain('2 chats you own finished their turns');
    expect(h.sends[0]!.prompt).toContain('alpha');
    expect(h.sends[0]!.prompt).toContain('bravo');
    expect(h.wakes.pendingFor(lead.id)).toEqual([]);
    // Each turn's end records its outcome and adds no second wake.
    h.inFlight.clear();
    h.ended(a.id);
    h.ended(b.id);
    expect(h.recorded.map((r) => [r.chatId, r.outcome, r.text])).toEqual([
      [a.id, 'failed', 'exit 1'],
      [b.id, 'failed', 'quota'],
    ]);
    expect(h.wakes.pendingFor(lead.id)).toEqual([]);
  });

  it('sends a force-stop notice immediately', () => {
    const lead = orch('Lead');
    const a = worker('alpha', lead, { status: 'stopped' });
    const h = harness([lead, a]);
    h.inFlight.add(a.id);
    void h.wakes.childHalted(a, lead.id, 'Sideboard: child worktree alpha stopped before finishing', { immediate: true });
    expect(h.sends).toHaveLength(1);
    h.inFlight.clear();
    h.ended(a.id, true);
    expect(h.recorded.map((r) => r.outcome)).toEqual(['canceled']);
    expect(h.wakes.pendingFor(lead.id)).toEqual([]);
  });

  it('records a crash found outside a turn when the halt notice fires', () => {
    const lead = orch('Lead');
    const a = worker('alpha', lead, { status: 'stopped', lastError: 'Process died (reconciled on startup)' });
    const h = harness([lead, a]);
    void h.wakes.childHalted(a, lead.id, 'Sideboard: child worktree alpha stopped before finishing');
    expect(h.recorded.map((r) => [r.outcome, r.text])).toEqual([['canceled', 'Process died (reconciled on startup)']]);
  });

  it('reports archiving or stopping an active child as stopped, not completed', () => {
    const lead = orch('Lead');
    const a = worker('alpha', lead, { status: 'archived' });
    const b = worker('bravo', lead, { status: 'idle' });
    const h = harness([lead, a, b]);
    h.ended(a.id, true);
    h.ended(b.id, true); // stopped turn, chat already back to idle
    expect(h.recorded.map((r) => r.outcome)).toEqual(['canceled', 'canceled']);
    h.fire();
    expect(h.sends[0]!.prompt).toContain(`[alpha](sideboard://chat/${a.id}) stopped`);
    expect(h.sends[0]!.prompt).not.toContain('completed');
  });

  it('does not wake for a stop the orchestrator did itself', () => {
    const lead = orch('Lead');
    const a = worker('alpha', lead);
    const h = harness([lead, { ...lead, messages: [{ role: 'agent', text: 'Stopped it.', ts: '2026-12-13T10:06:00.000Z', parts: [waitPart(a.id, {}, 'mcp__sideboard__stop_chat')] }] }, a]);
    h.ended(a.id, true);
    h.fire();
    expect(h.recorded.map((r) => r.outcome)).toEqual(['canceled']);
    expect(h.sends).toHaveLength(0);
  });

  it('records a failure whose turn left no reply with its error, not an earlier reply', () => {
    const lead = orch('Lead');
    const a = worker('alpha', lead, { status: 'error', lastError: 'spawn ENOENT claude' });
    const h = harness([lead, a]);
    h.wakes.turnEnded(a.id, { stopped: false, startedAt: Date.parse('2026-12-13T11:00:00.000Z') });
    expect(h.recorded.map((r) => [r.outcome, r.text])).toEqual([['failed', 'spawn ENOENT claude']]);
    expect(h.wakes.pendingFor(lead.id)).toEqual([a.id]);
  });

  it('does not wake while the child has queued work (a crash-continue or follow-up)', () => {
    const lead = orch('Lead');
    const a = worker('alpha', lead, { queue: ['The previous agent process ended before it finished.'] });
    const h = harness([lead, a]);
    h.ended(a.id);
    expect(h.recorded).toHaveLength(1);
    expect(h.wakes.pendingFor(lead.id)).toEqual([]);
  });

  it('sends a Review chat to its requester without changing the checkout owner', () => {
    const owner = orch('Owner');
    const lead = orch('Lead');
    const review = worker('Review', owner, { reviewRequestedBy: lead.id });
    const h = harness([owner, lead, review]);
    h.ended(review.id);
    h.fire();
    expect(h.recorded[0]!.orchestratorId).toBe(lead.id);
    expect(h.sends.map((s) => s.id)).toEqual([lead.id]);
    expect(h.sends[0]!.prompt).toContain(`review [Review](sideboard://chat/${review.id}) you requested`);
    // The fleet still counts the checkout under its owner.
    const find = (id: string) => [owner, lead, review].find((t) => t.id === id) ?? null;
    expect(resolveOrchestratorAncestor(review, find)).toMatchObject({ ok: true, orchestrator: { id: owner.id } });
  });

  it('records a Slack coordinator child but leaves its completed turn to the deferred-report rule', () => {
    const slack = { ...orch('Slack'), sourceRef: 'slack:T1:U1' };
    const a = worker('alpha', slack);
    const h = harness([slack, a]);
    h.ended(a.id);
    expect(h.recorded).toHaveLength(1);
    expect(h.wakes.pendingFor(slack.id)).toEqual([]);
  });

  it('keeps a wake whose turn ended after the digest was built', () => {
    const lead = orch('Lead');
    const a = worker('alpha', lead);
    const b = worker('bravo', lead);
    const h = harness([lead, a, b]);
    h.running.add(lead.id);
    h.ended(a.id); // ev-1: in the digest the starting turn carries
    h.ended(b.id); // ev-2: landed while the Lead was starting
    h.wakes.turnStarted(lead.id, new Set(['ev-1']));
    expect(h.wakes.pendingFor(lead.id)).toEqual([b.id]);
    h.running.delete(lead.id);
    h.fire();
    expect(h.sends).toHaveLength(1);
    expect(h.sends[0]!.prompt).toContain(`sideboard://chat/${b.id}`);
  });
});

describe('settledTurn', () => {
  it('takes the outcome from the turn, and only this turn\'s reply', () => {
    const lead = orch('Lead');
    const late = { stopped: false, startedAt: Date.parse('2026-12-13T11:00:00.000Z') };
    expect(settledTurn(worker('a', lead), { stopped: false, startedAt: T0 })).toEqual({ outcome: 'completed', text: 'Done: PR #12 is open.' });
    expect(settledTurn(worker('a', lead), late)).toEqual({ outcome: 'completed', text: '' });
    expect(settledTurn(worker('a', lead, { status: 'archived' }), { stopped: true, startedAt: T0 }).outcome).toBe('canceled');
    expect(settledTurn(worker('a', lead, { status: 'error', lastError: 'boom' }), late)).toEqual({ outcome: 'failed', text: 'boom' });
  });
});

describe('observeChild', () => {
  const resolve = (ref: string) => (ref === 'alpha' ? 'id-a' : null);

  it('reads the newest watch call on that child', () => {
    expect(observeChild([waitPart('id-a', { status: 'running' })], 'id-a', 100, resolve)).toBe('in-flight');
    expect(observeChild([waitPart('alpha', { result: '{"stillRunning":false}', updatedAt: 200 })], 'id-a', 100, resolve)).toBe('seen');
    expect(observeChild([waitPart('id-a', { result: '{"stillRunning":true}', updatedAt: 200 })], 'id-a', 100, resolve)).toBe('looping');
    expect(observeChild([waitPart('id-b', { status: 'running' })], 'id-a', 100, resolve)).toBeNull();
  });

  it('does not count a finished result from before this turn ended', () => {
    const old = waitPart('id-a', { result: '{"stillRunning":false}', updatedAt: 1_000 });
    expect(observeChild([old], 'id-a', 60_000, resolve)).toBeNull();
  });

  it('counts the orchestrator\'s own stop of a canceled turn as seen', () => {
    const stop = waitPart('id-a', {}, 'mcp__sideboard__stop_chat');
    const send = { ...waitPart('id-a', {}, 'mcp__sideboard__send_to_chat'), input: { ref: 'id-a', prompt: 'x' } } as MessagePart;
    expect(observeChild([stop], 'id-a', 100, resolve, { canceled: true })).toBe('seen');
    expect(observeChild([stop], 'id-a', 100, resolve)).toBeNull();
    expect(observeChild([send], 'id-a', 100, resolve, { canceled: true })).toBeNull();
  });
});
