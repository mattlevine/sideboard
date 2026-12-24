import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordPersonSend } from '../store/person-send.js';
import { asPerson } from '../store/person-turn.js';
import { createEmptyThread, listThreads, readThread, writeThread } from '../store/thread-store.js';
import type { AgentTurnInput } from '../agents/turn-input.js';
import type { Thread } from '../types/thread.js';

const spawnAgentTurn = vi.hoisted(() => vi.fn());

vi.mock('../agents/spawn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agents/spawn.js')>();
  return { ...actual, spawnAgentTurn };
});

import { Orchestrator } from './orchestrator.js';

/** Turn slots (docs/system/agent-orchestration.md), on the real drain and runTurn; only the agent is faked. */
describe('turn slots', () => {
  let dataDir: string;
  let turns: Array<{ prompt: string; end: () => void }>;
  let orch: Orchestrator;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-turn-slots-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    turns = [];
    spawnAgentTurn.mockReset();
    spawnAgentTurn.mockImplementation(async (_adapter: unknown, input: AgentTurnInput) => {
      let end!: () => void;
      const done = new Promise((resolve) => {
        end = () => resolve({ exitCode: 0, sessionId: 's', assistantText: 'done', parts: [] });
      });
      turns.push({ prompt: input.prompt, end });
      return { pid: 0, kill: end, done };
    });
    orch = new Orchestrator({ maxConcurrent: 1 });
  });

  afterEach(async () => {
    for (const t of listThreads()) orch.stop(t.id, { notifyParent: false });
    for (const t of turns) t.end();
    await tick(400);
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

  function chat(title: string, patch: Partial<Thread> = {}): Thread {
    mkdirSync(join(dataDir, title), { recursive: true });
    const t = createEmptyThread({
      title,
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: `thread/${title}`,
      worktreePath: join(dataDir, title),
      repoPath: join(dataDir, 'repo'),
      agent: 'claude',
    });
    Object.assign(t, patch);
    writeThread(t);
    return t;
  }
  const orchestrator = (title: string) => chat(title, { sourceType: 'orchestration', repoPath: '__global__' });

  /** The turn whose agent was handed `marker`, once it starts. */
  const turnFor = (marker: string) => turns.find((t) => t.prompt.includes(marker));
  const started = (marker: string) =>
    vi.waitFor(() => expect(turnFor(marker), marker).toBeDefined(), { timeout: 3000 });

  /** A worker turn an agent asked for holds the only slot. */
  async function fillSlots(): Promise<void> {
    await orch.send(chat('busy').id, 'HOLD the slot');
    await started('HOLD the slot');
  }

  /** What the desktop, phone, and Needs you send paths do. */
  async function personSends(thread: Thread, text: string): Promise<void> {
    recordPersonSend(thread, text);
    await asPerson(() => orch.send(thread.id, text, { followUp: 'queue' }));
  }

  it('a message the person sends starts while agent turns hold every slot', async () => {
    await fillSlots();
    const lead = orchestrator('lead');
    const worker = chat('worker');
    const other = chat('other');
    await orch.send(other.id, 'AGENT follow-up');
    await personSends(lead, 'PERSON to the lead');
    await personSends(worker, 'PERSON from the phone');

    await started('PERSON to the lead');
    await started('PERSON from the phone');
    expect(turnFor('AGENT follow-up')).toBeUndefined();
    expect(readThread(other.id)!.status).toBe('queued');
  });

  it('an orchestrator’s turn holds no slot, so the child it waits on starts', async () => {
    const lead = orchestrator('lead');
    await orch.send(lead.id, 'LEAD work');
    await started('LEAD work');
    const child = chat('child', { parentThreadId: lead.id });
    // What the lead does inside its turn: send_to_chat, then wait_for_turn.
    await orch.send(child.id, 'CHILD task');
    const waited = orch.waitForTurn(child.id, 5000);
    await started('CHILD task');
    turnFor('CHILD task')!.end();
    expect((await waited).status).toBe('idle');
    expect(readThread(lead.id)!.status).toBe('running');
  });

  it('an orchestrator turn an agent asked for still waits while worker turns fill the slots', async () => {
    await fillSlots();
    await orch.send(orchestrator('lead').id, 'NOTICE for the lead', { followUp: 'queue' });
    await tick(600);
    expect(turnFor('NOTICE for the lead')).toBeUndefined();
    turnFor('HOLD the slot')!.end();
    await started('NOTICE for the lead');
  });

  it('the person’s message takes the agent prompts queued ahead of it along', async () => {
    await fillSlots();
    const worker = chat('worker');
    await orch.send(worker.id, 'AGENT first');
    await tick(300);
    await personSends(worker, 'PERSON second');

    await started('AGENT first');
    turnFor('AGENT first')!.end();
    await started('PERSON second');
  });

  it('the mark is spent with the turn: the same text from an agent waits again', async () => {
    await fillSlots();
    const worker = chat('worker');
    await personSends(worker, 'Commit and push.');
    await started('Commit and push.');
    turnFor('Commit and push.')!.end();
    await vi.waitFor(() => expect(readThread(worker.id)!.status).toBe('idle'));
    expect(readThread(worker.id)!.queuePerson).toBeUndefined();

    await orch.send(worker.id, 'Commit and push.');
    await tick(600);
    expect(readThread(worker.id)!.status).toBe('queued');
  });

  it('removing the person’s queued message takes its priority with it', async () => {
    await fillSlots();
    const worker = chat('worker');
    await personSends(worker, 'PERSON first');
    await started('PERSON first');
    await personSends(worker, 'continue'); // queued behind the running turn
    await orch.removeQueuedMessage(worker.id, 0);
    turnFor('PERSON first')!.end();
    await vi.waitFor(() => expect(readThread(worker.id)!.status).toBe('idle'));

    await orch.send(worker.id, 'AGENT says\ncontinue');
    await tick(600);
    expect(turnFor('AGENT says')).toBeUndefined();
    expect(readThread(worker.id)!.status).toBe('queued');
  });

  it('a matching agent prompt behind the person’s message still waits', async () => {
    await fillSlots();
    const worker = chat('worker');
    await personSends(worker, 'PERSON first');
    await started('PERSON first');
    // Both queue behind the running turn.
    await personSends(worker, 'continue');
    await orch.send(worker.id, 'continue');

    turnFor('PERSON first')!.end();
    await vi.waitFor(() => expect(turns).toHaveLength(3), { timeout: 3000 }); // busy, first, the person’s continue
    turns[2]!.end();
    await tick(600);
    expect(turns).toHaveLength(3);
    expect(readThread(worker.id)!.queue).toEqual(['continue']);
  });

  it('a queued agent prompt the person edits starts without a slot', async () => {
    await fillSlots();
    const worker = chat('worker');
    await orch.send(worker.id, 'AGENT draft');
    await asPerson(() => orch.editQueuedMessage(worker.id, 0, 'PERSON rewrite'));
    await started('PERSON rewrite');
  });

  it('only the first send inside asPerson is the person’s', async () => {
    await fillSlots();
    const worker = chat('worker');
    const other = chat('other');
    await asPerson(async () => {
      await orch.send(worker.id, 'PERSON once');
      await orch.send(other.id, 'AGENT after it');
    });
    await started('PERSON once');
    await tick(600);
    expect(turnFor('AGENT after it')).toBeUndefined();
  });

  it('a queued agent prompt the person sends now starts without a slot', async () => {
    await fillSlots();
    const worker = chat('worker');
    await orch.send(worker.id, 'AGENT parked');
    await tick(300);
    expect(turnFor('AGENT parked')).toBeUndefined();
    // Desktop "Send now" (person-send-ipc).
    await asPerson(() => orch.sendQueuedMessageNow(worker.id, 0));
    await started('AGENT parked');
  });
});
