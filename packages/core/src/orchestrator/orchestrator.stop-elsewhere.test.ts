import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEmptyThread, readThread, writeThread } from '../store/thread-store.js';
import type { Thread } from '../types/thread.js';

const spawnAgentTurn = vi.hoisted(() => vi.fn());
const syncThreadBranchFromGit = vi.hoisted(() => vi.fn(async (_id: string): Promise<void> => undefined));

vi.mock('../agents/spawn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agents/spawn.js')>();
  return { ...actual, spawnAgentTurn };
});

vi.mock('../threads/sync-branch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../threads/sync-branch.js')>();
  return { ...actual, syncThreadBranchFromGit };
});

import { archiveClearingFollowUps } from '../git/worktree-leftovers.js';
import { Orchestrator } from './orchestrator.js';
import { writeCrashStop } from './stop-reason.js';

/** What the Claude runner printed on the phone: a benign SDK warning, not the failure. */
const SDK_WARNING = [
  "(node:5723) [CLAUDE_SDK_CAN_USE_TOOL_SHADOWED] Warning: canUseTool will not be invoked: permissionMode 'bypassPermissions' auto-approves every tool call (except explicit deny rules) before the callback is consulted. To gate every tool call, use a PreToolUse hook instead.",
  '(Use `node --trace-warnings ...` to show where the warning was created)',
];

const REASON = 'The plan requires a different-harness review';

type Emit = (e: { type: string; data: string }) => void;

/** The error the chat shows: lastError, or the failure bubble when that already explains it. */
function shownError(thread: Thread | null): string {
  const bubble = [...(thread?.messages ?? [])].reverse().find((m) => m.role === 'agent')?.text ?? '';
  return [thread?.lastError ?? '', bubble].join('\n');
}

function turnThat(opts: { stderr: string[]; exitCode: number; whileRunning?: (threadId: string) => void }) {
  return async (thread: Thread, _input: unknown, onEvent: Emit) => {
    for (const line of opts.stderr) onEvent({ type: 'stderr', data: line });
    const done = new Promise((resolve) => {
      setTimeout(() => {
        opts.whileRunning?.(thread.id);
        resolve({ exitCode: opts.exitCode, sessionId: null, assistantText: '', parts: [], usage: null });
      }, 5);
    });
    return { pid: 0, kill: vi.fn(), done };
  };
}

