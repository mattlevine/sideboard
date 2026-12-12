import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  compareReplayRuns,
  formatReplayCompareMarkdown,
  formatReplayCompareTable,
  replayCompareDelta,
  replayCompareSummary,
  replayNoiseVerdict,
  replayRunRanges,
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

/** origin/main's run against HEAD's. */
function compare(base: ReplayRunFile, head: ReplayRunFile) {
  return compareReplayRuns({
    base: { ref: 'origin/main', runFile: 'b.json', run: base },
    head: { ref: 'HEAD', runFile: 'h.json', run: head },
    now,
  });
}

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
  return compare(base, head);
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
    const cmp = compare(
      runFile([result({ task: 'old', agent: 'claude' }), result({ task: 'both', agent: 'claude' })]),
      runFile([result({ task: 'both', agent: 'claude' }), result({ task: 'new', agent: 'claude' })]),
    );
    expect(cmp.rows.map((r) => [r.task, !!r.base, !!r.head])).toEqual([
      ['both', true, true],
      ['new', false, true],
      ['old', true, false],
    ]);
    expect(cmp.rows[1]!.delta).toEqual({ passRate: null, meanCostUsd: null, meanToolCalls: null, meanWallMs: null });
    expect(cmp.notes.join('\n')).toMatch(/only one side ran/);
  });

  it('notes runs that did not measure that build, and few runs', () => {
    const cmp = compare(
      runFile([result({ task: 't', agent: 'claude', inProcess: false })]),
      runFile([result({ task: 't', agent: 'claude' })], { promptBudget: null, promptBudgetError: 'no pnpm' }),
    );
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
    const table = formatReplayCompareTable(compare(run, run));
    expect(table).toContain('prompt words: 1000 → 1000 (0)');
    expect(table).toMatch(/pass\s+1\/1 100%\s+1\/1 100%\s+0\n/);
    expect(table).toMatch(/cost\s+\$0\.50\s+\$0\.50\s+0\n/);
  });
});

/** Three runs of `blogs` × claude, one per entry of each list. */
function threeRuns(per: { cost: number[]; tools?: number[]; wallMs?: number[]; pass?: boolean[] }): ReplayRunFile {
  return runFile(
    per.cost.map((costUsd, i) =>
      result({
        task: 'blogs',
        agent: 'claude',
        run: i + 1,
        costUsd,
        toolCalls: per.tools?.[i] ?? 10,
        wallMs: per.wallMs?.[i] ?? 60_000,
        pass: per.pass?.[i] ?? true,
      }),
    ),
  );
}

