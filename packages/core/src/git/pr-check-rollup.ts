import type { PrCheckRun } from '../types/thread.js';

/**
 * `gh pr checks` bucket for one `statusCheckRollup` entry, with the same
 * mapping gh uses, so the PR metadata read and the checks read agree.
 * A check run has `status` + `conclusion`. A commit status has `state`.
 */
export function rollupBucket(entry: Record<string, unknown>): PrCheckRun['bucket'] {
  const raw =
    typeof entry.conclusion === 'string' && entry.conclusion
      ? entry.conclusion
      : typeof entry.state === 'string' && entry.state
        ? entry.state
        : '';
  switch (raw.toUpperCase()) {
    case 'SUCCESS':
      return 'pass';
    case 'SKIPPED':
    case 'NEUTRAL':
      return 'skipping';
    case 'ERROR':
    case 'FAILURE':
    case 'TIMED_OUT':
    case 'STARTUP_FAILURE':
    case 'ACTION_REQUIRED':
      return 'fail';
    case 'CANCELLED':
      return 'cancel';
    default:
      // QUEUED, IN_PROGRESS, WAITING, PENDING, EXPECTED, … and no conclusion yet.
      return 'pending';
  }
}

function rollupKey(entry: Record<string, unknown>): string {
  if (typeof entry.context === 'string' && entry.context) return `status:${entry.context}`;
  const workflow = typeof entry.workflowName === 'string' ? entry.workflowName : '';
  return `run:${workflow}/${String(entry.name ?? '')}`;
}

function rollupTime(entry: Record<string, unknown>): number {
  const ms = typeof entry.startedAt === 'string' ? Date.parse(entry.startedAt) : NaN;
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * CI verdict on the PR's head from `gh pr view --json statusCheckRollup`:
 * true when a check concluded as failed, cancelled or timed out (even while
 * others still run), false when none has (queued and running checks are not
 * failures), null when the field is missing. A re-run replaces its earlier
 * attempt, as in `gh pr checks`.
 */
export function rollupChecksFailed(rollup: unknown): boolean | null {
  if (!Array.isArray(rollup)) return null;
  const latest = new Map<string, Record<string, unknown>>();
  for (const item of rollup) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const key = rollupKey(entry);
    const prev = latest.get(key);
    if (!prev || rollupTime(entry) >= rollupTime(prev)) latest.set(key, entry);
  }
  for (const entry of latest.values()) {
    const bucket = rollupBucket(entry);
    if (bucket === 'fail' || bucket === 'cancel') return true;
  }
  return false;
}
