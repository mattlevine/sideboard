import { describe, expect, it } from 'vitest';
import type { PrCheckRun, PrDetails } from '../types/thread.js';
import { fetchMergePr } from './merge-pr.js';

const details = (head: string, over: Partial<PrDetails> = {}): PrDetails =>
  ({
    number: 7,
    title: 'feat: merges ask first',
    url: 'https://github.com/o/r/pull/7',
    isDraft: true,
    baseRefName: 'main',
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    commits: [{ oid: head }],
    ...over,
  }) as PrDetails;
const run = (bucket: string): PrCheckRun => ({ name: bucket, bucket }) as PrCheckRun;

/** A forge whose head reads come from `heads` in order, and whose checks are `rows`. */
function forge(heads: string[], rows: PrCheckRun[]) {
  let i = 0;
  return {
    details: async () => details(heads[Math.min(i++, heads.length - 1)]!),
    checks: async () => rows,
  };
}

describe('fetchMergePr', () => {
  it('returns the head its checks describe', async () => {
    const pr = await fetchMergePr('/wt', '7', forge(['aaa', 'aaa'], [run('pass'), run('skipping')]));
    expect(pr).toMatchObject({ number: 7, repo: 'o/r', headSha: 'aaa', checks: { passed: 1, failed: 0, pending: 0 } });
  });

  it('reads again when the head moves while the checks are read, and gives up when it keeps moving', async () => {
    const moved = await fetchMergePr('/wt', '7', forge(['aaa', 'bbb', 'bbb', 'bbb'], [run('pass')]));
    expect(moved?.headSha).toBe('bbb');
    const racing = await fetchMergePr('/wt', '7', forge(['a', 'b', 'c', 'd', 'e', 'f', 'g'], [run('pass')]));
    expect(racing).toBeNull();
  });

  it('counts a cancelled check as pending, not green', async () => {
    const pr = await fetchMergePr('/wt', '7', forge(['aaa'], [run('pass'), run('cancel')]));
    expect(pr?.checks).toEqual({ passed: 1, failed: 0, pending: 1 });
  });
});
