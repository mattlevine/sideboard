import { describe, expect, it } from 'vitest';
import { rowStatus, rowStripe, showsStopNotice, worktreeStatusKind } from '../../../../apps/mobile/labels.ts';

describe('phone chat row status', () => {
  it('shows why a chat was stopped', () => {
    expect(rowStatus({ status: 'stopped', lastError: 'The plan requires a different-harness review' })).toEqual({
      text: 'Stopped · The plan requires a different-harness review',
      dot: 'dotOff',
    });
  });

  it("shows no line for a stop with no reason; an older Mac's statuses get the shared words", () => {
    expect(rowStatus({ status: 'stopped' })).toBeNull();
    expect(rowStatus({ status: 'idle', lastError: 'old' })).toBeNull();
    expect(rowStatus({ status: 'error', lastError: 'exit 1: API Error' })).toEqual({
      text: 'Failed · exit 1: API Error',
      dot: 'dotErr',
    });
    expect(rowStatus({ status: 'broken' })).toEqual({ text: 'Failed', dot: 'dotErr' });
    expect(rowStatus({ status: 'queued' })).toEqual({ text: 'Working', dot: 'dotOff' });
  });

  it('reads the attention state the Mac sends', () => {
    expect(rowStatus({ status: 'running', attention: 'working' })).toEqual({ text: 'Working', dot: 'dotOff' });
    expect(rowStatus({ status: 'idle', attention: 'ready_for_review' })).toEqual({ text: 'Ready for review', dot: 'dotReady' });
    // CI failing on an idle chat: failed, though the status is idle.
    expect(rowStatus({ status: 'idle', attention: 'failed', blockedReason: 'CI failing' })).toEqual({ text: 'Failed · CI failing', dot: 'dotErr' });
    // In Needs you the reason already sits above the line.
    expect(rowStatus({ status: 'error', attention: 'failed', needsYou: true, blockedReason: 'boom', lastError: 'boom' })).toEqual({ text: 'Failed', dot: 'dotErr' });
    expect(rowStatus({ status: 'idle', attention: 'needs_input', needsYou: true, blockedReason: 'Which?' })).toBeNull();
    expect(rowStatus({ status: 'idle', attention: 'idle' })).toBeNull();
  });

  it('hides the red Stopped notice once a new reply streams', () => {
    const reason = 'needs a different harness';
    expect(showsStopNotice({ status: 'stopped', lastError: reason })).toBe(true);
    expect(showsStopNotice({ status: 'error', lastError: 'exit 1' })).toBe(true);
    expect(showsStopNotice({ status: 'running', lastError: reason })).toBe(false);
    expect(showsStopNotice({ status: 'queued', lastError: reason })).toBe(false);
    expect(showsStopNotice({ status: 'stopped' })).toBe(false);
  });
});

describe('phone workspace glyph', () => {
  it('rolls a workspace up to its most urgent chat, the desktop order', () => {
    expect(worktreeStatusKind([{ status: 'running', attention: 'working' }, { status: 'idle', attention: 'needs_input' }])).toBe('needs_input');
    expect(worktreeStatusKind([{ status: 'running', attention: 'working' }, { status: 'idle', attention: 'failed' }])).toBe('failed');
    expect(worktreeStatusKind([{ status: 'idle', attention: 'ready_for_review' }, { status: 'queued', attention: 'working' }])).toBe('ready_for_review');
    expect(worktreeStatusKind([{ status: 'queued', attention: 'working' }])).toBe('queued');
    expect(worktreeStatusKind([{ status: 'idle', attention: 'done' }])).toBe('idle');
    expect(worktreeStatusKind([{ status: 'archived', attention: 'done' }])).toBe('archived');
    expect(worktreeStatusKind([])).toBe('idle');
  });

  it('falls back to raw status for an older Mac', () => {
    expect(worktreeStatusKind([{ status: 'running' }, { status: 'idle', needsYou: true }])).toBe('needs_input');
    expect(worktreeStatusKind([{ status: 'error' }, { status: 'running' }])).toBe('failed');
  });
});

describe('phone Needs you stripe', () => {
  it('is red for a failed row and amber for one that needs input, as on the desktop', () => {
    expect(rowStripe({ needsYou: true, attention: 'failed', status: 'error' })).toBe('failed');
    expect(rowStripe({ needsYou: true, attention: 'failed', status: 'idle' })).toBe('failed');
    expect(rowStripe({ needsYou: true, status: 'broken' })).toBe('failed');
    expect(rowStripe({ needsYou: true, attention: 'needs_input', status: 'idle' })).toBe('needs_input');
    expect(rowStripe({ attention: 'ready_for_review', status: 'idle' })).toBeNull();
  });
});
