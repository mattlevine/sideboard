import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatColumns, formatCost, formatDuration, formatMean, replayStamp } from './record.js';
import type { ReplayRunFile, ReplaySummary } from './types.js';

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

/** One task × agent on both sides. A pair only one side ran has the other null. */
export interface ReplayCompareRow {
  task: string;
  agent: string;
  base: ReplaySummary | null;
  head: ReplaySummary | null;
  delta: ReplayCompareDelta;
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

function side(ref: string, run: ReplayRunFile, runFile: string, commit: string | null): ReplayCompareSide {
  return {
    ref,
    commit: run.sideboard.commit ?? commit,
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
  base: { ref: string; commit?: string | null; runFile: string; run: ReplayRunFile };
  head: { ref: string; commit?: string | null; runFile: string; run: ReplayRunFile };
  now?: () => Date;
}): ReplayComparison {
  const { base, head } = input;
  const key = (s: { task: string; agent: string }) => `${s.task}\u0000${s.agent}`;
  const baseByKey = new Map(base.run.summary.map((s) => [key(s), s]));
  const rows: ReplayCompareRow[] = [];
  for (const h of head.run.summary) {
    const b = baseByKey.get(key(h)) ?? null;
    baseByKey.delete(key(h));
    rows.push({ task: h.task, agent: h.agent, base: b, head: h, delta: replayCompareDelta(b, h) });
  }
  for (const b of baseByKey.values()) {
    rows.push({ task: b.task, agent: b.agent, base: b, head: null, delta: replayCompareDelta(b, null) });
  }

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
    base: side(base.ref, base.run, base.runFile, base.commit ?? null),
    head: side(head.ref, head.run, head.runFile, head.commit ?? null),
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

function formatCostDelta(d: number | null, base: number | null | undefined): string {
  if (d == null) return '—';
  const usd = signed(d, (n) => `$${n.toFixed(2)}`, 0.01);
  if (usd === '0' || !base) return usd;
  return `${usd} (${signed(Math.round((d / base) * 100), (n) => `${n}%`)})`;
}

/** Rows of `metric  base  head  Δ` for one pair. */
function metricRows(row: ReplayCompareRow): string[][] {
  const { base: b, head: h, delta: d } = row;
  return [
    ['pass', formatPass(b), formatPass(h), formatPassDelta(d.passRate)],
    [
      'cost',
      b ? formatCost(b.meanCostUsd) : '—',
      h ? formatCost(h.meanCostUsd) : '—',
      formatCostDelta(d.meanCostUsd, b?.meanCostUsd),
    ],
    [
      'tools',
      b ? formatMean(b.meanToolCalls) : '—',
      h ? formatMean(h.meanToolCalls) : '—',
      d.meanToolCalls == null ? '—' : signed(d.meanToolCalls, formatMean, 0.1),
    ],
    [
      'time',
      b ? formatDuration(b.meanWallMs) : '—',
      h ? formatDuration(h.meanWallMs) : '—',
      d.meanWallMs == null ? '—' : signed(d.meanWallMs, formatDuration, 1000),
    ],
  ];
}

function sideLabel(s: ReplayCompareSide): string {
  const commit = s.commit ? ` ${s.commit.slice(0, 10)}` : '';
  return `${s.ref}${commit}${s.dirty ? ' (uncommitted changes)' : ''}`;
}

function runsLabel(row: ReplayCompareRow): string {
  const runs = [row.base?.runs, row.head?.runs].map((n) => (n == null ? '—' : String(n)));
  return runs[0] === runs[1] ? `${runs[0]} run${runs[0] === '1' ? '' : 's'} each` : `runs ${runs[0]} / ${runs[1]}`;
}

function promptWordsLine(cmp: ReplayComparison): string {
  const { base, head } = cmp;
  const d = diff(head.promptWords, base.promptWords);
  const words = (n: number | null) => (n == null ? '—' : String(n));
  return `prompt words: ${words(base.promptWords)} → ${words(head.promptWords)}${d == null ? '' : ` (${signed(d, String)})`}`;
}

/** The terminal table: one block of pass, cost, tools, and time per task × agent. */
export function formatReplayCompareTable(cmp: ReplayComparison): string {
  const rows: string[][] = [];
  for (const row of cmp.rows) {
    metricRows(row).forEach((m, i) =>
      rows.push(i === 0 ? [row.task, row.agent, runsLabel(row), ...m] : ['', '', '', ...m]),
    );
  }
  return [
    `base: ${sideLabel(cmp.base)}`,
    `head: ${sideLabel(cmp.head)}`,
    promptWordsLine(cmp),
    '',
    ...formatColumns(['task', 'agent', 'runs', 'metric', 'base', 'head', 'Δ'], rows, 4),
    ...(cmp.notes.length ? ['', ...cmp.notes] : []),
  ].join('\n');
}

function mdCell(text: string): string {
  return text.replace(/\|/g, '\\|');
}

/** The same table as markdown, for a pull request. */
export function formatReplayCompareMarkdown(cmp: ReplayComparison): string {
  const lines = [
    `Base: \`${sideLabel(cmp.base)}\` · Head: \`${sideLabel(cmp.head)}\` · ${promptWordsLine(cmp).replace(/^p/, 'P')}`,
    '',
    '| task × agent | runs | metric | base | head | Δ |',
    '|---|---|---|--:|--:|--:|',
  ];
  for (const row of cmp.rows) {
    metricRows(row).forEach((m, i) => {
      const label = i === 0 ? `\`${row.task}\` × ${row.agent}` : '';
      const runs = i === 0 ? runsLabel(row) : '';
      lines.push(`| ${[label, runs, ...m].map(mdCell).join(' | ')} |`);
    });
  }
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