describe('a turn stopped by another process', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-stop-elsewhere-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    spawnAgentTurn.mockReset();
    syncThreadBranchFromGit.mockReset();
    syncThreadBranchFromGit.mockImplementation(async () => undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function seed(agent: Thread['agent'] = 'claude'): Thread {
    mkdirSync(join(dataDir, 'wt'), { recursive: true });
    const thread = createEmptyThread({
      title: 'Review',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/review',
      worktreePath: join(dataDir, 'wt'),
      repoPath: join(dataDir, 'repo'),
      agent,
      status: 'idle',
    });
    writeThread(thread);
    return thread;
  }

  function runTurn(orch: Orchestrator, threadId: string): Promise<void> {
    return (orch as unknown as { runTurn: (id: string, prompt: string) => Promise<void> }).runTurn(
      threadId,
      'review the PR',
    );
  }

  it('keeps the stop reason, not the trailing stderr warning', async () => {
    const thread = seed();
    // The Lead's MCP stdio process owns no turn handle: it writes the stop
    // and signals the pid the desktop owns.
    const lead = new Orchestrator();
    spawnAgentTurn.mockImplementation(
      turnThat({
        stderr: SDK_WARNING,
        exitCode: 130,
        whileRunning: (id) => lead.stop(id, { clearQueue: true, notifyParent: false, reason: REASON }),
      }),
    );

    await runTurn(new Orchestrator(), thread.id);

    const after = readThread(thread.id);
    expect(after?.status).toBe('stopped');
    expect(after?.lastError).toBe(REASON);
    expect(JSON.stringify(after?.messages ?? [])).not.toContain('(node:');
    expect(spawnAgentTurn).toHaveBeenCalledTimes(1);
  });

  it('still shows a real crash, without the Node warning', async () => {
    const thread = seed();
    spawnAgentTurn.mockImplementation(
      turnThat({ stderr: [...SDK_WARNING, 'claude-runner: API Error: 500 overloaded'], exitCode: 1 }),
    );

    await runTurn(new Orchestrator(), thread.id);

    const after = readThread(thread.id);
    expect(after?.status).toBe('error');
    expect(shownError(after)).toContain('API Error: 500 overloaded');
    expect(shownError(after)).not.toContain('(node:');
    expect(shownError(after)).not.toContain('--trace-warnings');
  });

  it('a crash reclaimed from outside ("Process died") is still a crash', async () => {
    const thread = seed();
    spawnAgentTurn.mockImplementation(
      turnThat({
        stderr: ['claude-runner: API Error: 500 overloaded'],
        exitCode: 1,
        whileRunning: (id) => writeCrashStop(id, 'Process died (agent exited)'),
      }),
    );

    await runTurn(new Orchestrator(), thread.id);

    const after = readThread(thread.id);
    expect(after?.status).toBe('error');
    expect(shownError(after)).toContain('API Error: 500 overloaded');
  });

  it('a stop_chat reason that reads like a crash note is still a stop', async () => {
    const thread = seed();
    const reason = 'Process died in review; rerun on Codex';
    const lead = new Orchestrator();
    spawnAgentTurn.mockImplementation(
      turnThat({ stderr: SDK_WARNING, exitCode: 130, whileRunning: (id) => lead.stop(id, { notifyParent: false, reason }) }),
    );

    await runTurn(new Orchestrator(), thread.id);

    expect(readThread(thread.id)?.status).toBe('stopped');
    expect(readThread(thread.id)?.lastError).toBe(reason);
  });

  it('a stop during the automatic retry ends stopped with its reason', async () => {
    const thread = seed('cursor');
    const lead = new Orchestrator();
    // First run dies before replying (retryable); the stop lands while the retry runs.
    spawnAgentTurn.mockImplementationOnce(
      turnThat({ stderr: ['Cursor run failed: Cursor stopped responding before it replied'], exitCode: 2 }),
    );
    spawnAgentTurn.mockImplementationOnce(
      turnThat({
        stderr: SDK_WARNING,
        exitCode: 130,
        whileRunning: (id) => lead.stop(id, { notifyParent: false, reason: REASON }),
      }),
    );

    await runTurn(new Orchestrator(), thread.id);

    expect(spawnAgentTurn).toHaveBeenCalledTimes(2);
    expect(readThread(thread.id)?.status).toBe('stopped');
    expect(readThread(thread.id)?.lastError).toBe(REASON);
  });

  it('a stop during the Git refresh after the turn ends stopped with its reason', async () => {
    const thread = seed();
    const lead = new Orchestrator();
    spawnAgentTurn.mockImplementation(turnThat({ stderr: [], exitCode: 0 }));
    syncThreadBranchFromGit.mockImplementation(async (id: string) => {
      lead.stop(id, { notifyParent: false, reason: REASON });
    });

    await runTurn(new Orchestrator(), thread.id);

    expect(readThread(thread.id)?.status).toBe('stopped');
    expect(readThread(thread.id)?.lastError).toBe(REASON);
  });

  it('archiving after a stop keeps the stop reason', () => {
    const thread = seed();
    const lead = new Orchestrator();
    lead.stop(thread.id, { notifyParent: false, reason: REASON });
    // Archive stops again with no note, then archives.
    new Orchestrator().stop(thread.id, { notifyParent: false });
    const archived = archiveClearingFollowUps(thread.id);
    expect(archived.status).toBe('archived');
    expect(archived.lastError).toBe(REASON);

    const plain = seed();
    new Orchestrator().stop(plain.id, { notifyParent: false });
    expect(archiveClearingFollowUps(plain.id).lastError).toBeNull();
  });
});
