import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentTurnInput } from '../agents/turn-input.js';
import { createGlobalChat } from '../store/global-workspace.js';
import { globalAgentCwd } from '../store/paths.js';
import { listThreads } from '../store/thread-store.js';

const spawnAgentTurn = vi.hoisted(() => vi.fn());

vi.mock('../agents/spawn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agents/spawn.js')>();
  return { ...actual, spawnAgentTurn };
});

import { ensureGlobalCoordinatorCwd } from './coordinator-prompt.js';
import { Orchestrator } from './orchestrator.js';

/** Every Global chat runs in one directory, so a file there must not be about one of them. */
describe('the shared orchestration cwd', () => {
  let dataDir: string;
  let prompts: string[];
  let orch: Orchestrator;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-shared-cwd-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    prompts = [];
    spawnAgentTurn.mockReset();
    spawnAgentTurn.mockImplementation(async (_thread: unknown, input: AgentTurnInput) => {
      prompts.push(input.prompt);
      return {
        pid: 0,
        kill: () => undefined,
        done: Promise.resolve({ exitCode: 0, sessionId: 's', assistantText: 'done', parts: [] }),
      };
    });
    orch = new Orchestrator({ maxConcurrent: 1 });
  });

  afterEach(async () => {
    for (const t of listThreads()) orch.stop(t.id, { notifyParent: false });
    await new Promise((r) => setTimeout(r, 400));
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  /** Every file at the top of the cwd: the instruction files any chat's harness loads. */
  const sharedFiles = () =>
    readdirSync(globalAgentCwd(), { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => readFileSync(join(globalAgentCwd(), e.name), 'utf8'))
      .join('\n');

  it('gives each chat its own id in the turn reminder and puts neither in a file', async () => {
    const lead = createGlobalChat({ title: 'First', sourceRef: 'first goal' });
    const sub = createGlobalChat({ title: 'Second', sourceRef: 'second goal' });

    for (const [n, chat] of [lead, sub].entries()) {
      await orch.send(chat.id, 'go');
      await vi.waitFor(() => expect(prompts).toHaveLength(n + 1), { timeout: 10_000 });

      const other = chat === lead ? sub : lead;
      expect(prompts[n]).toContain(`parentChatId="${chat.id}"`);
      expect(prompts[n]).not.toContain(other.id);
      expect(sharedFiles()).toContain('# Sideboard Orchestration');
      expect(sharedFiles()).not.toContain(lead.id);
      expect(sharedFiles()).not.toContain(sub.id);
    }
  }, 30_000);

  it('drops the id an earlier build left in AGENTS.md', () => {
    const stale = '3f2602fc-1111-4222-8333-444444444444';
    const dir = ensureGlobalCoordinatorCwd();
    writeFileSync(
      join(dir, 'AGENTS.md'),
      `Your orchestration chat id is \`${stale}\`. Pass parentChatId="${stale}" on create_workspace, or omit it.\n`,
    );
    ensureGlobalCoordinatorCwd();
    expect(sharedFiles()).not.toContain(stale);
    expect(sharedFiles()).not.toContain('orchestration chat id');
  });
});
