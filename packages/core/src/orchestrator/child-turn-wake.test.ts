import { describe, expect, it } from 'vitest';
import { createEmptyThread } from '../store/thread-store.js';
import { GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';
import type { MessagePart, Thread } from '../types/thread.js';
import { ChildTurnWakes, CHILD_WAKE_COALESCE_MS, observeChild, type ChildTurnWakeHost } from './child-turn-wake.js';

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
      { role: 'agent', text: 'Done: PR #12 is open.', ts: '2026-12-13T10:05:00.000Z' },
    ],
    ...patch,
  };
}

function waitPart(ref: string, patch: Partial<Extract<MessagePart, { type: 'tool' }>>): MessagePart {
  return {
    type: 'tool',
    id: `t-${ref}-${patch.status}`,
    name: 'mcp__sideboard__wait_for_turn',
    input: { ref },
    status: 'done',
    ...patch,
  } as MessagePart;
}

/** A fake desktop host: in-memory chats, manual timers, recorded sends. */
function harness(threads: Thread[]) {
  const byId = new Map(threads.map((t) => [t.id, t]));
  const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
  const sends: Array<{ id: string; prompt: string; followUp: string }> = [];
  const running = new Set<string>();
  const live = new Map<string, MessagePart[]>();
  let clock = 1_000_000;
  const host: ChildTurnWakeHost = {
    find: (id) => byId.get(id) ?? null,
    resolveRef: (ref) => (byId.has(ref) ? ref : [...byId.values()].find((t) => t.title === ref)?.id ?? null),
    isRunning: (t) => running.has(t.id),
    liveParts: (id) => live.get(id) ?? [],
    send: async (id, prompt, opts) => {
      sends.push({ id, prompt, followUp: opts.followUp });
    },
    haltFollowUp: () => 'steer',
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
  const fire = () => {
    for (const t of timers.splice(0)) if (t.live) t.fn();
  };
  return {
    wakes: new ChildTurnWakes(host),
    sends,
    running,
    live,
    put: (t: Thread) => byId.set(t.id, t),
    tick: (ms: number) => {
      clock += ms;
    },
    timers,
    fire,
    now: () => clock,
  };
}

describe('child turn wakes', () => {
  it('coalesces children that finish within the window into one queued wake', () => {
    const lead = orch('Lead');
    const a = worker('alpha', lead);
    const b = worker('bravo', lead);
    const h = harness([lead, a, b]);
    h.wakes.turnEnded(a.id);
    h.tick(3_000);
    h.wakes.turnEnded(b.id);
    expect(h.timers.filter((t) => t.live)).toHaveLength(1);
    expect(h.timers[0]!.ms).toBe(CHILD_WAKE_COALESCE_MS);
    expect(h.sends).toHaveLength(0);
    h.fire();
    expect(h.sends).toHaveLength(1);
    expect(h.sends[0]).toMatchObject({ id: lead.id, followUp: 'queue' });
    expect(h.sends[0]!.prompt).toContain('2 chats you own finished their turns');
    expect(h.sends[0]!.prompt).toContain(`sideboard://chat/${a.id}`);
    expect(h.sends[0]!.prompt).toContain(`sideboard://chat/${b.id}`);
  });

  it('does not wake for a stopped child or one that asked the person', () => {
    const lead = orch('Lead');
    const stopped = worker('stopped', lead, { status: 'stopped' });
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
    const h = harness([lead, stopped, asked]);
    h.wakes.turnEnded(stopped.id);
    h.wakes.turnEnded(asked.id);
    expect(h.wakes.pendingFor(lead.id)).toEqual([]);
  });

  it('never wakes for a turn the orchestrator is waiting on with wait_for_turn', () => {
    const lead = orch('Lead');
    const a = worker('alpha', lead);
    const h = harness([lead, a]);
    h.running.add(lead.id);
    h.live.set(lead.id, [waitPart(a.id, { status: 'running', startedAt: h.now() - 5_000 })]);
    h.wakes.turnEnded(a.id);
    h.fire();
    expect(h.sends).toHaveLength(0);
    expect(h.wakes.pendingFor(lead.id)).toEqual([]);
  });

  it('holds a completed turn while the orchestrator runs, then wakes only if its turn did not read it', () => {
    const lead = orch('Lead');
    const a = worker('alpha', lead);
    const b = worker('bravo', lead);
    const h = harness([lead, a, b]);
    h.running.add(lead.id);
    h.wakes.turnEnded(a.id);
    h.wakes.turnEnded(b.id);
    h.fire();
    expect(h.sends).toHaveLength(0);
    expect(h.wakes.pendingFor(lead.id)).toEqual([a.id, b.id]);
    // The orchestrator's turn ends having read alpha's finished turn, not bravo's.
    h.running.delete(lead.id);
    h.tick(1_000);
    h.put({
      ...lead,
      messages: [
        {
          role: 'agent',
          text: 'Alpha is done.',
          ts: '2026-12-13T10:06:00.000Z',
          parts: [waitPart(a.id, { result: '{"id":"x","stillRunning":false}', updatedAt: h.now() })],
        },
      ],
    });
    h.wakes.turnEnded(lead.id);
    h.fire();
    expect(h.sends).toHaveLength(1);
    expect(h.sends[0]!.prompt).toContain(`sideboard://chat/${b.id}`);
    expect(h.sends[0]!.prompt).not.toContain(`sideboard://chat/${a.id}`);
    expect(h.sends[0]!.prompt).toContain('finished its turn (completed)');
  });

  it('sends a failure now, with the halt follow-up, unless the wait loop is on that child', () => {
    const lead = orch('Lead');
    const a = worker('alpha', lead, { status: 'error', lastError: 'exit 1' });
    const b = worker('bravo', lead, { status: 'error', lastError: 'quota' });
    const h = harness([lead, a, b]);
    h.running.add(lead.id);
    h.live.set(lead.id, [waitPart(b.id, { result: '{"stillRunning":true}', updatedAt: h.now() })]);
    void h.wakes.childHalted(a, lead.id, 'Sideboard: child worktree alpha error before finishing');
    void h.wakes.childHalted(b, lead.id, 'Sideboard: child worktree bravo error before finishing');
    h.fire();
    expect(h.sends).toEqual([
      { id: lead.id, prompt: 'Sideboard: child worktree alpha error before finishing', followUp: 'steer' },
    ]);
    // Bravo's next wait_for_turn returns the failure; until then it stays pending.
    expect(h.wakes.pendingFor(lead.id)).toEqual([b.id]);
  });

  it('attributes a Review chat to the orchestrator that requested it', () => {
    const owner = orch('Owner');
    const lead = orch('Lead');
    const review = worker('Review', owner, { reviewRequestedBy: lead.id });
    const h = harness([owner, lead, review]);
    h.wakes.turnEnded(review.id);
    h.fire();
    expect(h.sends).toHaveLength(1);
    expect(h.sends[0]!.id).toBe(lead.id);
    expect(h.sends[0]!.prompt).toContain(`review [Review](sideboard://chat/${review.id}) you requested`);
  });

  it('leaves completed turns to the deferred-report rule for a Slack coordinator', () => {
    const slack = { ...orch('Slack'), sourceRef: 'slack:T1:U1' };
    const a = worker('alpha', slack);
    const h = harness([slack, a]);
    h.wakes.turnEnded(a.id);
    expect(h.wakes.pendingFor(slack.id)).toEqual([]);
  });

  it('drops pending turn ends once a started turn carried them in its digest', () => {
    const lead = orch('Lead');
    const a = worker('alpha', lead);
    const h = harness([lead, a]);
    h.running.add(lead.id);
    h.wakes.turnEnded(a.id);
    h.tick(10);
    h.wakes.turnStarted(lead.id);
    h.running.delete(lead.id);
    h.fire();
    expect(h.sends).toHaveLength(0);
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
});
