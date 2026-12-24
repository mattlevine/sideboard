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
  /** Items the checker could not verify. Absent when there are none. */
  unchecked?: string[];
  /** Who checked and how often. */
  meta: string;
  /** When this status was set (ISO). */
  at: string;
};

/** What a `limit` verdict asks of the person: the Needs you row's line, on desktop and phone. */
export function doneWhenAsk(check: Pick<CompletionCheck, 'criteria' | 'misses'>): string {
  const against = check.criteria === 'goal' ? 'Goal' : 'Done-when';
  const n = check.misses.length;
  const what = n === 0 ? `${against} not met.` : `${against}: ${n} ${n === 1 ? 'thing is' : 'things are'} still missing.`;
  return `${what} Send back to fix, or accept as is?`;
}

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
    case 'met': {
      const skipped = check.unchecked?.length ?? 0;
      return { title: skipped ? `${against} met, ${skipped} not checked` : `${against} met`, tone: 'ok', note: null };
    }
    case 'sent_back':
      return {
        title: `${against} not met`,
        tone: 'warn',
        note:
          check.answer === 'sent_back'
            ? 'You sent it back. Checked again when that turn ends.'
            : `Sent back to the worker (${of}). Checked again when that turn ends.`,
      };
    case 'limit':
      return {
        title: `${against} not met`,
        tone: 'err',
        note: `Sent back ${of}. ${
          check.answer === 'accepted' ? 'You accepted it as is.' : check.answeredAt ? 'You replied.' : 'Left for you.'
        }`,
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
    ...(check.unchecked?.length ? { unchecked: check.unchecked } : {}),
    meta: meta.join(' · '),
    at: check.at,
  };
}
