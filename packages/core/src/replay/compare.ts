import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatColumns, formatDuration, formatMean, replayStamp, summarizeReplay } from './record.js';
import type { ReplayResult, ReplayRunFile, ReplaySummary } from './types.js';

/** One side of a comparison: the Sideboard build that ran the suite, and its run file. */
export interface ReplayCompareSide {
  /** What the person asked for (`origin/main`, `HEAD`). */
  ref: string;
  /** The commit that ref resolved to; the run file's own `sideboard.commit` when it has one. */
  commit: string | null;
  /** The build had uncommitted changes (HEAD only; a base worktree is always clean). */
  dirty: boolean | null;
  /** `.context/replay/<time>.json` that side wrote. */
  runFile: string;
  /** Injected prompt words that build measured; null when not measured. */
  promptWords: number | null;
}

/** Head minus base. Null when either side has no value. */
export interface ReplayCompareDelta {
  /** Percentage points. */
  passRate: number | null;
  meanCostUsd: number | null;
  meanToolCalls: number | null;
  meanWallMs: number | null;
}

/** A metric the comparison reports, keyed as in {@link ReplayCompareDelta}. */
export type ReplayCompareMetric = keyof ReplayCompareDelta;

/** One metric's lowest and highest value across one side's runs of a pair. Pass is 0 or 100 per run. */
export interface ReplayRunRange {
  min: number;
  max: number;
  /** Runs that reported this metric (cost can be missing). */
  runs: number;
}

export type ReplayCompareRanges = Record<ReplayCompareMetric, ReplayRunRange | null>;

/**
 * `better` / `worse`: every head run beat (or lost to) every base run, so the
 * two sides' min–max ranges do not overlap. `within noise` when they overlap.
 * `unmeasured`: under {@link REPLAY_NOISE_MIN_RUNS} measured runs on a side.
 */
export type ReplayCompareVerdict = 'better' | 'worse' | 'within noise' | 'unmeasured';

/** Measured runs each side needs on a metric before its delta is labeled. */
export const REPLAY_NOISE_MIN_RUNS = 3;

/**
 * One task × agent on both sides, from the runs that measured that side's
 * build (the turn started in the replay process). A side with no such run has
 * a null summary; `unmeasured` says whether it ran the pair at all.
 */
export interface ReplayCompareRow {
  task: string;
  agent: string;
  base: ReplaySummary | null;
  head: ReplaySummary | null;
  /** Runs left out because they did not start in the replay process (a setup failure, or another host). */
  unmeasured: { base: number; head: number };
  delta: ReplayCompareDelta;
  /** Each side's run-to-run spread. */
  ranges: { base: ReplayCompareRanges | null; head: ReplayCompareRanges | null };
  /**
   * Null for every metric when either side ran fewer than
   * {@link REPLAY_NOISE_MIN_RUNS} passes (`--repeat`); otherwise a label per metric.
   */
  verdict: Record<ReplayCompareMetric, ReplayCompareVerdict | null>;
}

/** `.context/replay/compare-<time>.json` */
export interface ReplayComparison {
  version: 1;
  createdAt: string;
  base: ReplayCompareSide;
  head: ReplayCompareSide;
  rows: ReplayCompareRow[];
  /** Why a delta may not mean what it says: turns that ran elsewhere, a dirty head, few runs. */
  notes: string[];
}

function diff(head: number | null | undefined, base: number | null | undefined): number | null {
  return head == null || base == null ? null : head - base;
}

/** Head minus base for one task × agent. */
export function replayCompareDelta(base: ReplaySummary | null, head: ReplaySummary | null): ReplayCompareDelta {
  return {
    passRate: base && head ? (head.passRate - base.passRate) * 100 : null,
    meanCostUsd: diff(head?.meanCostUsd, base?.meanCostUsd),
    meanToolCalls: diff(head?.meanToolCalls, base?.meanToolCalls),
    meanWallMs: diff(head?.meanWallMs, base?.meanWallMs),
  };
}

/**
 * Each metric's table label, what one run contributes to it (the values
 * `summarizeReplay` averages; pass as 0 or 100 points), and which way is better.
 */
