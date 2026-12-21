import type { PrCheckRun } from '@sideboard-ai/core';
import { prLabel, type PrLabel, type PrLabelId, type PrViewerRole } from '@sideboard/home-board';

/** True when GitHub reports an approving review (`reviewDecision === APPROVED`). */
export function isPrApproved(decision: string | null | undefined): boolean {
  return (decision ?? '').toUpperCase() === 'APPROVED';
}

/** Aggregate GitHub `reviewDecision` label for PR pill / Review tab. */
export function formatReviewDecision(decision: string | null | undefined): string | null {
  if (!decision) return null;
  switch (decision.toUpperCase()) {
    case 'CHANGES_REQUESTED':
      return 'Changes requested';
    case 'REVIEW_REQUIRED':
      return 'Needs approval';
    case 'APPROVED':
      return 'Approved';
    default:
      return decision.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
  }
}

/**
 * The chat header's pull request label, from live `gh` data: the same
 * `prLabel` words and precedence as the sidebar and Board
 * (docs/system/attention.md, "Pull request label"). Behind base, pending
 * checks and the merge queue are not labels; the git button says Update,
 * Checks pending or Queued.
 */
export function prPillLabel(opts: {
  merged: boolean;
  closed: boolean;
  draft: boolean;
  reviewDecision: string | null | undefined;
  /** Open PR cannot merge until conflicts are resolved. */
  mergeConflicts?: boolean;
  /** Open PR is waiting in a GitHub merge queue. */
  inMergeQueue?: boolean;
  /** CI failed (from `gh pr checks`). */
  checksFailed?: boolean;
  /** The viewer's part: author, requested reviewer, or unknown (null). */
  viewerRole?: PrViewerRole | null;
  /** False when the project's ready-for-review label is set and missing. */
  inReview?: boolean;
}): PrLabel {
  return prLabel({
    hasPr: true,
    merged: opts.merged,
    closed: opts.closed,
    draft: opts.draft,
    inMergeQueue: opts.inMergeQueue,
    ciFailing: opts.checksFailed,
    conflicts: opts.mergeConflicts,
    reviewDecision: opts.reviewDecision,
    viewerRole: opts.viewerRole ?? null,
    inReview: opts.inReview,
  });
}

/** CSS tone for the chat header pill and the hover card's PR button, by label. */
export function prPillTone(id: PrLabelId | null | undefined): string {
  switch (id) {
    case 'pending':
    case 'open':
      return 'neutral';
    case 'draft':
    case 'approved':
    case 'merged':
    case 'closed':
    case 'conflicts':
      return id;
    case 'review':
      return 'open';
    case 'ci_failing':
    case 'changes_requested':
      return 'rejected';
    default:
      return '';
  }
}

export function classifyMergeIssue(opts: {
  mergeable?: string | null;
  mergeStateStatus?: string | null;
  inMergeQueue?: boolean;
}): 'conflicts' | 'behind' | null {
  if (opts.inMergeQueue) return null;
  const mergeable = (opts.mergeable ?? '').toUpperCase();
  const mergeState = (opts.mergeStateStatus ?? '').toUpperCase();
  if (mergeable === 'CONFLICTING' || mergeState === 'DIRTY') return 'conflicts';
  if (mergeState === 'BEHIND') return 'behind';
  return null;
}

/** True when Checks include a failing mergeability conflict row. */
export function hasMergeConflictChecks(
  checks: Array<Pick<PrCheckRun, 'kind' | 'state' | 'name'>> | null | undefined,
): boolean {
  if (!checks?.length) return false;
  return checks.some((c) => {
    if (c.kind === 'mergeability') {
      const state = (c.state ?? '').toUpperCase();
      return state === 'CONFLICTING' || state === 'DIRTY';
    }
    return /merge conflicts/i.test(c.name ?? '');
  });
}

/** True when Checks include a behind-base mergeability row (informational, not a failure). */
export function hasBranchBehindChecks(
  checks: Array<Pick<PrCheckRun, 'kind' | 'state' | 'name'>> | null | undefined,
): boolean {
  if (!checks?.length) return false;
  return checks.some((c) => {
    if (c.kind === 'mergeability') {
      return (c.state ?? '').toUpperCase() === 'BEHIND';
    }
    return /branch behind/i.test(c.name ?? '');
  });
}

