import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatColumns, formatCost, formatDuration, formatMean, replayStamp } from './record.js';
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
 * two sides' min–max ranges do not overlap. Otherwise `within noise`.
 */
export type ReplayCompareVerdict = 'better' | 'worse' | 'within noise';

/** Runs each side needs on a metric before its delta is labeled. */
export const REPLAY_NOISE_MIN_RUNS = 3;

/** One task × agent on both sides. A pair only one side ran has the other null. */
export interface ReplayCompareRow {
  task: string;
  agent: string;
  base: ReplaySummary | null;
  head: ReplaySummary | null;
  delta: ReplayCompareDelta;
  /** Each side's run-to-run spread. Absent in comparisons from before it was recorded. */
  ranges?: { base: ReplayCompareRanges | null; head: ReplayCompareRanges | null };
  /** Null for a metric either side ran fewer than {@link REPLAY_NOISE_MIN_RUNS} times. */
  verdict?: Record<ReplayCompareMetric, ReplayCompareVerdict | null>;
}

/** `.context/replay/compare-<time>.json` */
export interface ReplayComparison {
  version: 1;
  createdAt: string;
  base: ReplayCompareSide;
  head: ReplayCompareSide;
  rows: ReplayCompareRow[];
  /**
   * Which deltas cleared the run-to-run spread; null when no pair ran
   * {@link REPLAY_NOISE_MIN_RUNS} times on both sides.
   */
  summary?: string | null;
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

const METRICS: readonly ReplayCompareMetric[] = ['passRate', 'meanCostUsd', 'meanToolCalls', 'meanWallMs'];

/** What one run contributes to each metric. */
const PER_RUN: Record<ReplayCompareMetric, (r: ReplayResult) => number | null> = {
  passRate: (r) => (r.pass ? 100 : 0),
  meanCostUsd: (r) => r.costUsd,
  meanToolCalls: (r) => r.toolCalls,
  meanWallMs: (r) => r.wallMs,
};

const METRIC_LABEL: Record<ReplayCompareMetric, string> = {
  passRate: 'pass',
  meanCostUsd: 'cost',
  meanToolCalls: 'tools',
  meanWallMs: 'time',
};

/** Lowest and highest value per metric across one pair's runs. */
export function replayRunRanges(runs: readonly ReplayResult[]): ReplayCompareRanges {
  const ranges = {} as ReplayCompareRanges;
  for (const m of METRICS) {
    const values = runs.map(PER_RUN[m]).filter((v): v is number => v != null);
    ranges[m] = values.length ? { min: Math.min(...values), max: Math.max(...values), runs: values.length } : null;
  }
  return ranges;
}

/**
 * `better` / `worse` only when the head's range clears the base's (no
 * overlap, touching counts as overlap); `within noise` otherwise. Higher pass
 * is better; lower cost, tools, and time are. Null under
 * {@link REPLAY_NOISE_MIN_RUNS} runs on either side.
 */
export function replayNoiseVerdict(
  metric: ReplayCompareMetric,
  base: ReplayRunRange | null,
  head: ReplayRunRange | null,
): ReplayCompareVerdict | null {
  if (!base || !head || Math.min(base.runs, head.runs) < REPLAY_NOISE_MIN_RUNS) return null;
  const up = head.min > base.max;
  if (!up && !(head.max < base.min)) return 'within noise';
  return up === (metric === 'passRate') ? 'better' : 'worse';
}

function verdicts(base: ReplayCompareRanges | null, head: ReplayCompareRanges | null): ReplayCompareRow['verdict'] {
  const out = {} as NonNullable<ReplayCompareRow['verdict']>;
  for (const m of METRICS) out[m] = replayNoiseVerdict(m, base?.[m] ?? null, head?.[m] ?? null);
  return out;
}

/**
 * The line that says which deltas are real: those whose head range cleared
 * the base's. Null when no delta was labeled.
 */
export function replayCompareSummary(rows: readonly ReplayCompareRow[]): string | null {
  const labeled = rows.flatMap((row) =>
    METRICS.flatMap((m) => {
      const v = row.verdict?.[m];
      return v ? [{ row, m, v }] : [];
    }),
  );
  if (!labeled.length) return null;
  const real = labeled.filter((l) => l.v !== 'within noise');
  const rule = 'every head run beat, or lost to, every base run';
  if (!real.length) {
    const which = labeled.length === 1 ? 'it is' : `all ${labeled.length} are`;
    return `No delta cleared the run-to-run spread (${rule}): ${which} within noise.`;
  }
  const pairs = rows.length > 1;
  const list = real.map(({ row, m, v }) => `${pairs ? `${row.task} × ${row.agent} ` : ''}${METRIC_LABEL[m]} ${v}`);
  const rest = labeled.length - real.length;
  const others = !rest ? '' : rest === 1 ? ' The other one is within noise.' : ` The other ${rest} are within noise.`;
  return `Real deltas (${rule}): ${list.join(', ')}.${others}`;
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
  const runsByKey = (run: ReplayRunFile) => {
    const byKey = new Map<string, ReplayResult[]>();
    for (const r of run.results) {
      const runs = byKey.get(key(r));
      if (runs) runs.push(r);
      else byKey.set(key(r), [r]);
    }
    return byKey;
  };
  const baseRuns = runsByKey(base.run);
  const headRuns = runsByKey(head.run);
  const row = (b: ReplaySummary | null, h: ReplaySummary | null): ReplayCompareRow => {
    const { task, agent } = (h ?? b)!;
    const ranges = {
      base: b ? replayRunRanges(baseRuns.get(key(b)) ?? []) : null,
      head: h ? replayRunRanges(headRuns.get(key(h)) ?? []) : null,
    };
    const verdict = verdicts(ranges.base, ranges.head);
    return { task, agent, base: b, head: h, delta: replayCompareDelta(b, h), ranges, verdict };
  };
  const baseByKey = new Map(base.run.summary.map((s) => [key(s), s]));
  const rows: ReplayCompareRow[] = [];
  for (const h of head.run.summary) {
    const b = baseByKey.get(key(h)) ?? null;
    baseByKey.delete(key(h));
    rows.push(row(b, h));
  }
  for (const b of baseByKey.values()) rows.push(row(b, null));

  const notes: string[] = [];
  for (const [name, s] of [['base', base], ['head', head]] as const) {
    const elsewhere = s.run.results.filter((r) => !r.inProcess).length;
    if (elsewhere) {
      notes.push(`${name}: ${elsewhere} run(s) did not start in the replay process, so they did not measure that build.`);
    }
    if (s.run.promptBudget == null) {
      notes.push(`${name}: prompt words not measured${s.run.promptBudgetError ? ` (${s.run.promptBudgetError})` : ''}.`);
    }
  }
  if (head.run.sideboard.dirty) notes.push('head: the checkout had uncommitted changes; they were measured too.');
  if (rows.some((r) => !r.base || !r.head)) notes.push('A pair only one side ran shows — on the other.');
  if (Math.min(base.run.repeat, head.run.repeat) < 3) {
    notes.push('Fewer than 3 runs per pair: one run can swing pass rate and cost. Use --repeat 3 or more to decide.');
  }

  return {
    version: 1,
    createdAt: (input.now ?? (() => new Date()))().toISOString(),
    base: side(base),
    head: side(head),
    rows,
    summary: replayCompareSummary(rows),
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

function formatCostDelta(d: number | null, base: number | null | undefined): string {
  if (d == null) return '—';
  const usd = signed(d, (n) => `$${n.toFixed(2)}`, 0.01);
  if (usd === '0' || !base) return usd;
  return `${usd} (${signed(Math.round((d / base) * 100), (n) => `${n}%`)})`;
}

/** A mean both sides show the same way, and the step its delta rounds to. */
const MEANS = [
  ['tools', 'meanToolCalls', formatMean, 0.1],
  ['time', 'meanWallMs', formatDuration, 1000],
] as const;

/**
 * `mean (min–max)` once that side ran the metric {@link REPLAY_NOISE_MIN_RUNS}
 * times; the mean alone before that. Pass shows no range: its `k/n` is the spread.
 */
function withRange(mean: string, range: ReplayRunRange | null | undefined, text: (n: number) => string): string {
  if (!range || range.runs < REPLAY_NOISE_MIN_RUNS) return mean;
  return `${mean} (${text(range.min)}–${text(range.max)})`;
}

/** Rows of `metric  base  head  Δ  verdict` for one pair. */
function metricRows(row: ReplayCompareRow): string[][] {
  const { base: b, head: h, delta: d, ranges: r, verdict: v } = row;
  return [
    ['pass', formatPass(b), formatPass(h), formatPassDelta(d.passRate), v?.passRate ?? ''],
    [
      'cost',
      withRange(formatCost(b?.meanCostUsd ?? null), r?.base?.meanCostUsd, formatCost),
      withRange(formatCost(h?.meanCostUsd ?? null), r?.head?.meanCostUsd, formatCost),
      formatCostDelta(d.meanCostUsd, b?.meanCostUsd),
      v?.meanCostUsd ?? '',
    ],
    ...MEANS.map(([label, key, text, step]) => {
      const delta = d[key];
      return [
        label,
        b ? withRange(text(b[key]), r?.base?.[key], text) : '—',
        h ? withRange(text(h[key]), r?.head?.[key], text) : '—',
        delta == null ? '—' : signed(delta, text, step),
        v?.[key] ?? '',
      ];
    }),
  ];
}

/** Every pair's metric rows, its first row led by `lead(row)` and the rest by blanks. */
function blockRows(cmp: ReplayComparison, lead: (row: ReplayCompareRow) => string[]): string[][] {
  return cmp.rows.flatMap((row) => {
    const first = lead(row);
    return metricRows(row).map((m, i) => [...(i === 0 ? first : first.map(() => '')), ...m]);
  });
}

/** Any delta labeled, so the table has a verdict column. */
function hasVerdicts(cmp: ReplayComparison): boolean {
  return cmp.rows.some((row) => METRICS.some((m) => row.verdict?.[m]));
}

function sideLabel(s: ReplayCompareSide): string {
  const commit = s.commit ? ` ${s.commit.slice(0, 10)}` : '';
  return `${s.ref}${commit}${s.dirty ? ' (uncommitted changes)' : ''}`;
}

function runsLabel(row: ReplayCompareRow): string {
  const runs = [row.base?.runs, row.head?.runs].map((n) => (n == null ? '—' : String(n)));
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
  const verdict = hasVerdicts(cmp);
  // The verdict reads left-aligned, after the right-aligned numbers.
  const table = formatColumns(
    ['task', 'agent', 'runs', 'metric', 'base', 'head', 'Δ'],
    rows.map((r) => r.slice(0, -1)),
    4,
  ).map((line, i) => (verdict ? `${line}  ${i === 0 ? 'verdict' : rows[i - 1]!.at(-1)}`.trimEnd() : line));
  return [
    `base: ${sideLabel(cmp.base)}`,
    `head: ${sideLabel(cmp.head)}`,
    promptWordsLine(cmp, 'prompt words'),
    '',
    ...table,
    ...(cmp.summary ? ['', cmp.summary] : []),
    ...(cmp.notes.length ? ['', ...cmp.notes] : []),
  ].join('\n');
}

function mdCell(text: string): string {
  return text.replace(/\|/g, '\\|');
}

/** The same table as markdown, for a pull request. */
export function formatReplayCompareMarkdown(cmp: ReplayComparison): string {
  const verdict = hasVerdicts(cmp);
  const lines = [
    `Base: \`${sideLabel(cmp.base)}\` · Head: \`${sideLabel(cmp.head)}\` · ${promptWordsLine(cmp, 'Prompt words')}`,
    '',
    `| task × agent | runs | metric | base | head | Δ |${verdict ? ' verdict |' : ''}`,
    `|---|---|---|--:|--:|--:|${verdict ? '---|' : ''}`,
    ...blockRows(cmp, (row) => [`\`${row.task}\` × ${row.agent}`, runsLabel(row)]).map(
      (cells) => `| ${(verdict ? cells : cells.slice(0, -1)).map(mdCell).join(' | ')} |`,
    ),
  ];
  if (cmp.summary) lines.push('', cmp.summary);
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
