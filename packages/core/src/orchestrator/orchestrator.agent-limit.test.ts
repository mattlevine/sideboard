import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activeAgentLimit } from '../store/agent-limits.js';
import { createEmptyThread, writeThread } from '../store/thread-store.js';
import type { Thread } from '../types/thread.js';

const spawnAgentTurn = vi.hoisted(() => vi.fn());

vi.mock('../agents/spawn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agents/spawn.js')>();
  return { ...actual, spawnAgentTurn };
});

import { Orchestrator } from './orchestrator.js';

/** A turn that writes `stderr` and exits `exitCode`, as `codex exec` does on `turn.failed`. */
function turn(exitCode: number, stderr: string[]) {
  return async (_thread: Thread, _input: unknown, onEvent: (e: { type: string; data: string }) => void) => {
    for (const data of stderr) onEvent({ type: 'stderr', data });
    return {
      pid: 0,
      kill: vi.fn(),
      done: Promise.resolve({
        exitCode,
        sessionId: null,
        assistantText: exitCode === 0 ? 'Done.' : '',
        parts: [],
        usage: null,
      }),
    };
  };
}

describe('a turn that fails on a usage limit', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-agent-limit-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    spawnAgentTurn.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function run(thread: Thread): Promise<void> {
    const orch = new Orchestrator() as unknown as {
      runTurn: (threadId: string, prompt: string) => Promise<void>;
    };
    await orch.runTurn(thread.id, 'review the change');
  }

  function seed(): Thread {
    mkdirSync(join(dataDir, 'wt'), { recursive: true });
    const thread = createEmptyThread({
      title: 'Review',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/fix',
      worktreePath: join(dataDir, 'wt'),
      repoPath: join(dataDir, 'repo'),
      agent: 'codex',
      status: 'idle',
    });
    writeThread(thread);
    return thread;
  }

  it('remembers the agent is limited, then forgets once a turn on it succeeds', async () => {
    const thread = seed();
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const when = `${tomorrow.toLocaleString('en-US', { month: 'short' })} ${tomorrow.getDate()}th, ${tomorrow.getFullYear()} 8:58 AM`;
    spawnAgentTurn.mockImplementation(
      turn(1, [`You’ve hit your usage limit. Try again at ${when}.`]),
    );
    await run(thread);
    expect(activeAgentLimit({ agent: 'codex' })?.until).toBe(
      new Date(tomorrow.getFullYear(), tomorrow.getMonth(), tomorrow.getDate(), 8, 58).toISOString(),
    );

    await new Promise((resolve) => setTimeout(resolve, 5));
    spawnAgentTurn.mockImplementation(turn(0, []));
    await run(thread);
    expect(activeAgentLimit({ agent: 'codex' })).toBeNull();
  });
});
