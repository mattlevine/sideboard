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

  const job = (event: string, runId: number, status: string, conclusion: string, startedAt: string) => ({
    ...run('core-and-cli', status, conclusion, startedAt),
    detailsUrl: `https://github.com/acme/app/actions/runs/${runId}/job/${runId}1`,
    event,
  });

  it('a failed push job is not hidden by a later pull_request job of the same name', () => {
    // gh keeps both (it keys on the event too); the rollup has no event, so
    // it must not let the running pull_request job clear the push failure.
    const rollup = [
      job('push', 100, 'COMPLETED', 'FAILURE', '2026-12-20T10:00:00Z'),
      job('pull_request', 200, 'IN_PROGRESS', '', '2026-12-20T10:01:00Z'),
    ];
    expect(rollupChecksFailed(rollup)).not.toBe(false);
    expect(rollupChecksFailed(rollup)).toBeNull();
    // A definite failure elsewhere still decides it.
    expect(rollupChecksFailed([...rollup, run('lint', 'COMPLETED', 'FAILURE')])).toBe(true);
    // Two triggers that agree are not ambiguous.
    expect(
      rollupChecksFailed([
        job('push', 100, 'COMPLETED', 'SUCCESS', '2026-12-20T10:00:00Z'),
        job('pull_request', 200, 'IN_PROGRESS', '', '2026-12-20T10:01:00Z'),
      ]),
    ).toBe(false);
  });

  it('a re-run attempt of the same run replaces the failed attempt', () => {
    expect(
      rollupChecksFailed([
        job('pull_request', 300, 'COMPLETED', 'FAILURE', '2026-12-20T10:00:00Z'),
        job('pull_request', 300, 'IN_PROGRESS', '', '2026-12-20T10:05:00Z'),
      ]),
    ).toBe(false);
  });

  it('a job that failed to start is failed', () => {
    expect(rollupChecksFailed([run('a', 'COMPLETED', 'STARTUP_FAILURE')])).toBe(true);
  });

  it('no checks is not a failure; a missing field is unknown', () => {
    expect(rollupChecksFailed([])).toBe(false);
    expect(rollupChecksFailed(undefined)).toBeNull();
  });
});