export function formatCheckDuration(check: PrCheckRun): string {
  if (!check.startedAt || !check.completedAt) return '';
  const start = Date.parse(check.startedAt);
  const end = Date.parse(check.completedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return '';
  const sec = Math.round((end - start) / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem ? `${min}m ${rem}s` : `${min}m`;
}

export function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function checkStatusLabel(check: Pick<PrCheckRun, 'bucket' | 'state' | 'kind'>): string {
  if (check.kind === 'mergeability' || check.kind === 'review') {
    switch ((check.state ?? '').toUpperCase()) {
      case 'CONFLICTING':
      case 'DIRTY':
        return 'Conflict';
      case 'BEHIND':
        return 'Behind';
      case 'BLOCKED':
        return 'Blocked';
      case 'CHANGES_REQUESTED':
        return 'Changes requested';
      case 'REVIEW_REQUIRED':
        return 'Needs approval';
      case 'UNKNOWN':
        return 'Checking…';
      case 'QUEUED':
        return 'Queued';
      default:
        break;
    }
  }
  switch (check.bucket) {
    case 'pass':
      return 'Passed';
    case 'fail':
      return 'Failed';
    case 'pending':
      return 'Pending';
    case 'skipping':
      return 'Skipped';
    case 'cancel':
      return 'Cancelled';
    default:
      return check.bucket || 'Unknown';
  }
}

export function summarizeChecks(checks: PrCheckRun[]): {
  failed: number;
  pending: number;
  passed: number;
  total: number;
  label: string;
} {
  let failed = 0;
  let pending = 0;
  let passed = 0;
  for (const c of checks) {
    // Behind-base is informational (update with main), not a failed check.
    // Merge conflicts stay `fail` — those block merge.
    if (c.bucket === 'info') continue;
    // Cancelled and failed-to-start count as failed, as in core `ciChecksFailed`
    // and the rollup read (the synced flag). gh buckets STARTUP_FAILURE pending.
    if (c.bucket === 'fail' || c.bucket === 'cancel' || (c.state ?? '').toUpperCase() === 'STARTUP_FAILURE') failed++;
    else if (c.bucket === 'pending') pending++;
    else if (c.bucket === 'pass') passed++;
  }
  const total = checks.filter((c) => c.bucket !== 'info').length;
  let label = '';
  if (total === 0) label = '';
  else if (failed > 0) label = `Failed (${failed}/${total})`;
  else if (pending > 0) label = `Pending (${pending}/${total})`;
  else label = `Passed (${passed}/${total})`;
  return { failed, pending, passed, total, label };
}

function isCiCheck(check: Pick<PrCheckRun, 'kind'>): boolean {
  return !check.kind || check.kind === 'ci';
}

/**
 * Flags for the PR pill / primary git button from `gh pr checks` rows.
 * Only real CI counts — merge conflicts and review gates have their own
 * actions (Resolve / Needs approval). Behind-base is `info` and never a failure.
 */
export function checksFromRuns(checks: PrCheckRun[] | null | undefined): {
  checksFailed: boolean;
  checksPending: boolean;
  checksPassed: boolean;
} {
  if (!checks?.length) {
    return { checksFailed: false, checksPending: false, checksPassed: false };
  }
  const s = summarizeChecks(checks.filter(isCiCheck));
  return {
    checksFailed: s.failed > 0,
    checksPending: s.failed === 0 && s.pending > 0,
    checksPassed: s.failed === 0 && s.pending === 0 && s.passed > 0,
  };
}

/**
 * The chat header's one CI state, for both its label and its git button: the
 * live `gh pr checks` rows once they load, else the last synced
 * `prChecksFailed`. Pending is only known live. The synced flag is set only by
 * a check that concluded failed, never by running checks or a merge state, so
 * the fallback never calls a running build failing.
 */
export function chatHeaderCi(
  liveChecks: PrCheckRun[] | null | undefined,
  syncedFailed: boolean | null | undefined,
): { checksFailed: boolean; checksPending: boolean } {
  if (liveChecks) {
    const live = checksFromRuns(liveChecks);
    return { checksFailed: live.checksFailed, checksPending: live.checksPending };
  }
  return { checksFailed: Boolean(syncedFailed), checksPending: false };
}

/** Compact Checks tab label (narrow right sidebar). CI only — not behind/conflicts/review. */
export function checksTabShortLabel(checks: PrCheckRun[] | null | undefined): string {
  if (!checks?.length) return 'CI';
  const s = summarizeChecks(checks.filter(isCiCheck));
  if (s.total === 0) return 'CI';
  if (s.failed > 0) return `CI ${s.failed}✕`;
  if (s.pending > 0) return 'CI …';
  return 'CI ✓';
}
