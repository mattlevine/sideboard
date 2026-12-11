import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Thread, ThreadMessage } from '../types/thread.js';
import { runReplayCheck } from './check.js';
import { createOrchestratorReplayHarness, replayAgentSpec } from './orchestrator-harness.js';
import {
  countAgentWork,
  formatReplayTable,
  parsePromptBudgetTable,
  writeReplayRun,
} from './record.js';
import { runReplay, type ReplayHarness } from './runner.js';
import { loadReplayTasks, parseReplayTask, selectReplayTasks, type ReplayTask } from './task.js';
import type { ReplayTurn } from './types.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

const validTask = {
  id: 'fix-thing',
  kind: 'bug-fix',
  baseCommit: 'abc1234',
  prompt: 'Fix the thing.',
  check: 'test -f fixed.txt',
  timeout: 60,
};

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sideboard-replay-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('replay tasks', () => {
  it('accepts a valid task', () => {
    expect(parseReplayTask(validTask, 'fix-thing')).toEqual(validTask);
  });

  it('names every problem in one error', () => {
    expect(() =>
      parseReplayTask(
        { id: 'Bad Id', kind: 'refactor', baseCommit: 'main', prompt: '', timeout: 0 },
        'bad',
      ),
    ).toThrow(
      /id must be.*kind must be one of.*baseCommit must be a commit sha.*prompt is required.*check is required.*timeout must be/,
    );
  });

  it('requires the id to match the file name', () => {
    expect(() => parseReplayTask(validTask, 'other')).toThrow(/does not match the file name/);
  });

  it('loads every task file sorted by id and rejects invalid JSON', () => {
    writeFileSync(join(dir, 'b-task.json'), JSON.stringify({ ...validTask, id: 'b-task' }));
    writeFileSync(join(dir, 'a-task.json'), JSON.stringify({ ...validTask, id: 'a-task' }));
    writeFileSync(join(dir, 'README.md'), 'not a task');
    expect(loadReplayTasks(dir).map((t) => t.id)).toEqual(['a-task', 'b-task']);

    writeFileSync(join(dir, 'c-task.json'), '{ nope');
    expect(() => loadReplayTasks(dir)).toThrow(/replay task c-task: invalid JSON/);
  });

  it('selects tasks by id in the order given', () => {
    const tasks = ['a', 'b', 'c'].map((id) => parseReplayTask({ ...validTask, id }));
    expect(selectReplayTasks(tasks).map((t) => t.id)).toEqual(['a', 'b', 'c']);
    expect(selectReplayTasks(tasks, ['c', 'a']).map((t) => t.id)).toEqual(['c', 'a']);
    expect(() => selectReplayTasks(tasks, ['z'])).toThrow(/Unknown replay task: z/);
  });

  it('keeps the tasks committed in replay/tasks valid', () => {
    const tasks = loadReplayTasks(join(REPO_ROOT, 'replay', 'tasks'));
    expect(tasks.length).toBeGreaterThanOrEqual(2);
    for (const t of tasks) expect(t.baseCommit).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe('replay check', () => {
  it('passes on exit 0 and passes the replay env', async () => {
    const result = await runReplayCheck({
      command: 'echo "dir=$SIDEBOARD_REPLAY_DIR"',
      cwd: dir,
      timeoutMs: 10_000,
      env: { SIDEBOARD_REPLAY_DIR: '/suite' },
    });
    expect(result).toMatchObject({ pass: true, exitCode: 0, timedOut: false });
    expect(result.outputTail).toContain('dir=/suite');
  });

  it('runs without color so a check can grep a test summary', async () => {
    const prev = process.env.FORCE_COLOR;
    process.env.FORCE_COLOR = '1';
    try {
      const result = await runReplayCheck({
        command: 'echo "no=$NO_COLOR force=${FORCE_COLOR-unset}"',
        cwd: dir,
        timeoutMs: 10_000,
      });
      expect(result.outputTail).toContain('no=1 force=unset');
    } finally {
      if (prev === undefined) delete process.env.FORCE_COLOR;
      else process.env.FORCE_COLOR = prev;
    }
  });

  it('fails on a nonzero exit and keeps stderr', async () => {
    const result = await runReplayCheck({
      command: 'echo broken >&2; exit 3',
      cwd: dir,
      timeoutMs: 10_000,
    });
    expect(result).toMatchObject({ pass: false, exitCode: 3, timedOut: false });
    expect(result.outputTail).toContain('broken');
  });

  it('fails and kills the check on timeout', async () => {
    const result = await runReplayCheck({ command: 'sleep 30', cwd: dir, timeoutMs: 200 });
    expect(result).toMatchObject({ pass: false, exitCode: null, timedOut: true });
    expect(result.durationMs).toBeLessThan(5000);
  });
});

describe('replay records', () => {
  it('sums the prompt-budget table', () => {
    const table = [
      'surface               words  budget',
      'coordinator.agents-md   100     120',
      'worktree.directive       50      40  OVER',
      'tool-descriptions      1000    1100',
      '',
      ' ✓ src/agents/prompt-budget.test.ts (4 tests) 900ms',
    ].join('\n');
    expect(parsePromptBudgetTable(table)).toEqual({
      totalWords: 1150,
      surfaces: {
        'coordinator.agents-md': 100,
        'worktree.directive': 50,
        'tool-descriptions': 1000,
      },
    });
    expect(parsePromptBudgetTable('no table here')).toBeNull();
  });

  it('counts agent replies and top-level tool calls', () => {
    const messages: ThreadMessage[] = [
      { role: 'user', text: 'go', ts: '1' } as ThreadMessage,
      {
        role: 'agent',
        text: 'done',
        ts: '2',
        parts: [
          { type: 'tool', id: 't1', name: 'Read', status: 'done' },
          { type: 'tool', id: 't2', name: 'Grep', status: 'done', parentId: 't1' },
          { type: 'text', text: 'ok' },
        ],
      } as ThreadMessage,
      { role: 'agent', text: 'again', ts: '3', parts: [{ type: 'tool', id: 't3', name: 'Edit', status: 'done' }] } as ThreadMessage,
      // Sideboard notices and status lines are agent-role rows, not turns.
      { role: 'agent', text: 'Slack reply from @sam (not a command): ok', ts: '4' } as ThreadMessage,
      { role: 'agent', text: 'Agent is running. Waiting for gate to pass', ts: '5' } as ThreadMessage,
    ];
    expect(countAgentWork(messages)).toEqual({ turns: 2, toolCalls: 2 });
  });
});

describe('orchestrator harness', () => {
  const task = parseReplayTask({ ...validTask, id: 'one', timeout: 5 });
  const fast = { setupPollMs: 1, continueGraceMs: 1 };

  /** Records the calls the harness makes; the turn finishes unless `hang` is set. */
  function fakeOrch(
    over: { hang?: boolean; continueOnce?: boolean; setupExit?: number | null; status?: string } = {},
  ) {
    const calls: string[] = [];
    let setupPolls = 0;
    let waits = 0;
    let running = false;
    const thread = {
      id: 'thread-1',
      status: over.status ?? 'idle',
      lastError: null,
      model: null,
      worktreePath: '/wt/one',
      branchName: 'thread/one',
      messages: [
        { role: 'user', text: 'go', ts: '1' },
        { role: 'agent', text: 'ok', ts: '2', parts: [{ type: 'tool', id: 't', name: 'Edit', status: 'done' }] },
      ],
    } as unknown as Thread;
    const orch = {
      createThread: async (input: Record<string, unknown>) => {
        calls.push(`create ${input.sourceType}:${input.sourceRef} ${input.agent} prompt=${'prompt' in input}`);
        return thread;
      },
      send: async (id: string, prompt: string) => {
        calls.push(`send ${id} ${prompt}`);
        running = Boolean(over.hang);
        return thread;
      },
      waitForTurn: async (id: string, timeoutMs: number) => {
        waits += 1;
        calls.push(`wait ${id}`);
        // Like the real one with resolveIfStillRunning: a hung turn holds until the timeout.
        if (over.hang) await new Promise((r) => setTimeout(r, timeoutMs));
        if (over.continueOnce && waits === 1) {
          // Sideboard queued its automatic continue after turn_finished.
          running = true;
          thread.messages.push({ role: 'agent', text: 'continued', ts: '3' } as ThreadMessage);
        } else if (!over.hang) {
          running = false;
        }
        return thread;
      },
      getTurnResult: () => ({ stillRunning: running }),
      stop: (id: string) => {
        calls.push(`stop ${id}`);
        running = false;
        return thread;
      },
      getSetupLog: () => {
        setupPolls += 1;
        return { output: '', running: setupPolls < 2, exitCode: over.setupExit ?? 0, source: null };
      },
      getThread: () => thread,
      getThreadUsage: () => ({ usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.1 }, lastTurnUsage: null }),
    };
    return { orch: orch as unknown as Parameters<typeof createOrchestratorReplayHarness>[0], calls };
  }

  it('creates at the base commit, sends the prompt, waits, then waits for setup', async () => {
    const { orch, calls } = fakeOrch();
    const turn = await createOrchestratorReplayHarness(orch, fast).runTurn({
      task,
      agent: 'claude',
      repoPath: '/repo',
      timeoutMs: 5000,
    });
    expect(calls).toEqual([
      'create branch:abc1234 claude prompt=false',
      'send thread-1 Fix the thing.',
      'wait thread-1',
    ]);
    expect(turn).toMatchObject({
      threadId: 'thread-1',
      worktreePath: '/wt/one',
      status: 'idle',
      turns: 1,
      toolCalls: 1,
      usage: { costUsd: 0.1 },
      error: null,
    });
  });

  it('keeps waiting when Sideboard continues the turn, and counts the continue', async () => {
    const { orch, calls } = fakeOrch({ continueOnce: true });
    const turn = await createOrchestratorReplayHarness(orch, fast).runTurn({
      task,
      agent: 'claude',
      repoPath: '/repo',
      timeoutMs: 5000,
    });
    expect(calls.filter((c) => c.startsWith('wait'))).toHaveLength(2);
    expect(calls).not.toContain('stop thread-1');
    expect(turn).toMatchObject({ error: null, turns: 2 });
  });

  it('stops a turn still running at the deadline and records why', async () => {
    const { orch, calls } = fakeOrch({ hang: true });
    const turn = await createOrchestratorReplayHarness(orch, fast).runTurn({
      task,
      agent: 'claude',
      repoPath: '/repo',
      timeoutMs: 1000,
    });
    expect(calls).toContain('stop thread-1');
    expect(turn.error).toBe('turn timed out after 1s');
  });

  it('records a setup failure and an ended chat', async () => {
    const input = { task, agent: 'claude', repoPath: '/repo', timeoutMs: 5000 };
    const setup = await createOrchestratorReplayHarness(fakeOrch({ setupExit: 1 }).orch, fast).runTurn(input);
    expect(setup.error).toBe('workspace setup exited 1');

    const ended = await createOrchestratorReplayHarness(fakeOrch({ status: 'error' }).orch, fast).runTurn(input);
    expect(ended.error).toBe('turn ended error');
  });

  it('maps agent names to agent kinds', () => {
    expect(replayAgentSpec('claude')).toEqual({ agent: 'claude' });
    expect(replayAgentSpec('gemini')).toEqual({ agent: 'acp', acpHarness: 'gemini' });
    expect(() => replayAgentSpec('gpt')).toThrow(/Unknown replay agent: gpt\. Use claude, codex, opencode, brightsy, cursor, gemini, copilot, antigravity\./);
  });
});

describe('runReplay with a fake agent', () => {
  /** "Fixes" the task by writing fixed.txt — except for agents named in `failFor`. */
  function fakeHarness(failFor: string[] = []): ReplayHarness & { calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      async runTurn({ task, agent }): Promise<ReplayTurn> {
        calls.push(`${task.id}:${agent}`);
        if (agent === 'broken') throw new Error('codex is not installed');
        const worktreePath = join(dir, `${task.id}-${agent}`);
        mkdirSync(worktreePath, { recursive: true });
        if (!failFor.includes(agent)) writeFileSync(join(worktreePath, 'fixed.txt'), 'ok');
        return {
          threadId: `thread-${task.id}-${agent}`,
          worktreePath,
          branchName: `replay/${task.id}`,
          model: agent === 'claude' ? 'claude-opus-5-5' : null,
          status: 'idle',
          usage:
            agent === 'claude'
              ? { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 5000, costUsd: 0.42 }
              : { inputTokens: 800, outputTokens: 100 },
          turns: 1,
          toolCalls: 7,
          wallMs: 95_000,
          error: null,
        };
      },
    };
  }

  const tasks: ReplayTask[] = [
    parseReplayTask({ ...validTask, id: 'one' }),
    parseReplayTask({ ...validTask, id: 'two', kind: 'docs' }),
  ];

  it('runs every task × agent, checks each workspace, and records the results', async () => {
    const harness = fakeHarness(['codex']);
    const seen: string[] = [];
    const run = await runReplay({
      tasks,
      agents: ['claude', 'codex'],
      repoPath: '/repo',
      replayDir: '/repo/replay',
      harness,
      sideboard: { root: '/sb', commit: 'deadbeef', dirty: false },
      budget: { total: { totalWords: 15000, surfaces: { 'worktree.directive': 800 } } },
      onResult: (r) => seen.push(`${r.task}:${r.agent}:${r.pass}`),
    });

    expect(harness.calls).toEqual(['one:claude', 'one:codex', 'two:claude', 'two:codex']);
    expect(seen).toEqual(['one:claude:true', 'one:codex:false', 'two:claude:true', 'two:codex:false']);
    expect(run.results[0]).toMatchObject({
      task: 'one',
      kind: 'bug-fix',
      agent: 'claude',
      model: 'claude-opus-5-5',
      pass: true,
      costUsd: 0.42,
      tokens: { input: 1000, output: 200, cacheRead: 5000, cacheWrite: 0 },
      turns: 1,
      toolCalls: 7,
      wallMs: 95_000,
      promptWords: 15000,
      error: null,
      check: { pass: true, exitCode: 0 },
    });
    expect(run.results[1]).toMatchObject({ agent: 'codex', pass: false, costUsd: null, model: null });

    const path = writeReplayRun(join(dir, 'out'), run);
    expect(path).toMatch(/out\/\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.json$/);
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    expect(saved).toMatchObject({
      version: 1,
      repoPath: '/repo',
      sideboard: { commit: 'deadbeef' },
      agents: ['claude', 'codex'],
      tasks: ['one', 'two'],
    });
    expect(saved.results).toHaveLength(4);

    const table = formatReplayTable(run.results);
    expect(table.split('\n')[0]).toMatch(/^task\s+agent\s+model\s+pass\s+cost\s+turns\s+tools\s+time\s+words$/);
    expect(table).toMatch(/one\s+claude\s+claude-opus-5-5\s+PASS\s+\$0\.42\s+1\s+7\s+1m35s\s+15000/);
    expect(table).toMatch(/one\s+codex\s+default\s+FAIL\s+—/);
    expect(table).toContain('claude: 2/2 passed, $0.84');
    expect(table).toContain('codex: 0/2 passed, no cost reported');
  });

  it('records a harness error as a fail and keeps going', async () => {
    const run = await runReplay({
      tasks: [tasks[0]!],
      agents: ['broken', 'claude'],
      repoPath: '/repo',
      replayDir: '/repo/replay',
      harness: fakeHarness(),
      sideboard: { root: null, commit: null, dirty: null },
      budget: { total: null, error: 'not a Sideboard source checkout' },
    });
    expect(run.promptBudgetError).toBe('not a Sideboard source checkout');
    expect(run.results[0]).toMatchObject({
      agent: 'broken',
      pass: false,
      check: null,
      threadId: null,
      promptWords: null,
      error: 'codex is not installed',
    });
    expect(run.results[1]).toMatchObject({ agent: 'claude', pass: true });
    expect(formatReplayTable(run.results)).toContain('one × broken: codex is not installed');
  });
});
