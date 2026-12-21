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

/**
 * gh groups a check by workflow, job name and triggering event, and keeps the
 * latest. The rollup from `gh pr view` has no event, so the key here is the
 * workflow and the job name, and the Actions run id tells a re-run (same run,
 * a new attempt) from another trigger (another run).
 */
function rollupKey(entry: Record<string, unknown>): string {
  if (typeof entry.context === 'string' && entry.context) return `status:${entry.context}`;
  const workflow = typeof entry.workflowName === 'string' ? entry.workflowName : '';
  return `run:${workflow}/${String(entry.name ?? '')}`;
}

function rollupRunId(entry: Record<string, unknown>): string {
  const url = typeof entry.detailsUrl === 'string' ? entry.detailsUrl : '';
  return /\/actions\/runs\/(\d+)/.exec(url)?.[1] ?? '';
}

function rollupTime(entry: Record<string, unknown>): number {
  const ms = typeof entry.startedAt === 'string' ? Date.parse(entry.startedAt) : NaN;
  return Number.isFinite(ms) ? ms : 0;
}

function isFailure(entry: Record<string, unknown>): boolean {
  const bucket = rollupBucket(entry);
  return bucket === 'fail' || bucket === 'cancel';
}

/**
 * CI verdict on the PR's head from `gh pr view --json statusCheckRollup`:
 * true when a check concluded as failed, cancelled, timed out or failed to
 * start (even while others still run), false when none has (queued and
 * running checks are not failures), null when the field is missing or the
 * answer is ambiguous. A re-run replaces its earlier attempt, as in
 * `gh pr checks`. When one job ran from two triggers (two runs) and they
 * disagree, the rollup cannot tell which one gh keeps, so that verdict is left
 * to the live `gh pr checks` read: a real failure is never cleared by a guess.
 */
export function rollupChecksFailed(rollup: unknown): boolean | null {
  if (!Array.isArray(rollup)) return null;
  // key → run id → latest attempt
  const groups = new Map<string, Map<string, Record<string, unknown>>>();
  for (const item of rollup) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const key = rollupKey(entry);
    const runs = groups.get(key) ?? new Map<string, Record<string, unknown>>();
    groups.set(key, runs);
    const run = rollupRunId(entry);
    const prev = runs.get(run);
    if (!prev || rollupTime(entry) >= rollupTime(prev)) runs.set(run, entry);
  }
  let ambiguous = false;
  for (const runs of groups.values()) {
    const verdicts = new Set([...runs.values()].map(isFailure));
    if (verdicts.size > 1) ambiguous = true;
    else if (verdicts.has(true)) return true;
  }
  return ambiguous ? null : false;
}
