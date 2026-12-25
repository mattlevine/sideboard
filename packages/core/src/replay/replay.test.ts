import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Orchestrator } from '../orchestrator/orchestrator.js';
import { thisProcessShouldDrainAgentQueues } from '../store/desktop-host.js';
import { createEmptyThread, readThread, writeThread } from '../store/thread-store.js';
import type { OrchestratorEvent, Thread, ThreadMessage } from '../types/thread.js';
import { runReplayCheck } from './check.js';
import { REPLAY_STORE_MARKER, builtMcpEntry, isolateReplayStore, openReplayStore } from './isolate.js';
import { createOrchestratorReplayHarness, replayAgentSpec } from './orchestrator-harness.js';
import {
  countAgentWork,
  formatReplayTable,
  parsePromptBudgetTable,
  summarizeReplay,
  writeReplayRun,
} from './record.js';
import { runReplay, type ReplayHarness } from './runner.js';
import { REPLAY_TASK_KINDS, loadReplayTasks, parseReplayTask, selectReplayTasks, type ReplayTask } from './task.js';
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
    // ROADMAP Now 1: a bug fix, a UI slice, a docs change, and an orchestration plan.
    expect(new Set(tasks.map((t) => t.kind))).toEqual(new Set(REPLAY_TASK_KINDS));
    for (const t of tasks) {
      expect(t.baseCommit).toMatch(/^[0-9a-f]{40}$/);
      // A check script the task names is in the suite.
      for (const [, script] of t.check.matchAll(/\$SIDEBOARD_REPLAY_DIR\/([^"\s]+)/g)) {
        expect(existsSync(join(REPO_ROOT, 'replay', script!)), `${t.id}: ${script}`).toBe(true);
      }
    }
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
    over: {
      hang?: boolean;
      continueOnce?: boolean;
      setupExit?: number | null;
      status?: string;
      /** Another Sideboard (the desktop app) takes the turn, so this process emits nothing. */
      ranElsewhere?: boolean;
    } = {},
  ) {
    const calls: string[] = [];
    const listeners = new Set<(event: OrchestratorEvent) => void>();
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
        // Like the real one: the process that spawns the agent emits turn_started.
        if (!over.ranElsewhere) {
          for (const l of listeners) l({ type: 'turn_started', threadId: id, prompt });
        }
        return thread;
      },
      on: (listener: (event: OrchestratorEvent) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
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
    return {
      orch: orch as unknown as Parameters<typeof createOrchestratorReplayHarness>[0],
      calls,
      listeners,
    };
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

  it('marks a turn this process started, and stops listening afterwards', async () => {
    const { orch, listeners } = fakeOrch();
    const turn = await createOrchestratorReplayHarness(orch, fast).runTurn({
      task,
      agent: 'claude',
      repoPath: '/repo',
      timeoutMs: 5000,
    });
    expect(turn).toMatchObject({ startedHere: true, error: null });
    expect(listeners.size).toBe(0);
  });

  it('records an error when another Sideboard ran the turn', async () => {
    const turn = await createOrchestratorReplayHarness(fakeOrch({ ranElsewhere: true }).orch, fast).runTurn({
      task,
      agent: 'claude',
      repoPath: '/repo',
      timeoutMs: 5000,
    });
    expect(turn.startedHere).toBe(false);
    expect(turn.error).toMatch(/ran in another Sideboard process/);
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
    expect(replayAgentSpec('copilot')).toEqual({ agent: 'acp', acpHarness: 'copilot' });
    expect(() => replayAgentSpec('gemini')).toThrow(/Unknown replay agent: gemini\./);
    expect(() => replayAgentSpec('gpt')).toThrow(/Unknown replay agent: gpt\. Use claude, codex, opencode, brightsy, cursor, copilot, antigravity\./);
  });
});

describe('runReplay with a fake agent', () => {
  /** "Fixes" the task by writing fixed.txt — except for agents named in `failFor`. */
  function fakeHarness(
    failFor: string[] = [],
    /** Fails these calls of a task × agent (1-based), like a flaky model. */
    failCalls: Record<string, number[]> = {},
  ): ReplayHarness & { calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      async runTurn({ task, agent }): Promise<ReplayTurn> {
        const key = `${task.id}:${agent}`;
        calls.push(key);
        const call = calls.filter((c) => c === key).length;
        if (agent === 'broken') throw new Error('codex is not installed');
        const worktreePath = join(dir, `${task.id}-${agent}-${call}`);
        mkdirSync(worktreePath, { recursive: true });
        if (!failFor.includes(agent) && !failCalls[key]?.includes(call)) {
          writeFileSync(join(worktreePath, 'fixed.txt'), 'ok');
        }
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
          turns: call,
          toolCalls: 7,
          wallMs: 95_000 * call,
          startedHere: true,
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

  it('repeats each task × agent, keeps every run, and prints a pass rate and means', async () => {
    const harness = fakeHarness([], { 'one:claude': [2] });
    const progress: string[] = [];
    const run = await runReplay({
      tasks,
      agents: ['claude', 'codex'],
      repeat: 3,
      repoPath: '/repo',
      replayDir: '/repo/replay',
      harness,
      sideboard: { root: '/sb', commit: 'deadbeef', dirty: false },
      budget: { total: null },
      host: { pid: 42, appData: '/store', mcpEntry: '/core/dist/mcp/run-stdio.js', desktopWasRunning: true },
      onProgress: (line) => progress.push(line),
    });

    // Each pass covers every pair before the next pass starts.
    expect(harness.calls).toEqual([
      ...['one:claude', 'one:codex', 'two:claude', 'two:codex'],
      ...['one:claude', 'one:codex', 'two:claude', 'two:codex'],
      ...['one:claude', 'one:codex', 'two:claude', 'two:codex'],
    ]);
    expect(progress[0]).toBe('one × claude (run 1/3): starting at abc1234');
    expect(run.results).toHaveLength(12);
    expect(run.results.map((r) => r.run)).toEqual([1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3]);
    expect(run.results.every((r) => r.inProcess)).toBe(true);
    expect(run.results.filter((r) => r.task === 'one' && r.agent === 'claude').map((r) => r.pass)).toEqual([
      true,
      false,
      true,
    ]);
    expect(run).toMatchObject({
      repeat: 3,
      host: { pid: 42, appData: '/store', desktopWasRunning: true },
    });
    expect(run.summary).toHaveLength(4);
    expect(run.summary[0]).toEqual({
      task: 'one',
      agent: 'claude',
      runs: 3,
      passed: 2,
      passRate: 2 / 3,
      meanCostUsd: 0.42,
      meanTurns: 2,
      meanToolCalls: 7,
      meanWallMs: 190_000,
    });
    expect(run.summary[1]).toMatchObject({ task: 'one', agent: 'codex', passed: 3, meanCostUsd: null });

    const saved = JSON.parse(readFileSync(writeReplayRun(join(dir, 'out'), run), 'utf8'));
    expect(saved.results).toHaveLength(12);
    expect(saved.summary).toEqual(run.summary);

    const table = formatReplayTable(run.results);
    expect(table.split('\n')[0]).toMatch(/^task\s+agent\s+run\s+model\s+pass\s+cost/);
    expect(table).toMatch(/one\s+claude\s+2\s+claude-opus-5-5\s+FAIL\s+\$0\.42\s+2\s+7\s+3m10s/);
    expect(table).toMatch(/task\s+agent\s+runs\s+pass rate\s+mean cost\s+mean turns\s+mean tools\s+mean time/);
    expect(table).toMatch(/one\s+claude\s+3\s+2\/3 67%\s+\$0\.42\s+2\s+7\s+3m10s/);
    expect(table).toMatch(/one\s+codex\s+3\s+3\/3 100%\s+—/);
    expect(table).toContain('claude: 5/6 passed, $2.52');
  });

  it('averages only the runs that reported a cost', () => {
    const base = { task: 't', agent: 'a', pass: true, turns: 1, toolCalls: 2, wallMs: 1000 };
    const summary = summarizeReplay([
      { ...base, run: 1, costUsd: 0.5 },
      { ...base, run: 2, costUsd: null, pass: false, turns: 0, toolCalls: 0, wallMs: 0 },
    ] as unknown as Parameters<typeof summarizeReplay>[0]);
    expect(summary).toEqual([
      {
        task: 't',
        agent: 'a',
        runs: 2,
        passed: 1,
        passRate: 0.5,
        meanCostUsd: 0.5,
        meanTurns: 0.5,
        meanToolCalls: 1,
        meanWallMs: 500,
      },
    ]);
  });

  it('restores the store settings an agent’s commands changed, before the next turn', async () => {
    const appData = join(dir, 'store');
    mkdirSync(appData);
    const settings = join(appData, 'settings.json');
    const secrets = join(appData, 'secrets.json');
    writeFileSync(settings, '{"accounts":{"accounts":[]}}\n');
    const inner = fakeHarness();
    const seen: string[] = [];
    const harness: ReplayHarness = {
      async runTurn(input) {
        seen.push(readFileSync(settings, 'utf8') + (existsSync(secrets) ? 'secrets' : ''));
        // Like core's settings tests run by an agent at an old base commit.
        if (seen.length === 1) {
          writeFileSync(settings, '{"accounts":{"accounts":[{"label":"work"}]}}\n');
          writeFileSync(secrets, '{"environment":{"ANTHROPIC_API_KEY":"sk-test"}}');
        }
        return inner.runTurn(input);
      },
    };
    const progress: string[] = [];
    const run = await runReplay({
      tasks,
      agents: ['claude'],
      repoPath: '/repo',
      replayDir: '/repo/replay',
      harness,
      host: { pid: process.pid, appData, mcpEntry: null, desktopWasRunning: false },
      sideboard: { root: null, commit: null, dirty: null },
      budget: { total: null },
      onProgress: (line) => progress.push(line),
    });
    expect(seen).toEqual(['{"accounts":{"accounts":[]}}\n', '{"accounts":{"accounts":[]}}\n']);
    expect(readFileSync(settings, 'utf8')).toBe('{"accounts":{"accounts":[]}}\n');
    expect(existsSync(secrets)).toBe(false);
    expect(run.results.map((r) => r.storeRestored)).toEqual([['settings.json', 'secrets.json'], undefined]);
    expect(run.results.every((r) => r.pass)).toBe(true);
    expect(progress).toContain("one × claude: the agent's commands changed the replay store's settings.json, secrets.json; restored");
    expect(formatReplayTable(run.results)).toContain(
      "one × claude: its commands changed the replay store's settings.json, secrets.json (restored)",
    );
  });

  it('rejects a repeat below 1', async () => {
    await expect(
      runReplay({
        tasks,
        agents: ['claude'],
        repeat: 0,
        repoPath: '/repo',
        replayDir: '/repo/replay',
        harness: fakeHarness(),
        sideboard: { root: null, commit: null, dirty: null },
        budget: { total: null },
      }),
    ).rejects.toThrow(/repeat must be a whole number/);
  });
});

describe('replay store isolation', () => {
  let desktop: ChildProcess;
  let appStore = '';

  beforeEach(() => {
    // Stands in for Sideboard.app: a live process that claimed the person's store.
    desktop = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    appStore = join(dir, 'app');
    mkdirSync(appStore, { recursive: true });
    writeFileSync(join(appStore, 'desktop-host.pid'), `${desktop.pid}\n`);
    vi.stubEnv('SIDEBOARD_APP_DATA', appStore);
    vi.stubEnv('SIDEBOARD_MCP_ENTRY', '');
  });

  afterEach(() => {
    desktop.kill();
    vi.unstubAllEnvs();
  });

  /** Sends a prompt to a new chat in the current store; true when this process drains it. */
  async function sendAndSeeWhoDrains(): Promise<{ drainedHere: boolean; thread: Thread }> {
    const worktreePath = join(dir, `wt-${Math.random().toString(36).slice(2)}`);
    mkdirSync(worktreePath, { recursive: true });
    const thread = createEmptyThread({
      title: 'replay',
      sourceType: 'branch',
      sourceRef: 'abc1234',
      branchName: 'replay/one',
      worktreePath,
      repoPath: join(dir, 'repo'),
      agent: 'claude',
      status: 'idle',
    });
    writeThread(thread);
    const orch = new Orchestrator();
    // drainQueue is where this process spawns the agent (and emits turn_started).
    const drainQueue = vi.fn().mockResolvedValue(undefined);
    (orch as unknown as { drainQueue: typeof drainQueue }).drainQueue = drainQueue;
    await orch.send(thread.id, 'Fix the thing.');
    return { drainedHere: drainQueue.mock.calls.length > 0, thread: readThread(thread.id)! };
  }

  it('without its own store, a running app takes the turn', async () => {
    expect(thisProcessShouldDrainAgentQueues()).toBe(false);
    const { drainedHere, thread } = await sendAndSeeWhoDrains();
    expect(drainedHere).toBe(false);
    // Parked in the app's store for the app to adopt.
    expect(thread.queue).toEqual(['Fix the thing.']);
  });

  it('with its own store, this process runs the turn on this build', async () => {
    const store = join(dir, 'replay-store');
    const host = isolateReplayStore({ appData: store, mcpEntry: '/checkout/core/dist/mcp/run-stdio.js' });
    expect(host).toEqual({
      pid: process.pid,
      appData: store,
      mcpEntry: '/checkout/core/dist/mcp/run-stdio.js',
      desktopWasRunning: true,
    });
    expect(process.env.SIDEBOARD_APP_DATA).toBe(store);
    expect(process.env.SIDEBOARD_MCP_ENTRY).toBe('/checkout/core/dist/mcp/run-stdio.js');
    expect(thisProcessShouldDrainAgentQueues()).toBe(true);

    const { drainedHere, thread } = await sendAndSeeWhoDrains();
    expect(drainedHere).toBe(true);
    // The chat is in the replay store, not the app's.
    expect(readFileSync(join(store, 'threads', `${thread.id}.json`), 'utf8')).toContain(thread.id);
  });

  it('marks its store, and replay rm accepts that store once the run is over', () => {
    const store = join(dir, 'replay-store');
    isolateReplayStore({ appData: store, mcpEntry: null });
    const marker = JSON.parse(readFileSync(join(store, REPLAY_STORE_MARKER), 'utf8'));
    expect(marker.pid).toBe(process.pid);
    // `replay rm` is a later process, still on the person's store.
    vi.stubEnv('SIDEBOARD_APP_DATA', appStore);
    // This process made it, so it is not "another run still going".
    expect(openReplayStore(store)).toEqual({ dir: realpathSync(store), pid: process.pid, running: false });
  });

  it('reports a store whose run is still alive', () => {
    const store = join(dir, 'live-store');
    mkdirSync(store);
    writeFileSync(join(store, REPLAY_STORE_MARKER), JSON.stringify({ pid: desktop.pid, createdAt: '' }));
    expect(openReplayStore(store)).toMatchObject({ pid: desktop.pid, running: true });
  });

  it('refuses to treat anything but a marked replay store as one', () => {
    // The current folder (the core package), a worktree, and a plain folder.
    expect(() => openReplayStore('.')).toThrow(/is not a replay store/);
    const worktree = join(dir, 'wt');
    mkdirSync(worktree);
    writeFileSync(join(worktree, '.git'), 'gitdir: /repo/.git/worktrees/wt\n');
    expect(() => openReplayStore(worktree)).toThrow(/is not a replay store/);
    const plain = join(dir, 'plain');
    mkdirSync(plain);
    expect(() => openReplayStore(plain)).toThrow(/is not a replay store/);
    const noPid = join(dir, 'no-pid');
    mkdirSync(noPid);
    writeFileSync(join(noPid, REPLAY_STORE_MARKER), '{}');
    expect(() => openReplayStore(noPid)).toThrow(/has no run pid/);
  });

  it('refuses Sideboard’s own store, even with a marker in it', () => {
    // This process's store (SIDEBOARD_APP_DATA), marked as if it were a replay store.
    writeFileSync(join(appStore, REPLAY_STORE_MARKER), JSON.stringify({ pid: 1, createdAt: '' }));
    expect(() => openReplayStore(appStore)).toThrow(/is Sideboard's own store/);
    // The store the app uses when SIDEBOARD_APP_DATA is not set.
    const appDefault =
      process.platform === 'darwin'
        ? join(homedir(), 'Library', 'Application Support', 'sideboard')
        : join(homedir(), '.local', 'share', 'sideboard');
    expect(() => openReplayStore(appDefault)).toThrow(/is Sideboard's own store/);
    expect(process.env.SIDEBOARD_APP_DATA).toBe(appStore);
  });

  it('refuses a store another Sideboard already claimed', () => {
    expect(() => isolateReplayStore({ appData: appStore, mcpEntry: null })).toThrow(/in use by another Sideboard/);
  });

  it('finds the MCP server in a built core', () => {
    const dist = join(dir, 'dist');
    expect(builtMcpEntry(dist)).toBeNull();
    mkdirSync(join(dist, 'mcp'), { recursive: true });
    writeFileSync(join(dist, 'mcp', 'run-stdio.js'), '');
    expect(builtMcpEntry(dist)).toBe(join(dist, 'mcp', 'run-stdio.js'));
  });
});
