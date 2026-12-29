import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const skill = readFileSync(join(__dirname, '../../../.claude/skills/release/SKILL.md'), 'utf8');
/** The numbered steps that speak of a relay deploy. */
const deploySteps = skill.split('\n').filter((line) => /^\d+\. .*\brelay\b.*\bdeploy\b|^\d+\. .*\bDeploy\b/i.test(line));

describe('the release skill', () => {
  it('deploys the relay only with the person’s yes for that step', () => {
    expect(deploySteps.map((line) => line.split('.')[0])).toEqual(['7', '11']);
    for (const step of deploySteps) expect(step).toMatch(/get the person’s yes|only after their yes/i);
    expect(skill).not.toContain('Deploy if needed');
  });
});
