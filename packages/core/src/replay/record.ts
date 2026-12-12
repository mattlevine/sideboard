import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isNonTurnAgentText } from '../threads/injected-notices.js';
import type { ThreadMessage, TokenUsage } from '../types/thread.js';
import type { PromptBudgetTotal, ReplayResult, ReplayRunFile, ReplaySummary } from './types.js';

/**
 * Sum the table `pnpm --filter @sideboard-ai/core prompt-budget` prints
 * (`surface  words  budget  [OVER]`). Null when no rows are found.
 */
export function parsePromptBudgetTable(text: string): PromptBudgetTotal | null {
  const surfaces: Record<string, number> = {};
  for (const line of text.split('\n')) {
    const m = /^([a-z][\w.-]*)\s+(\d+)\s+(\d+)(?:\s+OVER)?$/.exec(line.trim());
    if (m) surfaces[m[1]!] = Number(m[2]);
  }
  const names = Object.keys(surfaces);
  if (!names.length) return null;
  return { totalWords: names.reduce((n, k) => n + surfaces[k]!, 0), surfaces };
}

/** Turns and top-level tool calls from a chat's agent replies (not Sideboard notices). */
export function countAgentWork(messages: readonly ThreadMessage[]): {
  turns: number;
  toolCalls: number;
} {
  let turns = 0;
  let toolCalls = 0;
  for (const m of messages) {
    // Sideboard's own notices and status lines are agent-role rows, not turns.
    if (m.role !== 'agent' || isNonTurnAgentText(m.text, m.origin)) continue;
    turns += 1;
    for (const p of m.parts ?? []) {
      if (p.type === 'tool' && !p.parentId) toolCalls += 1;
    }
  }
  return { turns, toolCalls };
}

export function usageTokens(u: TokenUsage | null | undefined): ReplayResult['tokens'] {
  if (!u) return null;
  return {
    input: u.inputTokens,
    output: u.outputTokens,
    cacheRead: u.cacheReadTokens ?? 0,
    cacheWrite: u.cacheWriteTokens ?? 0,
  };
}

/** An ISO time as a file name: `2026-12-11T18-04-05-123Z`, sortable and safe. */
export function replayStamp(iso: string): string {
  return iso.replace(/[:.]/g, '-');
}

/** Write the run to `<dir>/<startedAt stamp>.json` and return that path. */
export function writeReplayRun(dir: string, run: ReplayRunFile): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${replayStamp(run.startedAt)}.json`);
  writeFileSync(path, `${JSON.stringify(run, null, 2)}\n`);
  return path;
}

function mean(values: readonly number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

/** Pass rate and mean cost, turns, tools, and time per task × agent, in first-run order. */
export function summarizeReplay(results: readonly ReplayResult[]): ReplaySummary[] {
  const groups = new Map<string, ReplayResult[]>();
  for (const r of results) {
    const key = `${r.task}\u0000${r.agent}`;
    const group = groups.get(key);
    if (group) group.push(r);
    else groups.set(key, [r]);
  }
  return [...groups.values()].map((runs) => {
    const passed = runs.filter((r) => r.pass).length;
    const costs = runs.map((r) => r.costUsd).filter((c): c is number => c != null);
    return {
      task: runs[0]!.task,
      agent: runs[0]!.agent,
      runs: runs.length,
      passed,
      passRate: passed / runs.length,
      meanCostUsd: costs.length ? mean(costs) : null,
      meanTurns: mean(runs.map((r) => r.turns)),
      meanToolCalls: mean(runs.map((r) => r.toolCalls)),
      meanWallMs: mean(runs.map((r) => r.wallMs)),
    };
  });
}

export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s` : `${s}s`;
}

/** Columns from `firstNumeric` on are right-aligned. */
export function formatColumns(header: string[], rows: string[][], firstNumeric: number): string[] {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cells: string[]) =>
    cells
      .map((c, i) => (i >= firstNumeric ? c.padStart(widths[i]!) : c.padEnd(widths[i]!)))
      .join('  ')
      .trimEnd();
  return [line(header), ...rows.map(line)];
}

export function formatCost(usd: number | null): string {
  return usd == null ? '—' : `$${usd.toFixed(2)}`;
}

export function formatMean(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

/**
 * One row per run, then (when a pair ran more than once) a pass rate and
 * means per task × agent, then a pass and cost line per agent.
 */
export function formatReplayTable(
  results: readonly ReplayResult[],
  /** The run file's summary, when the caller already has it. */
  summary?: readonly ReplaySummary[],
): string {
  const repeated = results.some((r) => r.run > 1);
  const header = [
    'task',
    'agent',
    ...(repeated ? ['run'] : []),
    'model',
    'pass',
    'cost',
    'turns',
    'tools',
    'time',
    'words',
  ];
  const rows = results.map((r) => [
    r.task,
    r.agent,
    ...(repeated ? [String(r.run)] : []),
    r.model ?? 'default',
    r.pass ? 'PASS' : 'FAIL',
    formatCost(r.costUsd),
    String(r.turns),
    String(r.toolCalls),
    formatDuration(r.wallMs),
    r.promptWords == null ? '—' : String(r.promptWords),
  ]);
  const out = formatColumns(header, rows, header.indexOf('cost'));

  if (repeated) {
    out.push('');
    out.push(
      ...formatColumns(
        ['task', 'agent', 'runs', 'pass rate', 'mean cost', 'mean turns', 'mean tools', 'mean time'],
        (summary ?? summarizeReplay(results)).map((s) => [
          s.task,
          s.agent,
          String(s.runs),
          `${s.passed}/${s.runs} ${Math.round(s.passRate * 100)}%`,
          formatCost(s.meanCostUsd),
          formatMean(s.meanTurns),
          formatMean(s.meanToolCalls),
          formatDuration(s.meanWallMs),
        ]),
        2,
      ),
    );
  }

  const agents = [...new Set(results.map((r) => r.agent))];
  if (agents.length) out.push('');
  for (const agent of agents) {
    const mine = results.filter((r) => r.agent === agent);
    const passed = mine.filter((r) => r.pass).length;
    const costs = mine.map((r) => r.costUsd).filter((c): c is number => c != null);
    const cost = costs.length ? formatCost(costs.reduce((a, b) => a + b, 0)) : 'no cost reported';
    out.push(`${agent}: ${passed}/${mine.length} passed, ${cost}`);
  }
  for (const r of results) {
    const label = `${r.task} × ${r.agent}${repeated ? ` (run ${r.run})` : ''}`;
    if (r.error) out.push(`${label}: ${r.error}`);
    if (r.storeRestored?.length) {
      out.push(`${label}: its commands changed the replay store's ${r.storeRestored.join(', ')} (restored)`);
    }
  }
  return out.join('\n');
}
