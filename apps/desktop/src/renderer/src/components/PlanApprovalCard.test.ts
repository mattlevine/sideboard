import { describe, expect, it } from 'vitest';
import { withoutRepeatedTitle } from './PlanApprovalCard';

describe('withoutRepeatedTitle', () => {
  it('drops a first heading that matches the card title', () => {
    expect(withoutRepeatedTitle('# Needs you on the phone\n\n## Goal\nShip it', 'Needs you on the phone')).toBe(
      '## Goal\nShip it',
    );
  });

  it('keeps a different first heading', () => {
    const md = '# Rollout\n\nSteps';
    expect(withoutRepeatedTitle(md, 'Plan')).toBe(md);
  });

  it('keeps content without a leading heading', () => {
    expect(withoutRepeatedTitle('Intro\n# Plan', 'Plan')).toBe('Intro\n# Plan');
  });
});
