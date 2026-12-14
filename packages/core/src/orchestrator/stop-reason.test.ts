import { describe, expect, it } from 'vitest';
import {
  isRoutineStopNote,
  reasonToKeepOnStop,
  resolveStopReason,
  lastErrorOnArchive,
  stoppedByAnotherProcess,
  turnFinishedEvent,
} from './stop-reason.js';

describe('stop reasons', () => {
  it('names the stop kind when nobody passed a note', () => {
    expect(resolveStopReason()).toBe('Stopped (queue cleared)');
    expect(resolveStopReason({ clearQueue: false })).toBe('Stopped by the user');
    expect(resolveStopReason({ clearQueue: false, continueQueue: true })).toBe(
      'Stopped to send the next prompt',
    );
  });

  it('keeps an explicit note and does not let a later write erase it', () => {
    expect(resolveStopReason({ reason: '  context limit  ' })).toBe('context limit');
    expect(reasonToKeepOnStop('context limit')).toBe('context limit');
    expect(reasonToKeepOnStop('context limit', '  ')).toBe('context limit');
    expect(reasonToKeepOnStop(null, 'Stopped by the user')).toBe('Stopped by the user');
    expect(reasonToKeepOnStop(null)).toBe('Stopped');
    expect(isRoutineStopNote(resolveStopReason())).toBe(true);
    expect(isRoutineStopNote(resolveStopReason({ clearQueue: false }))).toBe(true);
    expect(isRoutineStopNote(resolveStopReason({ continueQueue: true }))).toBe(true);
    expect(isRoutineStopNote('Stopped')).toBe(true);
    expect(isRoutineStopNote('context limit')).toBe(false);
  });

  it('marks a user stop so alerts stay quiet, and leaves a real failure alone', () => {
    expect(turnFinishedEvent('chat-1', 143, true, 'Stopped to send the next prompt').routineStop).toBe(true);
    expect(turnFinishedEvent('chat-1', 1, true, 'context limit').routineStop).toBeUndefined();
    expect(turnFinishedEvent('chat-1', 1, false, 'Process died (agent exited)').routineStop).toBeUndefined();
  });

  it('reads an intentional stop from the stop record, never from the note text', () => {
    const at = '2026-12-14T00:00:00.000Z';
    const stop = (kind: 'stop' | 'crash', reason: string) => ({ kind, reason, at });
    expect(stoppedByAnotherProcess({ status: 'stopped', stop: stop('stop', 'needs a different harness') })).toBe(true);
    // A stop_chat reason that happens to read like a crash note is still a stop.
    expect(stoppedByAnotherProcess({ status: 'stopped', stop: stop('stop', 'Process died in review; rerun on Codex') })).toBe(true);
    expect(stoppedByAnotherProcess({ status: 'stopped', stop: stop('crash', 'Process died (agent exited)') })).toBe(false);
    // No record: an older writer or crash cleanup. Not a stop this owner can adopt.
    expect(stoppedByAnotherProcess({ status: 'stopped', stop: null })).toBe(false);
    expect(stoppedByAnotherProcess({ status: 'running', stop: stop('stop', 'stale') })).toBe(false);
    expect(stoppedByAnotherProcess(null)).toBe(false);
  });

  it('keeps a real stop reason on archive, not a canned label or a crash note', () => {
    const at = '2026-12-14T00:00:00.000Z';
    expect(lastErrorOnArchive({ stop: { kind: 'stop', reason: 'needs a different harness', at } })).toBe(
      'needs a different harness',
    );
    expect(lastErrorOnArchive({ stop: { kind: 'stop', reason: 'Stopped (queue cleared)', at } })).toBeNull();
    expect(lastErrorOnArchive({ stop: { kind: 'crash', reason: 'Process died (agent exited)', at } })).toBeNull();
    expect(lastErrorOnArchive({ stop: null })).toBeNull();
  });
});
