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

/**
 * Count CI rows by outcome. A cancelled row counts as pending: it is not green
 * until it re-runs. Skipped rows are neither. Null when there are none.
 */
function summarizeChecks(rows: readonly PrCheckRun[] | null | undefined): MergeChecks | null {
  if (!rows?.length) return null;
  const out = { passed: 0, failed: 0, pending: 0 };
  for (const row of rows) {
    if (row.bucket === 'pass') out.passed += 1;
    else if (row.bucket === 'fail') out.failed += 1;
    else if (row.bucket === 'pending' || row.bucket === 'cancel') out.pending += 1;
  }
  return out;
}

/** How many times to re-read when the head moves while the checks are read. */
const MAX_PR_READS = 3;

type PrReads = { details: typeof getPrDetails; checks: typeof getPrCiChecks };

/**
 * The PR as the forge reports it now (title, head, diff stat, checks). The
 * checks must describe `headSha`: the head is read again after them, and a
 * head that moved meanwhile starts over. Null when it cannot be read, or the
 * head kept moving. `read` is a test seam.
 */
export async function fetchMergePr(
  cwd: string,
  selector: string,
  read: PrReads = { details: getPrDetails, checks: getPrCiChecks },
): Promise<MergePr | null> {
  for (let attempt = 0; attempt < MAX_PR_READS; attempt++) {
    const [details, checks] = await Promise.all([
      read.details(cwd, selector),
      read.checks(cwd, selector).catch(() => null),
    ]);
    if (!details || !Number.isFinite(details.number)) return null;
    const headSha = details.commits.at(-1)?.oid ?? '';
    const after = await read.details(cwd, selector);
    if (!after || (after.commits.at(-1)?.oid ?? '') !== headSha) continue;
    return {
      number: details.number,
      repo: repoFromPrUrl(details.url),
      headSha,
      title: details.title,
      base: details.baseRefName,
      isDraft: details.isDraft,
      additions: details.additions,
      deletions: details.deletions,
      changedFiles: details.changedFiles,
      checks: summarizeChecks(checks),
    };
  }
  return null;
}
