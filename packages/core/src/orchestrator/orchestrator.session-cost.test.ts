import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeAdapter } from '../agents/claude.js';
import { createEmptyThread, readThread, writeThread } from '../store/thread-store.js';
import { Orchestrator } from './orchestrator.js';

/** Stands in for `claude -p`: one result line whose cost is the session total. */
const result = (totalCostUsd: number) =>
  `console.log(${JSON.stringify(
    JSON.stringify({
      type: 'result',
      result: 'done',
      total_cost_usd: totalCostUsd,
      usage: { input_tokens: 10, output_tokens: 4 },
    }),
  )})`;

const LOST_SESSION = "console.error('No conversation found with session ID: gone'); process.exit(1)";

describe('turn cost from a Claude session total', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-session-cost-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    vi.stubEnv('HOME', dataDir);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  /** A chat whose saved session has spent $0.25. */
  async function runNextTurn(script: (sessionId: string | null) => string) {
    mkdirSync(join(dataDir, 'wt'), { recursive: true });
    const chat = createEmptyThread({
      title: 'chat',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/chat',
      worktreePath: join(dataDir, 'wt'),
      repoPath: join(dataDir, 'repo'),
      agent: 'claude',
      status: 'idle',
    });
    chat.sessionId = 'saved';
    chat.messages = [
      {
        role: 'agent',
        text: 'earlier',
        ts: '2026-01-01T00:00:00.000Z',
        usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.25, sessionCostUsd: 0.25 },
      },
    ];
    writeThread(chat);
    const buildTurn = vi.spyOn(claudeAdapter, 'buildTurn').mockImplementation(async (thread) => ({
      file: process.execPath,
      args: ['-e', script(thread.sessionId)],
      cwd: thread.worktreePath,
    }));
    const orch = new Orchestrator() as unknown as {
      runTurn: (threadId: string, prompt: string) => Promise<void>;
    };
    await orch.runTurn(chat.id, 'go on');
    return { turns: buildTurn.mock.calls.length, usage: readThread(chat.id)?.messages.at(-1)?.usage };
  }

  it('bills a resumed session only what the turn added', async () => {
    const { turns, usage } = await runNextTurn(() => result(0.65));
    expect(turns).toBe(1);
    expect(usage?.costUsd).toBeCloseTo(0.4);
  });

  it('bills the fresh-session retry in full', async () => {
    const { turns, usage } = await runNextTurn((sessionId) => (sessionId ? LOST_SESSION : result(0.4)));
    expect(turns).toBe(2);
    expect(usage?.costUsd).toBeCloseTo(0.4);
  });
}, 60_000);
