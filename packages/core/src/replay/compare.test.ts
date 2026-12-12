import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  compareReplayRuns,
  formatReplayCompareMarkdown,
  formatReplayCompareTable,
  replayCompareDelta,
  writeReplayComparison,
} from './compare.js';
import { EventEmitter } from 'node:events';
import {
  ReplayCompareStopped,
  compareContext,
  replayRunFileFromLine,
  stream,
  watchStopSignals,
  type SignalSource,
} from './compare-run.js';
import { summarizeReplay } from './record.js';
import type { ReplayResult, ReplayRunFile } from './types.js';

function result(over: Partial<ReplayResult> & Pick<ReplayResult, 'task' | 'agent'>): ReplayResult {
  return {
    kind: 'bug-fix',
    baseCommit: 'abc1234',
    run: 1,
    inProcess: true,
    model: null,
    pass: true,
    costUsd: 0.5,
    tokens: null,
    turns: 1,
    toolCalls: 10,
    wallMs: 60_000,
    promptWords: 1000,
    status: 'idle',
    error: null,
    check: null,
    threadId: null,
    worktreePath: null,
    branchName: null,
    ...over,
  };
}

function runFile(results: ReplayResult[], over: Partial<ReplayRunFile> = {}): ReplayRunFile {
  return {
    version: 1,
    startedAt: '2026-12-11T10:00:00.000Z',
    finishedAt: '2026-12-11T10:05:00.000Z',
    repoPath: '/repo',
    sideboard: { root: '/sb', commit: 'a'.repeat(40), dirty: false },
    promptBudget: { totalWords: 1000, surfaces: {} },
    repeat: Math.max(...results.map((r) => r.run)),
    agents: [...new Set(results.map((r) => r.agent))],
    tasks: [...new Set(results.map((r) => r.task))],
    results,
    summary: summarizeReplay(results),
    ...over,
  };
}

const now = () => new Date('2026-12-11T12:00:00.000Z');

/** base: 1 of 2 passed, $0.50 / 10 tools / 60s each; head: 2 of 2, cheaper and faster. */
function fixture() {
  const base = runFile([
    result({ task: 'blogs', agent: 'claude', run: 1, pass: true }),
    result({ task: 'blogs', agent: 'claude', run: 2, pass: false }),
  ]);
  const head = runFile(
    [
      result({ task: 'blogs', agent: 'claude', run: 1, costUsd: 0.4, toolCalls: 8, wallMs: 50_000 }),
      result({ task: 'blogs', agent: 'claude', run: 2, costUsd: 0.3, toolCalls: 7, wallMs: 40_000 }),
    ],
    {
      sideboard: { root: '/sb', commit: 'b'.repeat(40), dirty: true },
      promptBudget: { totalWords: 900, surfaces: {} },
    },
  );
  return compareReplayRuns({
    base: { ref: 'origin/main', runFile: '/out/base.json', run: base },
    head: { ref: 'HEAD', runFile: '/out/head.json', run: head },
    now,
  });
}

describe('replay compare math', () => {
  it('is head minus base, pass rate in points', () => {
    const cmp = fixture();
    expect(cmp.rows).toHaveLength(1);
    const d = cmp.rows[0]!.delta;
    expect(d.passRate).toBe(50);
    expect(d.meanCostUsd).toBeCloseTo(-0.15);
    expect(d.meanToolCalls).toBe(-2.5);
    expect(d.meanWallMs).toBe(-15_000);
    expect(cmp.base.promptWords).toBe(1000);
    expect(cmp.head.promptWords).toBe(900);
    expect(cmp.head.dirty).toBe(true);
  });

  it('has no cost delta when either side reported no cost', () => {
    const [b] = summarizeReplay([result({ task: 't', agent: 'codex', costUsd: null })]);
    const [h] = summarizeReplay([result({ task: 't', agent: 'codex', costUsd: 0.2 })]);
    expect(replayCompareDelta(b!, h!).meanCostUsd).toBeNull();
    expect(replayCompareDelta(b!, h!).meanToolCalls).toBe(0);
  });

  it('keeps a pair only one side ran, head order first', () => {
    const cmp = compareReplayRuns({
      base: {
        ref: 'origin/main',
        runFile: 'b.json',
        run: runFile([result({ task: 'old', agent: 'claude' }), result({ task: 'both', agent: 'claude' })]),
      },
      head: {
        ref: 'HEAD',
        runFile: 'h.json',
        run: runFile([result({ task: 'both', agent: 'claude' }), result({ task: 'new', agent: 'claude' })]),
      },
      now,
    });
    expect(cmp.rows.map((r) => [r.task, !!r.base, !!r.head])).toEqual([
      ['both', true, true],
      ['new', false, true],
      ['old', true, false],
    ]);
    expect(cmp.rows[1]!.delta).toEqual({ passRate: null, meanCostUsd: null, meanToolCalls: null, meanWallMs: null });
    expect(cmp.notes.join('\n')).toMatch(/only one side ran/);
  });

  it('notes runs that did not measure that build, and few runs', () => {
    const cmp = compareReplayRuns({
      base: { ref: 'origin/main', runFile: 'b.json', run: runFile([result({ task: 't', agent: 'claude', inProcess: false })]) },
      head: {
        ref: 'HEAD',
        runFile: 'h.json',
        run: runFile([result({ task: 't', agent: 'claude' })], { promptBudget: null, promptBudgetError: 'no pnpm' }),
      },
      now,
    });
    const notes = cmp.notes.join('\n');
    expect(notes).toMatch(/base: 1 run\(s\) did not start in the replay process/);
    expect(notes).toMatch(/head: prompt words not measured \(no pnpm\)/);
    expect(notes).toMatch(/Fewer than 3 runs/);
  });
});