describe('replay compare noise', () => {
  it('records each side’s min–max per metric from its runs', () => {
    const { results } = threeRuns({ cost: [0.4, 0.6, 0.5], tools: [8, 12, 10], pass: [true, false, true] });
    const ranges = replayRunRanges(results);
    expect(ranges.meanCostUsd).toEqual({ min: 0.4, max: 0.6, runs: 3 });
    expect(ranges.meanToolCalls).toEqual({ min: 8, max: 12, runs: 3 });
    expect(ranges.passRate).toEqual({ min: 0, max: 100, runs: 3 });
  });

  it('labels a delta inside the spread within noise, and one that clears it better or worse', () => {
    const range = (min: number, max: number, runs = 3) => ({ min, max, runs });
    // Head is 20% cheaper on average, but its runs overlap the base's.
    expect(replayNoiseVerdict('meanCostUsd', range(0.4, 0.6), range(0.3, 0.5))).toBe('within noise');
    // Touching ranges are still overlap.
    expect(replayNoiseVerdict('meanCostUsd', range(0.4, 0.6), range(0.2, 0.4))).toBe('within noise');
    expect(replayNoiseVerdict('meanCostUsd', range(0.4, 0.6), range(0.2, 0.35))).toBe('better');
    expect(replayNoiseVerdict('meanWallMs', range(40_000, 50_000), range(55_000, 70_000))).toBe('worse');
    // Pass: higher is better; 3/3 vs 0/3 clears, 3/3 vs 1/3 does not.
    expect(replayNoiseVerdict('passRate', range(0, 0), range(100, 100))).toBe('better');
    expect(replayNoiseVerdict('passRate', range(0, 100), range(100, 100))).toBe('within noise');
    expect(replayNoiseVerdict('passRate', range(100, 100), range(0, 0))).toBe('worse');
  });

  it('calls a metric unmeasured under 3 measured runs on a side', () => {
    expect(replayNoiseVerdict('meanCostUsd', { min: 1, max: 1, runs: 2 }, { min: 0.1, max: 0.1, runs: 3 })).toBe(
      'unmeasured',
    );
    expect(replayNoiseVerdict('meanCostUsd', null, { min: 0.1, max: 0.1, runs: 3 })).toBe('unmeasured');
  });

  it('adds no label under 3 passes', () => {
    const cmp = fixture();
    expect(cmp.rows[0]!.verdict).toEqual({ passRate: null, meanCostUsd: null, meanToolCalls: null, meanWallMs: null });
    expect(replayCompareSummary(cmp.rows)).toBeNull();
    expect(formatReplayCompareTable(cmp)).not.toMatch(/verdict|noise/);
    expect(cmp.notes.join('\n')).toMatch(/Fewer than 3 runs/);
  });

  it('calls identical runs within noise, even when one run swings cost', () => {
    // The same build twice: one run is 30% dearer, which a raw delta would report.
    const cmp = compare(threeRuns({ cost: [0.5, 0.65, 0.45] }), threeRuns({ cost: [0.45, 0.5, 0.65] }));
    expect(cmp.rows[0]!.verdict).toEqual({
      passRate: 'within noise',
      meanCostUsd: 'within noise',
      meanToolCalls: 'within noise',
      meanWallMs: 'within noise',
    });
    expect(replayCompareSummary(cmp.rows)).toBe(
      'No delta cleared the run-to-run spread (every head run beat, or lost to, every base run). 4 within noise.',
    );
    expect(cmp.notes.join('\n')).not.toMatch(/Fewer than 3 runs/);
  });

  it('prints each side’s range, a verdict column, and which deltas are real', () => {
    const cmp = compare(
      threeRuns({ cost: [0.5, 0.6, 0.55], tools: [10, 11, 12], wallMs: [60_000, 70_000, 65_000] }),
      threeRuns({ cost: [0.3, 0.35, 0.4], tools: [9, 11, 13], wallMs: [80_000, 90_000, 85_000] }),
    );
    expect(cmp.rows[0]!.verdict).toEqual({
      passRate: 'within noise',
      meanCostUsd: 'better',
      meanToolCalls: 'within noise',
      meanWallMs: 'worse',
    });
    expect(formatReplayCompareTable(cmp)).toBe(
      [
        'base: origin/main aaaaaaaaaa',
        'head: HEAD aaaaaaaaaa',
        'prompt words: 1000 → 1000 (0)',
        '',
        'task   agent   runs         metric                  base                  head              Δ  verdict',
        'blogs  claude  3 runs each  pass    3/3 100% (100%–100%)  3/3 100% (100%–100%)              0  within noise',
        '                            cost     $0.55 ($0.50–$0.60)   $0.35 ($0.30–$0.40)  -$0.20 (-36%)  better',
        '                            tools             11 (10–12)             11 (9–13)              0  within noise',
        '                            time     1m05s (1m00s–1m10s)   1m25s (1m20s–1m30s)           +20s  worse',
        '',
        'Real deltas (every head run beat, or lost to, every base run): cost better, time worse. 2 within noise.',
      ].join('\n'),
    );
    const md = formatReplayCompareMarkdown(cmp);
    expect(md).toContain('| task × agent | runs | metric | base | head | Δ | verdict |');
    expect(md).toContain('| `blogs` × claude | 3 runs each | pass | 3/3 100% (100%–100%) | 3/3 100% (100%–100%) | 0 | within noise |');
    expect(md).toContain('|  |  | cost | $0.55 ($0.50–$0.60) | $0.35 ($0.30–$0.40) | -$0.20 (-36%) | better |');
    expect(md).toContain('Real deltas (every head run beat, or lost to, every base run): cost better, time worse.');
  });

  it('leaves out runs that never started, so they cannot make a delta real', () => {
    // Head's three attempts failed before the agent started: no tools, a few ms, no cost.
    const notStarted = [1, 2, 3].map((run) =>
      result({
        task: 'blogs',
        agent: 'claude',
        run,
        inProcess: false,
        pass: false,
        costUsd: null,
        toolCalls: 0,
        wallMs: 400,
        status: 'error',
        error: 'workspace setup failed',
      }),
    );
    const cmp = compare(threeRuns({ cost: [0.5, 0.6, 0.55] }), runFile(notStarted));
    const row = cmp.rows[0]!;
    expect(row.head).toBeNull();
    expect(row.unmeasured).toEqual({ base: 0, head: 3 });
    expect(row.delta).toEqual({ passRate: null, meanCostUsd: null, meanToolCalls: null, meanWallMs: null });
    expect(row.verdict).toEqual({
      passRate: 'unmeasured',
      meanCostUsd: 'unmeasured',
      meanToolCalls: 'unmeasured',
      meanWallMs: 'unmeasured',
    });
    const summary = replayCompareSummary(cmp.rows)!;
    expect(summary).not.toMatch(/Real deltas|better/);
    expect(summary).toMatch(/4 unmeasured/);
    const table = formatReplayCompareTable(cmp);
    expect(table).toMatch(/runs 3 \/ 0\s+pass\s+3\/3 100% \(100%–100%\)\s+—\s+—\s+unmeasured/);
    expect(table).toMatch(/head: 3 run\(s\) did not start in the replay process.*left out/);
    expect(table).not.toMatch(/only one side ran/);
  });

  it('keeps measured runs when only some attempts started', () => {
    const base = threeRuns({ cost: [0.5, 0.6, 0.55], tools: [20, 21, 22] });
    const head = runFile([
      ...threeRuns({ cost: [0.3, 0.35, 0.4], tools: [9, 10, 11] }).results,
      result({ task: 'blogs', agent: 'claude', run: 4, inProcess: false, costUsd: null, toolCalls: 0, wallMs: 1 }),
    ]);
    const row = compare(base, head).rows[0]!;
    expect(row.head?.runs).toBe(3);
    expect(row.ranges.head?.meanToolCalls).toEqual({ min: 9, max: 11, runs: 3 });
    expect(row.delta.meanToolCalls).toBe(-11);
    expect(row.verdict.meanToolCalls).toBe('better');
    expect(row.verdict.meanWallMs).toBe('within noise');
  });

  it('shows sub-cent costs with enough digits that a range or delta is not rounded away', () => {
    const cmp = compare(threeRuns({ cost: [0.004, 0.0042, 0.0045] }), threeRuns({ cost: [0.001, 0.0011, 0.0012] }));
    expect(cmp.rows[0]!.verdict.meanCostUsd).toBe('better');
    const cost = formatReplayCompareTable(cmp)
      .split('\n')
      .find((l) => /^\s+cost/.test(l))!;
    expect(cost).toContain('$0.0042 ($0.0040–$0.0045)');
    expect(cost).toContain('$0.0011 ($0.0010–$0.0012)');
    expect(cost).toMatch(/-\$0\.0031 \(-74%\)\s+better$/);
    expect(cost).not.toMatch(/\$0\.00[ )–]/);
    // Ordinary costs keep cents.
    const cents = formatReplayCompareTable(
      compare(threeRuns({ cost: [0.5, 0.6, 0.55] }), threeRuns({ cost: [0.3, 0.35, 0.4] })),
    );
    expect(cents).toContain('$0.55 ($0.50–$0.60)');
  });

  it('names the pair in the summary when there are several, and skips a metric with too few values', () => {
    const base = runFile([
      ...threeRuns({ cost: [0.5, 0.6, 0.55] }).results,
      ...[1, 2, 3].map((run) => result({ task: 'docs', agent: 'codex', run, costUsd: null, toolCalls: 20 })),
    ]);
    const head = runFile([
      ...threeRuns({ cost: [0.3, 0.35, 0.4] }).results,
      ...[1, 2, 3].map((run) => result({ task: 'docs', agent: 'codex', run, costUsd: null, toolCalls: 5 })),
    ]);
    const cmp = compare(base, head);
    expect(cmp.rows[1]!.verdict.meanCostUsd).toBe('unmeasured');
    expect(cmp.rows[1]!.verdict.meanToolCalls).toBe('better');
    expect(replayCompareSummary(cmp.rows)).toBe(
      'Real deltas (every head run beat, or lost to, every base run): blogs × claude cost better, docs × codex tools better. ' +
        '5 within noise. 1 unmeasured (fewer than 3 runs that started in the replay process).',
    );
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
