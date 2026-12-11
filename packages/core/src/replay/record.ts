import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isNonTurnAgentText } from '../threads/injected-notices.js';
import type { ThreadMessage, TokenUsage } from '../types/thread.js';
import type { PromptBudgetTotal, ReplayResult, ReplayRunFile } from './types.js';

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

/**
 * Write the run to `<dir>/<startedAt>.json` (`2026-12-11T18-04-05-123Z`:
 * sortable and safe in a file name) and return that path.
 */
export function writeReplayRun(dir: string, run: ReplayRunFile): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${run.startedAt.replace(/[:.]/g, '-')}.json`);
  writeFileSync(path, `${JSON.stringify(run, null, 2)}\n`);
  return path;
}

function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s` : `${s}s`;
}

/** One row per task × agent, then a pass and cost line per agent. */
export function formatReplayTable(results: readonly ReplayResult[]): string {
  const header = ['task', 'agent', 'model', 'pass', 'cost', 'turns', 'tools', 'time', 'words'];
  const rows = results.map((r) => [
    r.task,
    r.agent,
    r.model ?? 'default',
    r.pass ? 'PASS' : 'FAIL',
    r.costUsd == null ? '—' : `$${r.costUsd.toFixed(2)}`,
    String(r.turns),
    String(r.toolCalls),
    formatDuration(r.wallMs),
    r.promptWords == null ? '—' : String(r.promptWords),
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  // Text columns left-aligned, numbers right-aligned.
  const line = (cells: string[]) =>
    cells
      .map((c, i) => (i >= 4 ? c.padStart(widths[i]!) : c.padEnd(widths[i]!)))
      .join('  ')
      .trimEnd();
  const out = [line(header), ...rows.map(line)];

  const agents = [...new Set(results.map((r) => r.agent))];
  if (agents.length) out.push('');
  for (const agent of agents) {
    const mine = results.filter((r) => r.agent === agent);
    const passed = mine.filter((r) => r.pass).length;
    const costs = mine.map((r) => r.costUsd).filter((c): c is number => c != null);
    const cost = costs.length
      ? `$${costs.reduce((a, b) => a + b, 0).toFixed(2)}`
      : 'no cost reported';
    out.push(`${agent}: ${passed}/${mine.length} passed, ${cost}`);
  }
  for (const r of results) {
    if (r.error) out.push(`${r.task} × ${r.agent}: ${r.error}`);
  }
  return out.join('\n');
}