describe('replay compare output', () => {
  it('prints one block per pair with a delta column', () => {
    expect(formatReplayCompareTable(fixture())).toBe(
      [
        'base: origin/main aaaaaaaaaa',
        'head: HEAD bbbbbbbbbb (uncommitted changes)',
        'prompt words: 1000 → 900 (-100)',
        '',
        'task   agent   runs         metric     base      head              Δ',
        'blogs  claude  2 runs each  pass    1/2 50%  2/2 100%        +50 pts',
        '                            cost      $0.50     $0.35  -$0.15 (-30%)',
        '                            tools        10       7.5           -2.5',
        '                            time      1m00s       45s           -15s',
        '',
        'head: the checkout had uncommitted changes; they were measured too.',
        'Fewer than 3 runs per pair: one run can swing pass rate and cost. Use --repeat 3 or more to decide.',
      ].join('\n'),
    );
  });

  it('writes the comparison as JSON and a markdown table', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sideboard-replay-compare-'));
    try {
      const paths = writeReplayComparison(dir, fixture());
      expect(paths.json).toBe(join(dir, 'compare-2026-12-11T12-00-00-000Z.json'));
      expect(JSON.parse(readFileSync(paths.json, 'utf8')).rows[0].delta.passRate).toBe(50);
      const md = readFileSync(paths.markdown, 'utf8');
      expect(md).toBe(`${formatReplayCompareMarkdown(fixture())}\n`);
      expect(md).toContain('| `blogs` × claude | 2 runs each | pass | 1/2 50% | 2/2 100% | +50 pts |');
      expect(md).toContain('|  |  | cost | $0.50 | $0.35 | -$0.15 (-30%) |');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('shows zero deltas without a sign', () => {
    const run = runFile([result({ task: 't', agent: 'claude' })]);
    const table = formatReplayCompareTable(
      compareReplayRuns({
        base: { ref: 'origin/main', runFile: 'b.json', run },
        head: { ref: 'HEAD', runFile: 'h.json', run },
        now,
      }),
    );
    expect(table).toContain('prompt words: 1000 → 1000 (0)');
    expect(table).toMatch(/pass\s+1\/1 100%\s+1\/1 100%\s+0\n/);
    expect(table).toMatch(/cost\s+\$0\.50\s+\$0\.50\s+0\n/);
  });
});

describe('replay compare run file', () => {
  it('reads the run file from the Results line replay run prints', () => {
    expect(replayRunFileFromLine('Results: /a/b/2026.json')).toBe('/a/b/2026.json');
    expect(replayRunFileFromLine('  Results: /a/b/2026.json  ')).toBe('/a/b/2026.json');
    expect(replayRunFileFromLine('Store: /a/stores/x')).toBeNull();
  });
});

describe('replay compare stop signals', () => {
  function fakeProcess() {
    const events = new EventEmitter();
    const exit = vi.fn();
    const source: SignalSource = {
      on: (signal, handler) => events.on(signal, handler),
      off: (signal, handler) => events.off(signal, handler),
      exit: exit as unknown as SignalSource['exit'],
    };
    return { events, exit, source };
  }

  it('ends the running child on the first signal and marks the compare stopped', async () => {
    const lines: string[] = [];
    // compareContext makes the suite's package cache folder; keep it out of the shared tmpdir.
    const suite = mkdtempSync(join(tmpdir(), 'sideboard-replay-compare-stop-'));
    onTestFinished(() => rmSync(suite, { recursive: true, force: true }));
    const ctx = compareContext(suite, (l) => lines.push(l));
    const { events, exit, source } = fakeProcess();
    let clock = 1_000;
    const unwatch = watchStopSignals(ctx, source, () => clock);
    const running = stream(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], suite, ctx, () => {});
    expect(ctx.children.size).toBe(1);

    events.emit('SIGINT', 'SIGINT');
    expect(await running).not.toBe(0);
    expect(ctx.stopped).toBe('SIGINT');
    expect(ctx.children.size).toBe(0);
    expect(lines[0]).toMatch(/SIGINT: stopping; the base worktree and stores are removed next/);

    // The same Ctrl-C forwarded by the launcher: still the one stop, cleanup goes on.
    clock += 50;
    events.emit('SIGTERM', 'SIGTERM');
    expect(exit).not.toHaveBeenCalled();

    // A later signal skips cleanup and exits with the shell's code for it.
    clock += 5_000;
    events.emit('SIGINT', 'SIGINT');
    expect(exit).toHaveBeenCalledWith(130);

    unwatch();
    expect(events.listenerCount('SIGINT') + events.listenerCount('SIGTERM')).toBe(0);
  });

  it('exits 128 + the signal number', () => {
    expect(new ReplayCompareStopped('SIGINT').exitCode).toBe(130);
    expect(new ReplayCompareStopped('SIGTERM').exitCode).toBe(143);
  });
});
