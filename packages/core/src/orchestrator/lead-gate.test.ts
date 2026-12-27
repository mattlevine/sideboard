import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentTurnInput } from '../agents/turn-input.js';
import { fenceKey, keepWorkingHere, readFence, updateFence, type FenceState } from '../cloud/lead/fence-file.js';
import { recordPersonSend } from '../store/person-send.js';
import { asPerson } from '../store/person-turn.js';
import { createEmptyThread, listThreads, readThread, writeThread } from '../store/thread-store.js';
import type { Thread } from '../types/thread.js';

const spawnAgentTurn = vi.hoisted(() => vi.fn());

vi.mock('../agents/spawn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agents/spawn.js')>();
  return { ...actual, spawnAgentTurn };
});

import { Orchestrator } from './orchestrator.js';

/** F11's gate on the real drain: nothing starts in a checkout this Mac does not lead now. */
describe('who leads, at the start of a turn', () => {
  let dataDir: string;
  let prompts: string[];
  let orch: Orchestrator;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-lead-gate-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    vi.stubEnv('SIDEBOARD_CLOUD_DIR', join(dataDir, 'cloud'));
    prompts = [];
    spawnAgentTurn.mockReset();
    spawnAgentTurn.mockImplementation(async (_adapter: unknown, input: AgentTurnInput) => {
      prompts.push(input.prompt);
      return { pid: 0, kill: () => {}, done: Promise.resolve({ exitCode: 0, sessionId: 's', assistantText: 'done', parts: [] }) };
    });
    orch = new Orchestrator({ maxConcurrent: 4 });
  });

  afterEach(async () => {
    for (const t of listThreads()) orch.stop(t.id, { notifyParent: false });
    await new Promise((r) => setTimeout(r, 200));
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function chat(title: string): Thread {
    mkdirSync(join(dataDir, title), { recursive: true });
    const t = createEmptyThread({ title, sourceType: 'branch', sourceRef: 'main', branchName: `thread/${title}`, worktreePath: join(dataDir, title), repoPath: join(dataDir, 'repo'), agent: 'claude' });
    writeThread(t);
    return t;
  }

  const fence = (thread: Thread, state: FenceState) =>
    updateFence((file) => void (file.workspaces[fenceKey(thread.worktreePath)] = { id: 'w', state, epoch: 1, path: thread.worktreePath, roots: [] }));
  const unfence = () => updateFence((file) => void (file.workspaces = {}));
  const ran = (marker: string) => prompts.some((p) => p.includes(marker));
  const starts = (marker: string) => vi.waitFor(() => expect(ran(marker), marker).toBe(true), { timeout: 3000 });
  const quiet = () => new Promise((r) => setTimeout(r, 400));
  async function personSends(thread: Thread, text: string): Promise<void> {
    recordPersonSend(thread, text);
    await asPerson(() => orch.send(thread.id, text, { followUp: 'queue' }));
  }

  it('queues everything for a workspace the cloud leads, the person’s messages too, until it is back', async () => {
    const held = chat('held');
    const other = chat('other');
    fence(held, 'cloud');
    await orch.send(held.id, 'AGENT for held');
    await personSends(held, 'PERSON for held');
    await orch.send(other.id, 'AGENT for other');
    await starts('AGENT for other');
    await quiet();
    expect(ran('AGENT for held')).toBe(false);
    expect(ran('PERSON for held')).toBe(false);
    expect(readThread(held.id)!.queue.length).toBe(2);

    unfence();
    orch.adoptPersistedQueues();
    await starts('AGENT for held');
    await starts('PERSON for held');
  });

  it('holds everything queued on a cut-off Mac, the person’s too, until something done now keeps working here', async () => {
    const t = chat('cut');
    fence(t, 'unconfirmed');
    await orch.send(t.id, 'AGENT follow-up');
    const mine = chat('mine');
    fence(mine, 'unconfirmed');
    // Queued as the person's: from the desktop, the phone, Slack or the cloud alike, that lifts nothing.
    await personSends(mine, 'PERSON queued');
    await quiet();
    expect(prompts).toEqual([]);
    expect(readFence().workspaces[fenceKey(mine.worktreePath)]?.state).toBe('unconfirmed');

    expect(keepWorkingHere(mine.worktreePath)).toBe(true);
    orch.adoptPersistedQueues();
    await starts('PERSON queued');
    expect(ran('AGENT follow-up')).toBe(false);
  });
});
