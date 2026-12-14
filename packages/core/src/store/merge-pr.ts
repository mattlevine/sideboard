/**
 * The pull request about to merge, as the forge reports it now: what the merge
 * gate decides on (`merge-gate.ts`) and what its Needs you row shows.
 */
import { getPrCiChecks, getPrDetails } from '../git/worktree.js';
import type { PrCheckRun } from '../types/thread.js';
import type { MergeChecks, MergeDraftFacts } from './outbound-autonomy.js';

/** The pull request about to merge, as the forge reports it now. */
export type MergePr = MergeDraftFacts & { number: number; repo: string; headSha: string; isDraft: boolean };

/** `owner/name` from a pull request URL, or ''. */
function repoFromPrUrl(url: string | null | undefined): string {
  const m = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pulls?\/\d+/.exec(String(url ?? '').trim());
  return m ? m[1]! : '';
}

/** Count CI rows by outcome. Skipped and cancelled rows are neither. Null when there are none. */
function summarizeChecks(rows: readonly PrCheckRun[] | null | undefined): MergeChecks | null {
  if (!rows?.length) return null;
  const out = { passed: 0, failed: 0, pending: 0 };
  for (const row of rows) {
    if (row.bucket === 'pass') out.passed += 1;
    else if (row.bucket === 'fail') out.failed += 1;
    else if (row.bucket === 'pending') out.pending += 1;
  }
  return out;
}

/** The PR as the forge reports it now (title, head, diff stat, checks). Null when it cannot be read. */
export async function fetchMergePr(cwd: string, selector: string): Promise<MergePr | null> {
  const [details, checks] = await Promise.all([
    getPrDetails(cwd, selector),
    getPrCiChecks(cwd, selector).catch(() => null),
  ]);
  if (!details || !Number.isFinite(details.number)) return null;
  return {
    number: details.number,
    repo: repoFromPrUrl(details.url),
    headSha: details.commits.at(-1)?.oid ?? '',
    title: details.title,
    base: details.baseRefName,
    isDraft: details.isDraft,
    additions: details.additions,
    deletions: details.deletions,
    changedFiles: details.changedFiles,
    checks: summarizeChecks(checks),
  };
}
