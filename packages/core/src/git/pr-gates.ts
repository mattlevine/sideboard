import type { PrCheckRun } from '../types/thread.js';

/** Fields from `gh pr view` that affect whether GitHub will accept a merge. */
export interface PrMergeGate {
  mergeable: string | null;
  mergeStateStatus: string | null;
  reviewDecision: string | null;
  baseRefName: string | null;
  url: string | null;
  /** GitHub `isInMergeQueue` — the PR is waiting in a merge queue. */
  isInMergeQueue?: boolean;
}

/** True when GitHub reports the PR is in a merge queue. */
export function prIsInMergeQueue(
  gate: Pick<PrMergeGate, 'isInMergeQueue' | 'mergeStateStatus'>,
): boolean {
  if (gate.isInMergeQueue) return true;
  return (gate.mergeStateStatus ?? '').toUpperCase() === 'QUEUED';
}

/**
 * After a clean local `merge-tree`, treat GitHub CONFLICTING as stale and fill
 * UNKNOWN mergeable — but keep known statuses (UNSTABLE, BLOCKED, DRAFT, …).
 */
export function applyCleanLocalMergeTree(gate: PrMergeGate): PrMergeGate {
  const mergeable = (gate.mergeable ?? '').toUpperCase();
  const mergeState = (gate.mergeStateStatus ?? '').toUpperCase();
  const githubConflicting = mergeable === 'CONFLICTING' || mergeState === 'DIRTY';
  if (githubConflicting) {
    return {
      ...gate,
      mergeable: 'MERGEABLE',
      mergeStateStatus: mergeState === 'BEHIND' ? 'BEHIND' : 'CLEAN',
    };
  }
  return {
    ...gate,
    mergeable: mergeable === 'UNKNOWN' || !mergeable ? 'MERGEABLE' : gate.mergeable,
    mergeStateStatus:
      mergeState === 'BEHIND'
        ? 'BEHIND'
        : mergeState === 'UNKNOWN' || !mergeState
          ? 'CLEAN'
          : gate.mergeStateStatus,
  };
}

/** Conflicts block merge. Behind-base is informational (update recommended, not a failure). */
export type PrMergeIssue = 'conflicts' | 'behind';

export function classifyPrMergeIssue(
  gate: Pick<PrMergeGate, 'mergeable' | 'mergeStateStatus' | 'isInMergeQueue'> | null | undefined,
): PrMergeIssue | null {
  if (!gate) return null;
  if (prIsInMergeQueue(gate)) return null;
  const mergeable = (gate.mergeable ?? '').toUpperCase();
  const mergeState = (gate.mergeStateStatus ?? '').toUpperCase();
  if (mergeable === 'CONFLICTING' || mergeState === 'DIRTY') return 'conflicts';
  if (mergeState === 'BEHIND') return 'behind';
  return null;
}

/**
 * True when GitHub merge state implies failing CI without a `gh pr checks` list.
 * `UNSTABLE` is failed non-required checks. `BLOCKED` + `APPROVED` is usually
 * required status checks (review is already satisfied).
 */
export function mergeStateSuggestsCheckFailure(
  gate: Pick<PrMergeGate, 'mergeStateStatus' | 'reviewDecision'> | null | undefined,
): boolean {
  if (!gate) return false;
  const mergeState = (gate.mergeStateStatus ?? '').toUpperCase();
  if (mergeState === 'UNSTABLE') return true;
  if (mergeState === 'BLOCKED') {
    return (gate.reviewDecision ?? '').toUpperCase() === 'APPROVED';
  }
  return false;
}

/** CI rows only — merge-conflict / review synthetics have their own badges. */
export function ciChecksFailed(
  checks: Array<Pick<PrCheckRun, 'kind' | 'bucket'>> | null | undefined,
): boolean {
  if (!checks?.length) return false;
  return checks.some(
    (check) => (!check.kind || check.kind === 'ci') && check.bucket === 'fail',
  );
}

