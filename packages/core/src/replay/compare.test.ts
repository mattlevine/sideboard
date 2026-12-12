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

function compareThree(base: ReplayRunFile, head: ReplayRunFile) {
  return compareReplayRuns({
    base: { ref: 'origin/main', runFile: 'b.json', run: base },
    head: { ref: 'HEAD', runFile: 'h.json', run: head },
    now,
  });
}

describe('replay compare noise', () => {
  it('records each side’s min–max per metric from its runs', () => {
    const ranges = replayRunRanges(threeRuns({ cost: [0.4, 0.6, 0.5], tools: [8, 12, 10], pass: [true, false, true] }).results);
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

  it('adds no label under 3 runs on either side', () => {
    expect(replayNoiseVerdict('meanCostUsd', { min: 1, max: 1, runs: 2 }, { min: 0.1, max: 0.1, runs: 3 })).toBeNull();
    expect(replayNoiseVerdict('meanCostUsd', null, { min: 0.1, max: 0.1, runs: 3 })).toBeNull();
    const cmp = fixture();
    expect(cmp.rows[0]!.verdict).toEqual({ passRate: null, meanCostUsd: null, meanToolCalls: null, meanWallMs: null });
    expect(cmp.summary).toBeNull();
    expect(formatReplayCompareTable(cmp)).not.toMatch(/verdict|noise/);
    expect(cmp.notes.join('\n')).toMatch(/Fewer than 3 runs/);
  });

  it('calls identical runs within noise, even when one run swings cost', () => {
    // The same build twice: one run is 30% dearer, which a raw delta would report.
    const cmp = compareThree(threeRuns({ cost: [0.5, 0.65, 0.45] }), threeRuns({ cost: [0.45, 0.5, 0.65] }));
    expect(cmp.rows[0]!.verdict).toEqual({
      passRate: 'within noise',
      meanCostUsd: 'within noise',
      meanToolCalls: 'within noise',
      meanWallMs: 'within noise',
    });
    expect(cmp.summary).toBe(
      'No delta cleared the run-to-run spread (every head run beat, or lost to, every base run): all 4 are within noise.',
    );
    expect(cmp.notes.join('\n')).not.toMatch(/Fewer than 3 runs/);
  });

  it('prints each side’s range, a verdict column, and which deltas are real', () => {
    const cmp = compareThree(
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
        'task   agent   runs         metric                 base                 head              Δ  verdict',
        'blogs  claude  3 runs each  pass               3/3 100%             3/3 100%              0  within noise',
        '                            cost    $0.55 ($0.50–$0.60)  $0.35 ($0.30–$0.40)  -$0.20 (-36%)  better',
        '                            tools            11 (10–12)            11 (9–13)              0  within noise',
        '                            time    1m05s (1m00s–1m10s)  1m25s (1m20s–1m30s)           +20s  worse',
        '',
        'Real deltas (every head run beat, or lost to, every base run): cost better, time worse. The other 2 are within noise.',
      ].join('\n'),
    );
    const md = formatReplayCompareMarkdown(cmp);
    expect(md).toContain('| task × agent | runs | metric | base | head | Δ | verdict |');
    expect(md).toContain('|  |  | cost | $0.55 ($0.50–$0.60) | $0.35 ($0.30–$0.40) | -$0.20 (-36%) | better |');
    expect(md).toContain('Real deltas (every head run beat, or lost to, every base run): cost better, time worse.');
  });

  it('words one leftover delta in the singular', () => {
    const row = (passRate: 'better' | 'within noise', cost: 'better' | 'within noise' | null) => ({
      task: 't',
      agent: 'claude',
      base: null,
      head: null,
      delta: { passRate: null, meanCostUsd: null, meanToolCalls: null, meanWallMs: null },
      ranges: { base: null, head: null },
      verdict: { passRate, meanCostUsd: cost, meanToolCalls: null, meanWallMs: null },
    });
    expect(replayCompareSummary([row('better', 'within noise')])).toMatch(/: pass better\. The other one is within noise\.$/);
    expect(replayCompareSummary([row('within noise', null)])).toMatch(/: it is within noise\.$/);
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
    const cmp = compareThree(base, head);
    expect(cmp.rows[1]!.verdict?.meanCostUsd).toBeNull();
    expect(cmp.rows[1]!.verdict?.meanToolCalls).toBe('better');
    expect(cmp.summary).toBe(
      'Real deltas (every head run beat, or lost to, every base run): blogs × claude cost better, docs × codex tools better. The other 5 are within noise.',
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
