import { describe, expect, it } from 'vitest';
import {
  countWords,
  formatPromptBudgetTable,
  measurePromptBudget,
  PROMPT_WORD_BUDGETS,
  renderToolDescriptions,
} from './prompt-budget.js';

describe('prompt word budget', () => {
  const rows = measurePromptBudget();

  // `pnpm --filter @sideboard-ai/core prompt-budget` sets this to print the table.
  if (process.env.PROMPT_BUDGET_PRINT) {
    process.stdout.write(`\n${formatPromptBudgetTable(rows)}\n\n`);
  }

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

  it('still finds the MCP tool registry', () => {
    // A move or rename that hides registrations from the scan would undercount.
    expect(renderToolDescriptions().mcpRegistrations).toBeGreaterThan(100);
  });

  it('counts whitespace-separated words', () => {
    expect(countWords('')).toBe(0);
    expect(countWords('  one\ntwo\tthree  ')).toBe(3);
  });
});
