import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentTurnInput } from '../../agents/turn-input.js';
import { exportChatRecord } from '../../mirror/chat-record.js';
import { createEmptyThread, readThread, writeThread } from '../../store/thread-store.js';
import { fenceKey, readFence, updateFence } from './fence-file.js';
import { MacHandback, type HandbackIO } from './mac-handback.js';
import type { LeadRow } from './wire.js';

const spawnAgentTurn = vi.hoisted(() => vi.fn());

vi.mock('../../agents/spawn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../agents/spawn.js')>();
  return { ...actual, spawnAgentTurn };
});

import { Orchestrator } from '../../orchestrator/orchestrator.js';
import { MacLead } from './mac-lead.js';

/** The beat that says this Mac leads again, on the real queue drain, after a return whose answer was lost. */
describe('F11: the lead coming back to the Mac', () => {
  const WS = 'a'.repeat(32);
  let root: string;
  let prompts: string[];
  let orch: Orchestrator;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'lead-return-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', join(root, 'data'));
    vi.stubEnv('SIDEBOARD_CLOUD_DIR', join(root, 'cloud'));
    prompts = [];
    spawnAgentTurn.mockReset();
    spawnAgentTurn.mockImplementation(async (_adapter: unknown, input: AgentTurnInput) => {
      prompts.push(input.prompt);
      return { pid: 0, kill: () => {}, done: Promise.resolve({ exitCode: 0, sessionId: 's', assistantText: 'done', parts: [] }) };
    });
    orch = new Orchestrator({ maxConcurrent: 4 });
  });

  afterEach(async () => {
    await new Promise((r) => setTimeout(r, 200));
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  /** A checkout the cloud leads, and a Mac that hears on its next beat that it leads again. */
  function mac(handback: MacHandback, checkout: string) {
    const dir = join(root, 'cloud');
    updateFence((file) => void (file.workspaces[fenceKey(checkout)] = { id: WS, state: 'cloud', epoch: 2, path: checkout, roots: [] }), dir);
    const lead = new MacLead({
      dir: () => dir,
      host: () => 'host-entry',
      connected: () => true,
      request: async (command) => ({ type: 'lead', rid: (command as { rid: string }).rid, workspaces: [{ id: WS, leader: 'mac', epoch: 3, armable: false } as LeadRow] }),
      hostAway: async () => false,
      mirrored: () => [{ id: WS, path: checkout }],
      threads: () => [],
      turns: { own: () => false, stop: () => undefined, note: () => undefined, adopt: () => orch.adoptPersistedQueues() },
      startWatchdog: async () => {
        throw new Error('not here');
      },
      handback,
    });
    const fenced = () => readFence(dir).workspaces[fenceKey(checkout)]?.state;
    return { lead, fenced };
  }

  it('starts nothing before a chat stopped there reads as stopped here', async () => {
    const checkout = join(root, 'checkout');
    const made = createEmptyThread({ title: 'Fix it', sourceType: 'branch', sourceRef: 'main', branchName: 'feature', worktreePath: checkout, repoPath: join(root, 'repo'), agent: 'claude' });
    writeThread({ ...made, status: 'queued', queue: ['MAC queued'], queuePerson: [true], messages: [{ role: 'user', text: 'fix the thing', ts: '2026-01-01T00:00:00.000Z' }] });
    const record = exportChatRecord(readThread(made.id)!);
    const pkg = JSON.stringify({ v: 1, files: null, chats: [{ chatId: made.id, title: 'Fix it', record: { fields: { ...record.fields, queue: ['CLOUD queued'] }, messages: record.messages }, session: null, queued: ['CLOUD queued'], parked: true }] });
    // The host takes the Mac's word, and its answer is lost.
    const request: HandbackIO['request'] = async (command) => {
      const rid = (command as { rid: string }).rid;
      if (command.type === 'lead-take') return { rid, state: 'ready', package: 'p', parts: 1 };
      if (command.type === 'lead-part') return { rid, data: pkg };
      throw new Error('lead-done timed out');
    };
    const back = new MacHandback({ dir: () => join(root, 'settings'), request, configHome: () => join(root, 'claude'), turnRunning: () => false, audit: () => undefined, changed: () => undefined });
    await back.offer({ path: checkout, workspaceId: WS, epoch: 2, kept: false, since: Date.now() });
    expect(back.why(checkout)).toContain('timed out');

    const { lead, fenced } = mac(back, checkout);
    await lead.beat();
    await vi.waitFor(() => expect(fenced()).toBeUndefined());
    await new Promise((r) => setTimeout(r, 400));

    expect(prompts).toEqual([]);
    expect(readThread(made.id)).toMatchObject({ status: 'stopped', queue: ['CLOUD queued', 'MAC queued'] });
  });

  it('keeps the checkout held when the return cannot be finished, and tries again at the next beat', async () => {
    const checkout = join(root, 'checkout');
    let tries = 0;
    const settle = () => (++tries === 1 ? Promise.reject(new Error('disk full')) : Promise.resolve());
    const { lead, fenced } = mac({ settle, cards: () => ({}), unfinished: () => [], why: () => undefined, stuck: () => false } as unknown as MacHandback, checkout);

    await lead.beat();
    await new Promise((r) => setTimeout(r, 50));
    expect(fenced()).toBe('cloud');

    await lead.beat();
    await vi.waitFor(() => expect(fenced()).toBeUndefined());
  });
});
