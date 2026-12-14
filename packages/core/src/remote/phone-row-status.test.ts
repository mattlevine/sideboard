import { describe, expect, it } from 'vitest';
import { rowStatus, showsStopNotice } from '../../../../apps/mobile/labels.ts';

describe('phone chat row status', () => {
  it('shows why a chat was stopped', () => {
    expect(rowStatus({ status: 'stopped', lastError: 'The plan requires a different-harness review' })).toEqual({
      text: 'Stopped · The plan requires a different-harness review',
      dot: 'dotOff',
    });
  });

  it('shows no line for a stop with no reason, and keeps failures and running as they were', () => {
    expect(rowStatus({ status: 'stopped' })).toBeNull();
    expect(rowStatus({ status: 'idle', lastError: 'old' })).toBeNull();
    expect(rowStatus({ status: 'error', lastError: 'exit 1: API Error' })).toEqual({
      text: 'Error · exit 1: API Error',
      dot: 'dotErr',
    });
    expect(rowStatus({ status: 'broken' })).toEqual({ text: 'Error', dot: 'dotErr' });
    expect(rowStatus({ status: 'queued' })).toEqual({ text: 'Running', dot: 'dotRun' });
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
