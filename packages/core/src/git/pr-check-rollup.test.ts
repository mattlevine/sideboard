import { describe, expect, it } from 'vitest';
import { rollupBucket, rollupChecksFailed } from './pr-check-rollup.js';

const run = (name: string, status: string, conclusion: string, startedAt = '2026-12-20T10:00:00Z') => ({
  __typename: 'CheckRun',
  name,
  workflowName: 'CI',
  status,
  conclusion,
  startedAt,
});

describe('rollupBucket', () => {
  it('maps check runs and commit statuses like gh pr checks', () => {
    expect(rollupBucket(run('a', 'IN_PROGRESS', ''))).toBe('pending');
    expect(rollupBucket(run('a', 'QUEUED', ''))).toBe('pending');
    expect(rollupBucket(run('a', 'COMPLETED', 'SUCCESS'))).toBe('pass');
    expect(rollupBucket(run('a', 'COMPLETED', 'FAILURE'))).toBe('fail');
    expect(rollupBucket(run('a', 'COMPLETED', 'TIMED_OUT'))).toBe('fail');
    expect(rollupBucket(run('a', 'COMPLETED', 'CANCELLED'))).toBe('cancel');
    expect(rollupBucket(run('a', 'COMPLETED', 'SKIPPED'))).toBe('skipping');
    expect(rollupBucket({ __typename: 'StatusContext', context: 'CLA', state: 'PENDING' })).toBe('pending');
    expect(rollupBucket({ __typename: 'StatusContext', context: 'CLA', state: 'ERROR' })).toBe('fail');
  });
});

describe('rollupChecksFailed', () => {
  it('running and queued checks are not a failure', () => {
    expect(
      rollupChecksFailed([
        run('core-and-cli', 'IN_PROGRESS', ''),
        run('cloud-sec', 'QUEUED', ''),
        run('cla', 'COMPLETED', 'SUCCESS'),
        { __typename: 'StatusContext', context: 'CLA', state: 'SUCCESS' },
      ]),
    ).toBe(false);
  });

  it('one failed check is a failure while others still run', () => {
    expect(
      rollupChecksFailed([run('core-and-cli', 'IN_PROGRESS', ''), run('lint', 'COMPLETED', 'FAILURE')]),
    ).toBe(true);
  });

  it('cancelled and timed out count as failed', () => {
    expect(rollupChecksFailed([run('a', 'COMPLETED', 'CANCELLED')])).toBe(true);
    expect(rollupChecksFailed([run('a', 'COMPLETED', 'TIMED_OUT')])).toBe(true);
  });

  it('a re-run replaces its failed attempt', () => {
    expect(
      rollupChecksFailed([
        run('lint', 'COMPLETED', 'FAILURE', '2026-12-20T10:00:00Z'),
        run('lint', 'IN_PROGRESS', '', '2026-12-20T10:05:00Z'),
      ]),
    ).toBe(false);
  });

  it('no checks is not a failure; a missing field is unknown', () => {
    expect(rollupChecksFailed([])).toBe(false);
    expect(rollupChecksFailed(undefined)).toBeNull();
  });
});
