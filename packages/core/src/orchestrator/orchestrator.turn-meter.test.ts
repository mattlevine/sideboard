import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEmptyThread, readThread, writeThread } from '../store/thread-store.js';
import type { Thread } from '../types/thread.js';
import type { AgentTurnInput } from '../agents/turn-input.js';

const spawnAgentTurn = vi.hoisted(() => vi.fn());

vi.mock('../agents/spawn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agents/spawn.js')>();
  return { ...actual, spawnAgentTurn };
});

import { Orchestrator } from './orchestrator.js';

const AGENTS: Thread['agent'][] = ['claude', 'codex', 'opencode', 'cursor', 'brightsy', 'acp'];

describe('every turn starts with the meter', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-turn-meter-orch-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    spawnAgentTurn.mockReset();
    spawnAgentTurn.mockResolvedValue({
      pid: 0,
      kill: vi.fn(),
      done: Promise.resolve({
        exitCode: 0,
        sessionId: 'session-1',
        assistantText: 'done',
        parts: [],
        usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.25 },
      }),
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it.each(AGENTS)('%s: fresh and resumed turns, never in the chat', async (agent) => {
    mkdirSync(join(dataDir, 'wt'), { recursive: true });
    const thread = createEmptyThread({
      title: 'Meter',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/meter',
      worktreePath: join(dataDir, 'wt'),
      repoPath: join(dataDir, 'repo'),
      agent,
      status: 'idle',
    });
    writeThread(thread);
    const orch = new Orchestrator();
    const run = (prompt: string) =>
      (orch as unknown as { runTurn: (id: string, prompt: string) => Promise<void> }).runTurn(
        thread.id,
        prompt,
      );

    await run('first ask');
    await run('second ask');

    const sent = spawnAgentTurn.mock.calls.map((c) => c[1] as AgentTurnInput);
    expect(sent).toHaveLength(2);
    expect(sent[0]!.prompt.startsWith("Turn meter: 0s since this chat's first prompt; this chat's recorded spend: none yet.\n\n")).toBe(true);
    expect(sent[1]!.prompt).toMatch(/^Turn meter: \d+s since this chat's first prompt; this chat's recorded spend: \$0\.25\.\n\n/);
    // A clock in the system prompt would miss the provider cache every turn.
    expect(sent[1]!.systemPrompt ?? '').not.toContain('Turn meter');
    expect(readThread(thread.id)!.messages.some((m) => m.text.includes('Turn meter'))).toBe(false);
    expect(orch.getTurnResult(thread.id).sinceFirstPromptMs).toBeGreaterThanOrEqual(0);
  });
});