/** CI rows still running, none failed yet. */
export function ciChecksPending(
  checks: Array<Pick<PrCheckRun, 'kind' | 'bucket'>> | null | undefined,
): boolean {
  if (!checks?.length || ciChecksFailed(checks)) return false;
  return checks.some((check) => (!check.kind || check.kind === 'ci') && check.bucket === 'pending');
}

export interface BuildMergeGateOptions {
  /**
   * When true (default), skip a generic "Merge blocked" row — that status usually
   * duplicates failing required CI / missing reviews already shown elsewhere.
   * Set false only when CI is clean and no review row will be emitted.
   */
  suppressGenericBlocked?: boolean;
}

/**
 * Turn GitHub mergeability / review decision into synthetic check rows.
 * CI (`gh pr checks`) never reports merge conflicts — those live on the PR itself.
 */
export function buildMergeGateChecks(
  gate: PrMergeGate,
  opts: BuildMergeGateOptions = {},
): PrCheckRun[] {
  const rows: PrCheckRun[] = [];
  const base = gate.baseRefName?.trim() || 'the base branch';
  const link = gate.url?.trim() || null;
  const mergeable = (gate.mergeable ?? '').toUpperCase();
  const mergeState = (gate.mergeStateStatus ?? '').toUpperCase();
  const review = (gate.reviewDecision ?? '').toUpperCase();
  const suppressBlocked = opts.suppressGenericBlocked !== false;

  const conflicting =
    mergeable === 'CONFLICTING' || mergeState === 'DIRTY';
  const inQueue = prIsInMergeQueue(gate);
  if (conflicting && !inQueue) {
    rows.push({
      name: 'Merge conflicts',
      state: mergeable === 'CONFLICTING' ? 'CONFLICTING' : mergeState || 'DIRTY',
      bucket: 'fail',
      startedAt: null,
      completedAt: null,
      link,
      description: `This branch has conflicts that must be resolved before it can merge into ${base}.`,
      workflow: 'mergeability',
      kind: 'mergeability',
    });
  } else if (inQueue) {
    rows.push({
      name: 'Merge queue',
      state: 'QUEUED',
      bucket: 'pending',
      startedAt: null,
      completedAt: null,
      link,
      description: `This pull request is in the GitHub merge queue for ${base}.`,
      workflow: 'mergeability',
      kind: 'mergeability',
    });
  } else if (mergeState === 'BEHIND') {
    rows.push({
      name: 'Branch behind',
      state: 'BEHIND',
      bucket: 'info',
      startedAt: null,
      completedAt: null,
      link,
      description: `Head is behind ${base}. Update this branch (merge or rebase) before merging.`,
      workflow: 'mergeability',
      kind: 'mergeability',
    });
  } else if (mergeState === 'BLOCKED' && !suppressBlocked) {
    rows.push({
      name: 'Merge blocked',
      state: 'BLOCKED',
      bucket: 'fail',
      startedAt: null,
      completedAt: null,
      link,
      description:
        'GitHub reports this PR as blocked (branch protection — required reviews and/or status checks).',
      workflow: 'mergeability',
      kind: 'mergeability',
    });
  } else if (mergeable === 'UNKNOWN' || mergeState === 'UNKNOWN') {
    rows.push({
      name: 'Mergeability',
      state: 'UNKNOWN',
      bucket: 'pending',
      startedAt: null,
      completedAt: null,
      link,
      description: 'GitHub is still computing whether this branch can merge.',
      workflow: 'mergeability',
      kind: 'mergeability',
    });
  }

  if (review === 'CHANGES_REQUESTED') {
    rows.push({
      name: 'Code review',
      state: 'CHANGES_REQUESTED',
      bucket: 'fail',
      startedAt: null,
      completedAt: null,
      link,
      description: 'A reviewer requested changes. Address their feedback before merging.',
      workflow: 'review',
      kind: 'review',
    });
  } else if (review === 'REVIEW_REQUIRED') {
    rows.push({
      name: 'Code review',
      state: 'REVIEW_REQUIRED',
      bucket: 'pending',
      startedAt: null,
      completedAt: null,
      link,
      description: 'A required approving review is still outstanding.',
      workflow: 'review',
      kind: 'review',
    });
  }

  return rows;
}
