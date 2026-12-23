import type { CompletionCheck } from '../types/completion-check.js';

/**
 * How a completion verdict reads. The desktop Proof card renders this, and the
 * Mac sends the same value to the phone's, so the two cannot word it apart.
 */
export type CompletionCheckView = {
  status: CompletionCheck['status'];
  title: string;
  tone: 'pending' | 'ok' | 'warn' | 'err';
  /** One line on what happens next, or why the check did not run. */
  note: string | null;
  misses: string[];
  /** Who checked and how often. */
  meta: string;
  /** When this status was set (ISO). */
  at: string;
};

/** Title, tone, and one line on what happens next, per check status. */
export function completionCheckSummary(check: CompletionCheck): Pick<CompletionCheckView, 'title' | 'tone' | 'note'> {
  const against = check.criteria === 'goal' ? 'Goal' : 'Done-when';
  const of = `${check.sendBacks} of ${check.sendBackLimit}`;
  switch (check.status) {
    case 'checking':
      return {
        title: `Checking the PR against its ${against}`,
        tone: 'pending',
        note: check.sendBacks > 0 ? `After send-back ${of}.` : null,
      };
    case 'met':
      return { title: `${against} met`, tone: 'ok', note: null };
    case 'sent_back':
      return {
        title: `${against} not met`,
        tone: 'warn',
        note: `Sent back to the worker (${of}). Checked again when that turn ends.`,
      };
    case 'limit':
      return {
        title: `${against} not met`,
        tone: 'err',
        note: `Sent back ${of}. ${check.answeredAt ? 'You replied.' : 'Left for you.'}`,
      };
    case 'error':
      return { title: 'Completion check did not run', tone: 'err', note: check.error ?? null };
  }
}

/** The whole card: summary, misses (none once met), and who checked. */
export function completionCheckView(check: CompletionCheck): CompletionCheckView {
  const meta = [
    check.checker && check.status !== 'error' ? `Checked by ${check.checker}` : null,
    check.attempts > 0 ? `${check.attempts} ${check.attempts === 1 ? 'check' : 'checks'}` : null,
    check.status === 'met' && check.sendBacks > 0
      ? `${check.sendBacks} ${check.sendBacks === 1 ? 'send-back' : 'send-backs'}`
      : null,
  ].filter(Boolean);
  return {
    status: check.status,
    ...completionCheckSummary(check),
    misses: check.status === 'met' ? [] : check.misses,
    meta: meta.join(' · '),
    at: check.at,
  };
}