const METRIC: Record<
  ReplayCompareMetric,
  { label: string; perRun: (r: ReplayResult) => number | null; higherIsBetter: boolean }
> = {
  passRate: { label: 'pass', perRun: (r) => (r.pass ? 100 : 0), higherIsBetter: true },
  meanCostUsd: { label: 'cost', perRun: (r) => r.costUsd, higherIsBetter: false },
  meanToolCalls: { label: 'tools', perRun: (r) => r.toolCalls, higherIsBetter: false },
  meanWallMs: { label: 'time', perRun: (r) => r.wallMs, higherIsBetter: false },
};
const METRICS = Object.keys(METRIC) as ReplayCompareMetric[];

/** Lowest and highest value per metric across one pair's runs. */
export function replayRunRanges(runs: readonly ReplayResult[]): ReplayCompareRanges {
  const ranges = {} as ReplayCompareRanges;
  for (const m of METRICS) {
    const values = runs.map(METRIC[m].perRun).filter((v): v is number => v != null);
    ranges[m] = values.length ? { min: Math.min(...values), max: Math.max(...values), runs: values.length } : null;
  }
  return ranges;
}

/**
 * `better` / `worse` only when the head's range clears the base's (no
 * overlap, touching counts as overlap); `within noise` otherwise. Higher pass
 * is better; lower cost, tools, and time are. `unmeasured` under
 * {@link REPLAY_NOISE_MIN_RUNS} measured runs on either side.
 */
export function replayNoiseVerdict(
  metric: ReplayCompareMetric,
  base: ReplayRunRange | null,
  head: ReplayRunRange | null,
): ReplayCompareVerdict {
  if (!base || !head || Math.min(base.runs, head.runs) < REPLAY_NOISE_MIN_RUNS) return 'unmeasured';
  const up = head.min > base.max;
  if (!up && !(head.max < base.min)) return 'within noise';
  return up === METRIC[metric].higherIsBetter ? 'better' : 'worse';
}

/**
 * The line that says which deltas are real: those whose head range cleared
 * the base's. Null when no delta was labeled.
 */
