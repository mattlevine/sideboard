import { describe, expect, it } from 'vitest';
import { cursorModelLabel, cursorModelOffPlan, cursorPlanFallbackModel } from './CursorModelMenu';

const PLUS = [
  { id: 'grok-4.7', displayName: 'Grok 4.7' },
  { id: 'composer-2.5', displayName: 'Composer 2.5' },
];
const PAID = [{ id: 'default', displayName: 'Auto' }, ...PLUS, { id: 'claude-opus-5-5', displayName: 'Opus 5.5' }];

describe('Grok Build model labels on a lower plan', () => {
  it('labels Auto as the model the turn will run when the plan has no Auto', () => {
    expect(cursorModelOffPlan(null, PLUS)).toBe(true);
    expect(cursorModelLabel(null, PLUS)).toBe('Grok 4.7');
    expect(cursorModelLabel('claude-opus-5-5', PLUS)).toBe('Grok 4.7');
  });

  it('keeps the pick when the plan has it', () => {
    expect(cursorModelOffPlan(null, PAID)).toBe(false);
    expect(cursorModelLabel(null, PAID)).toBe('Auto');
    expect(cursorModelLabel('claude-opus-5-5', PAID)).toBe('Opus 5.5');
  });

  it('matches a pinned alias or a different-case id like core does', () => {
    const withAlias = [...PAID.slice(0, 3), { id: 'claude-opus-5-5', displayName: 'Opus 5.5', aliases: ['opus'] }];
    expect(cursorModelOffPlan('OPUS', withAlias)).toBe(false);
    expect(cursorModelLabel('opus', withAlias)).toBe('Opus 5.5');
    expect(cursorModelLabel('Grok-4.7', PLUS)).toBe('Grok 4.7');
  });

  it('does not guess before the list loads', () => {
    expect(cursorModelOffPlan('claude-opus-5-5', null)).toBe(false);
    expect(cursorPlanFallbackModel([])).toBeNull();
    expect(cursorModelLabel('claude-opus-5-5', null)).toBe('claude-opus-5-5');
  });
});
