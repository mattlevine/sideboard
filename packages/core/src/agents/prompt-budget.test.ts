import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  countWords,
  formatPromptBudgetTable,
  measurePromptBudget,
  PROMPT_WORD_BUDGETS,
  type PromptBudgetRow,
  renderToolDescriptions,
} from './prompt-budget.js';

/** Runtime values (`${t.id}`) the MCP scan counts as one word today. */
const MAX_UNRESOLVED = 10;

describe('prompt word budget', () => {
  let dir = '';
  let rows: PromptBudgetRow[] = [];
  let tools: ReturnType<typeof renderToolDescriptions>;

  beforeAll(() => {
    // Empty settings and home: counts do not depend on this machine, and
    // nothing is written to the real Sideboard store.
    dir = mkdtempSync(join(tmpdir(), 'sideboard-prompt-budget-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'app-data'));
    vi.stubEnv('HOME', join(dir, 'home'));
    rows = measurePromptBudget();
    tools = renderToolDescriptions();
    // `pnpm --filter @sideboard-ai/core prompt-budget` sets this to print the table.
    if (process.env.PROMPT_BUDGET_PRINT) {
      process.stdout.write(`\n${formatPromptBudgetTable(rows)}\n\n`);
    }
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps every injected prompt surface within its word budget', () => {
    const over = rows
      .filter((r) => r.words > r.budget)
      .map(
        (r) =>
          `${r.surface} is ${r.words} words; its budget is ${r.budget}. Cut the prompt, or raise PROMPT_WORD_BUDGETS['${r.surface}'] in packages/core/src/agents/prompt-budget.ts in this same PR and give the reason in the PR.`,
      );
    expect(over, over.join('\n')).toEqual([]);
  });

  it('renders every budgeted surface', () => {
    expect(rows.map((r) => r.surface)).toEqual(Object.keys(PROMPT_WORD_BUDGETS));
    for (const r of rows) expect(r.words, `${r.surface} rendered empty`).toBeGreaterThan(0);
  });

  it('still reads the MCP tool registry', () => {
    // A move or rename that hides registrations or description text from the
    // scan would undercount without failing the budget.
    expect(tools.mcpRegistrations).toBeGreaterThan(100);
    expect(
      tools.unresolved,
      'A tool description uses a value the scan cannot read, so it counts as one word. Use a string constant, or raise MAX_UNRESOLVED with a reason.',
    ).toBeLessThanOrEqual(MAX_UNRESOLVED);
  });

  it('counts whitespace-separated words', () => {
    expect(countWords('')).toBe(0);
    expect(countWords('  one\ntwo\tthree  ')).toBe(3);
  });
});