export function replayCompareSummary(rows: readonly ReplayCompareRow[]): string | null {
  const labeled = rows.flatMap((row) =>
    METRICS.flatMap((m) => {
      const v = row.verdict[m];
      return v ? [{ row, m, v }] : [];
    }),
  );
  if (!labeled.length) return null;
  const count = (v: ReplayCompareVerdict) => labeled.filter((l) => l.v === v).length;
  const real = labeled.filter((l) => l.v === 'better' || l.v === 'worse');
  const rule = 'every head run beat, or lost to, every base run';
  const pairs = rows.length > 1;
  const list = real.map(({ row, m, v }) => `${pairs ? `${row.task} × ${row.agent} ` : ''}${METRIC[m].label} ${v}`);
  const noise = count('within noise');
  const unmeasured = count('unmeasured');
  return [
    real.length ? `Real deltas (${rule}): ${list.join(', ')}.` : `No delta cleared the run-to-run spread (${rule}).`,
    noise ? `${noise} within noise.` : '',
    unmeasured
      ? `${unmeasured} unmeasured (fewer than ${REPLAY_NOISE_MIN_RUNS} runs that started in the replay process).`
      : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/** One side's input: the ref asked for, the commit it resolved to, and the run that build wrote. */
export interface ReplayCompareInput {
  ref: string;
  commit?: string | null;
  runFile: string;
  run: ReplayRunFile;
}

function side({ ref, commit, runFile, run }: ReplayCompareInput): ReplayCompareSide {
  return {
    ref,
    commit: run.sideboard.commit ?? commit ?? null,
    dirty: run.sideboard.dirty,
    runFile,
    promptWords: run.promptBudget?.totalWords ?? null,
  };
}

/**
 * Pair the two runs' summaries by task × agent, head's order first, then any
 * pair only the base ran.
 */
export function compareReplayRuns(input: {
  base: ReplayCompareInput;
  head: ReplayCompareInput;
  now?: () => Date;
}): ReplayComparison {
  const { base, head } = input;
  const key = (s: { task: string; agent: string }) => `${s.task}\u0000${s.agent}`;
  /** Every attempt per task × agent, in first-run order. */
  const attemptsByKey = (run: ReplayRunFile) => {
    const byKey = new Map<string, ReplayResult[]>();
    for (const r of run.results) {
      const runs = byKey.get(key(r));
      if (runs) runs.push(r);
      else byKey.set(key(r), [r]);
    }
    return byKey;
  };
  const baseAttempts = attemptsByKey(base.run);
  const headAttempts = attemptsByKey(head.run);
  // A pass under the threshold labels nothing; at or over it, every metric gets a label.
  const labeling = Math.min(base.run.repeat, head.run.repeat) >= REPLAY_NOISE_MIN_RUNS;
  /** Only runs that started in the replay process measured that side's build. */
  const measure = (attempts: ReplayResult[] | undefined) => {
    const measured = (attempts ?? []).filter((r) => r.inProcess);
    return {
      summary: summarizeReplay(measured)[0] ?? null,
      ranges: attempts ? replayRunRanges(measured) : null,
      unmeasured: (attempts?.length ?? 0) - measured.length,
    };
  };
  const rows: ReplayCompareRow[] = [];
  for (const [k, attempts] of [...headAttempts, ...[...baseAttempts].filter(([k]) => !headAttempts.has(k))]) {
    const { task, agent } = attempts[0]!;
    const b = measure(baseAttempts.get(k));
    const h = measure(headAttempts.get(k));
    const verdict = {} as ReplayCompareRow['verdict'];
    for (const m of METRICS) {
      verdict[m] = labeling ? replayNoiseVerdict(m, b.ranges?.[m] ?? null, h.ranges?.[m] ?? null) : null;
    }
    rows.push({
      task,
      agent,
      base: b.summary,
      head: h.summary,
      unmeasured: { base: b.unmeasured, head: h.unmeasured },
      delta: replayCompareDelta(b.summary, h.summary),
      ranges: { base: b.ranges, head: h.ranges },
      verdict,
    });
  }

  const notes: string[] = [];
  for (const [name, s] of [['base', base], ['head', head]] as const) {
    const elsewhere = s.run.results.filter((r) => !r.inProcess).length;
    if (elsewhere) {
      notes.push(
        `${name}: ${elsewhere} run(s) did not start in the replay process, so they did not measure that build; ` +
          'they are left out.',
      );
    }
    if (s.run.promptBudget == null) {
      notes.push(`${name}: prompt words not measured${s.run.promptBudgetError ? ` (${s.run.promptBudgetError})` : ''}.`);
    }
  }
  if (head.run.sideboard.dirty) notes.push('head: the checkout had uncommitted changes; they were measured too.');
  const ran = (row: ReplayCompareRow, side: 'base' | 'head') => row[side] != null || row.unmeasured[side] > 0;
  if (rows.some((r) => !ran(r, 'base') || !ran(r, 'head'))) {
    notes.push('A pair only one side ran shows — on the other.');
  }
  if (Math.min(base.run.repeat, head.run.repeat) < REPLAY_NOISE_MIN_RUNS) {
    notes.push('Fewer than 3 runs per pair: one run can swing pass rate and cost. Use --repeat 3 or more to decide.');
  }

  return {
    version: 1,
    createdAt: (input.now ?? (() => new Date()))().toISOString(),
    base: side(base),
    head: side(head),
    rows,
    notes,
  };
}

/** `+x` / `-x`, or `0` when `n` rounds to zero at the precision `text` shows (`step`). */
function signed(n: number, text: (abs: number) => string, step = 1): string {
  if (Math.round(Math.abs(n) / step) === 0) return '0';
  return `${n > 0 ? '+' : '-'}${text(Math.abs(n))}`;
}

function formatPass(s: ReplaySummary | null): string {
  return s ? `${s.passed}/${s.runs} ${Math.round(s.passRate * 100)}%` : '—';
}

function formatPassDelta(pts: number | null): string {
  return pts == null ? '—' : signed(Math.round(pts), (n) => `${n} pts`);
}

/**
 * Decimals for one row's costs: 2, or more (up to 6) while a nonzero cost or
 * delta would print as zero or a side's min and max would print the same.
 */
function costDecimals(row: ReplayCompareRow): number {
  const { base: b, head: h, delta, ranges } = row;
  const sides = [ranges.base?.meanCostUsd, ranges.head?.meanCostUsd].filter((r) => r != null);
  const values = [b?.meanCostUsd, h?.meanCostUsd, delta.meanCostUsd, ...sides.flatMap((r) => [r.min, r.max])];
  const nonzero = values.filter((v): v is number => v != null && Math.abs(v) > 1e-9);
  for (let dp = 2; dp < 6; dp++) {
    const zeroed = nonzero.some((v) => Number(Math.abs(v).toFixed(dp)) === 0);
    const flat = sides.some((r) => r.max - r.min > 1e-9 && r.min.toFixed(dp) === r.max.toFixed(dp));
    if (!zeroed && !flat) return dp;
  }
  return 6;
}

function formatUsd(usd: number | null, dp: number): string {
  return usd == null ? '—' : `$${usd.toFixed(dp)}`;
}

function formatCostDelta(d: number | null, base: number | null | undefined, dp: number): string {
  if (d == null) return '—';
  const usd = signed(d, (n) => formatUsd(n, dp), 10 ** -dp);
  if (usd === '0' || !base) return usd;
  return `${usd} (${signed(Math.round((d / base) * 100), (n) => `${n}%`)})`;
}

/** A mean both sides show the same way, and the step its delta rounds to. */
const MEANS = [
  ['meanToolCalls', formatMean, 0.1],
  ['meanWallMs', formatDuration, 1000],
] as const;

/**
 * `mean (min–max)` once that side measured the metric {@link REPLAY_NOISE_MIN_RUNS}
 * times; the mean alone before that.
 */
function withRange(mean: string, range: ReplayRunRange | null | undefined, text: (n: number) => string): string {
  if (!range || range.runs < REPLAY_NOISE_MIN_RUNS) return mean;
  return `${mean} (${text(range.min)}–${text(range.max)})`;
}

/** One table row: `metric  base  head  Δ`, and its verdict ('' when unlabeled). */
interface TableRow {
  cells: string[];
  verdict: string;
}

/** The pass, cost, tools, and time rows for one pair. */
function metricRows(row: ReplayCompareRow): TableRow[] {
  const { base: b, head: h, delta: d, ranges: r, verdict: v } = row;
  const pct = (n: number) => `${Math.round(n)}%`;
  const dp = costDecimals(row);
  const usd = (n: number | null) => formatUsd(n, dp);
  return [
    {
      cells: [
        METRIC.passRate.label,
        withRange(formatPass(b), r.base?.passRate, pct),
        withRange(formatPass(h), r.head?.passRate, pct),
        formatPassDelta(d.passRate),
      ],
      verdict: v.passRate ?? '',
    },
    {
      cells: [
        METRIC.meanCostUsd.label,
        withRange(usd(b?.meanCostUsd ?? null), r.base?.meanCostUsd, usd),
        withRange(usd(h?.meanCostUsd ?? null), r.head?.meanCostUsd, usd),
        formatCostDelta(d.meanCostUsd, b?.meanCostUsd, dp),
      ],
      verdict: v.meanCostUsd ?? '',
    },
    ...MEANS.map(([key, text, step]) => {
      const delta = d[key];
      return {
        cells: [
          METRIC[key].label,
          b ? withRange(text(b[key]), r.base?.[key], text) : '—',
          h ? withRange(text(h[key]), r.head?.[key], text) : '—',
          delta == null ? '—' : signed(delta, text, step),
        ],
        verdict: v[key] ?? '',
      };
    }),
  ];
}

/** Every pair's metric rows, its first row led by `lead(row)` and the rest by blanks. */
function blockRows(cmp: ReplayComparison, lead: (row: ReplayCompareRow) => string[]): TableRow[] {
  return cmp.rows.flatMap((row) => {
    const first = lead(row);
    return metricRows(row).map((m, i) => ({ ...m, cells: [...(i === 0 ? first : first.map(() => '')), ...m.cells] }));
  });
}

function sideLabel(s: ReplayCompareSide): string {
  const commit = s.commit ? ` ${s.commit.slice(0, 10)}` : '';
  return `${s.ref}${commit}${s.dirty ? ' (uncommitted changes)' : ''}`;
}

/** Measured runs per side; `0` when a side ran the pair but none measured it, `—` when it never ran it. */
function runsLabel(row: ReplayCompareRow): string {
  const runs = (['base', 'head'] as const).map((s) => {
    const n = row[s]?.runs ?? (row.unmeasured[s] > 0 ? 0 : null);
    return n == null ? '—' : String(n);
  });
  return runs[0] === runs[1] ? `${runs[0]} run${runs[0] === '1' ? '' : 's'} each` : `runs ${runs[0]} / ${runs[1]}`;
}

function promptWordsLine(cmp: ReplayComparison, label: string): string {
  const { base, head } = cmp;
  const d = diff(head.promptWords, base.promptWords);
  const words = (n: number | null) => (n == null ? '—' : String(n));
  return `${label}: ${words(base.promptWords)} → ${words(head.promptWords)}${d == null ? '' : ` (${signed(d, String)})`}`;
}

/** The terminal table: one block of pass, cost, tools, and time per task × agent. */
export function formatReplayCompareTable(cmp: ReplayComparison): string {
  const rows = blockRows(cmp, (row) => [row.task, row.agent, runsLabel(row)]);
  const summary = replayCompareSummary(cmp.rows);
  const [header, ...body] = formatColumns(
    ['task', 'agent', 'runs', 'metric', 'base', 'head', 'Δ'],
    rows.map((r) => r.cells),
    4,
  );
  // The verdict reads left-aligned, after the right-aligned numbers.
  const table = summary
    ? [`${header}  verdict`, ...body.map((line, i) => `${line}  ${rows[i]!.verdict}`.trimEnd())]
    : [header!, ...body];
  return [
    `base: ${sideLabel(cmp.base)}`,
    `head: ${sideLabel(cmp.head)}`,
    promptWordsLine(cmp, 'prompt words'),
    '',
    ...table,
    ...(summary ? ['', summary] : []),
    ...(cmp.notes.length ? ['', ...cmp.notes] : []),
  ].join('\n');
}

function mdCell(text: string): string {
  return text.replace(/\|/g, '\\|');
}

/** The same table as markdown, for a pull request. */
export function formatReplayCompareMarkdown(cmp: ReplayComparison): string {
  const summary = replayCompareSummary(cmp.rows);
  const lines = [
    `Base: \`${sideLabel(cmp.base)}\` · Head: \`${sideLabel(cmp.head)}\` · ${promptWordsLine(cmp, 'Prompt words')}`,
    '',
    `| task × agent | runs | metric | base | head | Δ |${summary ? ' verdict |' : ''}`,
    `|---|---|---|--:|--:|--:|${summary ? '---|' : ''}`,
    ...blockRows(cmp, (row) => [`\`${row.task}\` × ${row.agent}`, runsLabel(row)]).map(
      ({ cells, verdict }) => `| ${(summary ? [...cells, verdict] : cells).map(mdCell).join(' | ')} |`,
    ),
  ];
  if (summary) lines.push('', summary);
  if (cmp.notes.length) lines.push('', ...cmp.notes.map((n) => `- ${n}`));
  return lines.join('\n');
}

/** `<dir>/compare-<time>.json` and `.md`; returns both paths. */
export function writeReplayComparison(dir: string, cmp: ReplayComparison): { json: string; markdown: string } {
  mkdirSync(dir, { recursive: true });
  const base = join(dir, `compare-${replayStamp(cmp.createdAt)}`);
  writeFileSync(`${base}.json`, `${JSON.stringify(cmp, null, 2)}\n`);
  writeFileSync(`${base}.md`, `${formatReplayCompareMarkdown(cmp)}\n`);
  return { json: `${base}.json`, markdown: `${base}.md` };
}
