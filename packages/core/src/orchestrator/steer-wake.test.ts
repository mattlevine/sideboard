import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asPerson } from '../store/person-turn.js';
import { createEmptyThread, listThreads, readThread, writeThread } from '../store/thread-store.js';
import type { AgentTurnInput } from '../agents/turn-input.js';
import type { Thread } from '../types/thread.js';
import type { WakeNotice } from './queued-wake.js';

const spawnAgentTurn = vi.hoisted(() => vi.fn());

vi.mock('../agents/spawn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agents/spawn.js')>();
  return { ...actual, spawnAgentTurn };
});

import { Orchestrator } from './orchestrator.js';
import { mayJoinSteer } from './steer-author.js';

/**
 * A person's message and a child's wake meet in one chat. On the real drain and
 * runTurn; only the agent is faked, and it never answers until told to.
 */
describe('a person’s steer beside a child wake', () => {
  let dataDir: string;
  let turns: Array<{ prompt: string; end: () => void }>;
  let orch: Orchestrator;
  /** A killed agent exits at once, unless a test holds it to send while it stops. */
  let slowExit: boolean;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-steer-wake-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    turns = [];
    slowExit = false;
    spawnAgentTurn.mockReset();
    spawnAgentTurn.mockImplementation(async (_adapter: unknown, input: AgentTurnInput) => {
      let end!: () => void;
      const done = new Promise((resolve) => {
        end = () => resolve({ exitCode: 0, sessionId: 's', assistantText: 'answered', parts: [] });
      });
      turns.push({ prompt: input.prompt, end });
      return { pid: 0, kill: slowExit ? () => undefined : end, done };
    });
    orch = new Orchestrator();
  });

  afterEach(async () => {
    for (const t of listThreads()) orch.stop(t.id, { notifyParent: false });
    for (const t of turns) t.end();
    await new Promise((r) => setTimeout(r, 400));
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const QUESTION = 'Am I supposed to click Start copying?';
  const WAKE = 'Sideboard: child worktree [Lid test] is blocked.';
  const notice: WakeNotice = {
    childId: 'child-1',
    label: 'child worktree [Lid test]',
    kind: 'blocked',
    text: 'Copying was never started',
    at: '2026-12-27T22:28:51.000Z',
    prompt: WAKE,
  };

  function lead(patch: Partial<Thread> = {}): Thread {
    mkdirSync(join(dataDir, 'global'), { recursive: true });
    const t = createEmptyThread({
      title: 'Lead',
      sourceType: 'orchestration',
      sourceRef: 'Coordinate',
      branchName: 'global',
      worktreePath: join(dataDir, 'global'),
      repoPath: '__global__',
      agent: 'claude',
    });
    Object.assign(t, patch);
    writeThread(t);
    return t;
  }

  const personSends = (id: string, text: string) =>
    asPerson(() => orch.send(id, text, { followUp: 'steer' }));
  const started = (count: number) =>
    vi.waitFor(() => expect(turns).toHaveLength(count), { timeout: 3000 });
  const userRows = (id: string) =>
    readThread(id)!.messages.filter((m) => m.role === 'user').map((m) => m.text);

  it('runs ahead of a wake that has not started, which keeps its own turn', async () => {
    const chat = lead({
      queue: [WAKE],
      status: 'queued',
      queuedWake: { id: 'w1', text: WAKE, children: [] },
    });

    await personSends(chat.id, QUESTION);
    await started(1);
    expect(turns[0]!.prompt).toContain(QUESTION);
    expect(turns[0]!.prompt).not.toContain(WAKE);
    expect(readThread(chat.id)!.queue).toEqual([WAKE]);
    turns[0]!.end();
    await started(2);
    expect(userRows(chat.id)).toEqual([QUESTION, WAKE]);
  });

  it('keeps its own row when it interrupts a wake turn the agent has not answered', async () => {
    const chat = lead();
    await orch.send(chat.id, '', { wake: [notice] });
    await started(1);

    await personSends(chat.id, QUESTION);
    await started(2);
    // One prompt for the agent, two rows in the chat.
    expect(turns[1]!.prompt.indexOf(WAKE)).toBeGreaterThanOrEqual(0);
    expect(turns[1]!.prompt.indexOf(WAKE)).toBeLessThan(turns[1]!.prompt.indexOf(QUESTION));
    expect(userRows(chat.id)).toEqual([WAKE, QUESTION]);
    expect(readThread(chat.id)!.queue).toEqual([]);

    // The wake was carried once, not onto every later turn.
    turns[1]!.end();
    await vi.waitFor(() => expect(readThread(chat.id)!.status).toBe('idle'), { timeout: 3000 });
    await personSends(chat.id, 'I clicked it');
    await started(3);
    expect(turns[2]!.prompt).not.toContain(WAKE);
    expect(userRows(chat.id)).toEqual([WAKE, QUESTION, 'I clicked it']);
  });

  it('keeps two messages sent over a wake turn in the order they were sent', async () => {
    slowExit = true;
    const chat = lead();
    await orch.send(chat.id, '', { wake: [notice] });
    await started(1);

    // The second is sent while the first still waits for the wake turn to stop.
    await personSends(chat.id, 'first');
    await personSends(chat.id, 'second');
    turns[0]!.end();
    await started(2);
    expect(userRows(chat.id)).toEqual([WAKE, 'first\nsecond']);
    expect(readThread(chat.id)!.queue).toEqual([]);
  });

  it('lets a steer interrupt when their waiting message was sent in queue mode', async () => {
    slowExit = true;
    const chat = lead();
    await orch.send(chat.id, '', { wake: [notice] });
    await started(1);

    await asPerson(() => orch.send(chat.id, 'after this turn', { followUp: 'queue' }));
    expect(readThread(chat.id)!.status).toBe('running');
    await personSends(chat.id, 'now');
    expect(readThread(chat.id)!.status).toBe('stopped');
    turns[0]!.end();
    await started(2);
    expect(turns[1]!.prompt).toContain(WAKE);
    expect(turns[1]!.prompt).not.toContain('after this turn');
    turns[1]!.end();
    await started(3);
    expect(turns[2]!.prompt).not.toContain(WAKE);
    expect(userRows(chat.id)).toEqual([WAKE, 'now', 'after this turn']);
  });

  it('still tells the agent the unanswered wake after a restart', async () => {
    // As the interrupt left it on disk; `orch` is a new process that never saw the steer.
    const chat = lead({
      queue: [QUESTION],
      queuePerson: [true],
      status: 'queued',
      unansweredPrompt: { prompt: WAKE, message: QUESTION },
    });

    orch.adoptPersistedQueues();
    await started(1);
    expect(turns[0]!.prompt.indexOf(WAKE)).toBeGreaterThanOrEqual(0);
    expect(turns[0]!.prompt.indexOf(WAKE)).toBeLessThan(turns[0]!.prompt.indexOf(QUESTION));
    await vi.waitFor(() => expect(readThread(chat.id)!.unansweredPrompt).toBeNull());
    expect(userRows(chat.id)).toEqual([QUESTION]);
  });

  it('keeps the unanswered wake for the retry when the agent does not start', async () => {
    const chat = lead({
      queue: [QUESTION],
      queuePerson: [true],
      status: 'queued',
      unansweredPrompt: { prompt: WAKE, message: QUESTION },
    });
    spawnAgentTurn.mockRejectedValueOnce(new Error('spawn failed'));

    orch.adoptPersistedQueues();
    await started(1);
    expect(spawnAgentTurn).toHaveBeenCalledTimes(2);
    expect(turns[0]!.prompt).toContain(WAKE);
    await vi.waitFor(() => expect(readThread(chat.id)!.unansweredPrompt).toBeNull());
  });

  it('keeps a Sideboard notice behind the person’s queued message', async () => {
    const chat = lead({ queue: [QUESTION], queuePerson: [true], status: 'queued' });

    await orch.send(chat.id, 'Sideboard: child worktree stopped before finishing.', {
      followUp: 'steer',
    });
    await started(1);
    expect(turns[0]!.prompt).toContain(QUESTION);
    expect(turns[0]!.prompt).not.toContain('stopped before finishing');
    expect(userRows(chat.id)).toEqual([QUESTION]);
  });

  it('joins only prompts the same side wrote', () => {
    const join = (open: string, openIsPerson: boolean | undefined, prompt: string, fromPerson: boolean) =>
      mayJoinSteer({ open, openIsPerson, prompt, fromPerson });
    expect(join('Work on issue A', true, 'And B', true)).toBe(true);
    expect(join('Work on issue A', false, 'And B', false)).toBe(true);
    expect(join(WAKE, false, QUESTION, true)).toBe(false);
    expect(join(WAKE, undefined, QUESTION, false)).toBe(false);
    expect(join('Goal from an agent', false, QUESTION, true)).toBe(false);
    expect(join(QUESTION, true, WAKE, false)).toBe(false);
  });
});
