import { describe, expect, it } from 'vitest';
import {
  MCP_WAIT_FOR_TURN_MAX_MS,
  MCP_WAIT_BROKEN_HINT,
  MCP_WAIT_ERROR_HINT,
  MCP_WAIT_INPUT_REQUIRED_HINT,
  MCP_WAIT_QUEUED_HINT,
  MCP_WAIT_STILL_RUNNING_HINT,
  MCP_WAIT_STOPPED_HINT,
  mcpWaitFinishedHint,
  mcpWaitForTurnTimeoutMs,
  mcpWaitStillRunningHint,
  mcpWaitTaskHint,
  waitForTurnToolResult,
} from './wait-for-turn.js';

describe('mcpWaitForTurnTimeoutMs', () => {
  it('caps above the MCP client kill window', () => {
    expect(mcpWaitForTurnTimeoutMs(90_000)).toBe(MCP_WAIT_FOR_TURN_MAX_MS);
    expect(mcpWaitForTurnTimeoutMs(600_000)).toBe(MCP_WAIT_FOR_TURN_MAX_MS);
  });

  it('honors short requested waits', () => {
    expect(mcpWaitForTurnTimeoutMs(5_000)).toBe(5_000);
  });

  it('defaults to the cap', () => {
    expect(mcpWaitForTurnTimeoutMs()).toBe(MCP_WAIT_FOR_TURN_MAX_MS);
  });
});

describe('mcpWaitStillRunningHint', () => {
  it('tells coordinators a queued child has not started', () => {
    expect(mcpWaitStillRunningHint('queued')).toBe(MCP_WAIT_QUEUED_HINT);
    expect(mcpWaitStillRunningHint('running')).toBe(MCP_WAIT_STILL_RUNNING_HINT);
  });
});

describe('mcpWaitFinishedHint', () => {
  it('flags stopped and error as incomplete', () => {
    expect(mcpWaitFinishedHint('stopped')).toBe(MCP_WAIT_STOPPED_HINT);
    expect(mcpWaitFinishedHint('error')).toBe(MCP_WAIT_ERROR_HINT);
    expect(mcpWaitFinishedHint('idle')).toBeUndefined();
  });
});

describe('mcpWaitTaskHint', () => {
  it('maps A2A taskState to coordinator hints', () => {
    expect(mcpWaitTaskHint('submitted')).toBe(MCP_WAIT_QUEUED_HINT);
    expect(mcpWaitTaskHint('working')).toBe(MCP_WAIT_STILL_RUNNING_HINT);
    expect(mcpWaitTaskHint('input-required')).toBe(MCP_WAIT_INPUT_REQUIRED_HINT);
    expect(mcpWaitTaskHint('canceled')).toBe(MCP_WAIT_STOPPED_HINT);
    expect(mcpWaitTaskHint('failed')).toBe(MCP_WAIT_ERROR_HINT);
    expect(mcpWaitTaskHint('failed', 'broken')).toBe(MCP_WAIT_BROKEN_HINT);
    expect(mcpWaitTaskHint('completed')).toBeUndefined();
  });

  it('includes the block reason and does not replace a failure', () => {
    expect(mcpWaitTaskHint('completed', 'idle', 'Need a Linear token')).toMatch(
      /Need a Linear token/,
    );
    expect(mcpWaitTaskHint('input-required', 'idle', 'Asked the user: Which API?')).toMatch(
      /Which API/,
    );
    expect(mcpWaitTaskHint('failed', 'error', 'Need a Linear token')).toBe(MCP_WAIT_ERROR_HINT);
  });
});

describe('waitForTurnToolResult', () => {
  it('sets incomplete for input-required and failed', () => {
    const required = waitForTurnToolResult({
      id: 't1',
      status: 'idle',
      taskState: 'input-required',
      text: '',
      lastError: null,
      stillRunning: false,
      progress: null,
      lastActivityAt: null,
    });
    expect(required.incomplete).toBe(true);
    expect(required.hint).toBe(MCP_WAIT_INPUT_REQUIRED_HINT);
    const done = waitForTurnToolResult({
      id: 't1',
      status: 'idle',
      taskState: 'completed',
      text: 'ok',
      lastError: null,
      stillRunning: false,
      progress: null,
      lastActivityAt: null,
    });
    expect(done.incomplete).toBe(false);
    expect(done.hint).toBeUndefined();
    expect(done.usage).toBeNull();
  });

  it('forwards last-turn usage and costUsd', () => {
    const result = waitForTurnToolResult({
      id: 't1',
      status: 'idle',
      taskState: 'completed',
      text: 'ok',
      lastError: null,
      stillRunning: false,
      progress: null,
      lastActivityAt: '2026-10-04T00:00:00.000Z',
      usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.04 },
    });
    expect(result.usage).toEqual({ inputTokens: 100, outputTokens: 20, costUsd: 0.04 });
  });

  it('keeps text empty while stillRunning so a previous reply cannot look current', () => {
    const result = waitForTurnToolResult({
      id: 't1',
      status: 'running',
      taskState: 'working',
      text: '',
      lastError: null,
      stillRunning: true,
      progress: 'Read wait-for-turn.ts',
      lastActivityAt: '2026-10-04T00:00:00.000Z',
      usage: null,
    });
    expect(result.text).toBe('');
    expect(result.usage).toBeNull();
    expect(result.stillRunning).toBe(true);
    expect(result.hint).toBe(MCP_WAIT_STILL_RUNNING_HINT);
  });

  it('marks a settled reported block incomplete and names the reason', () => {
    const result = waitForTurnToolResult({
      id: 't1',
      status: 'idle',
      taskState: 'completed',
      text: 'I cannot continue',
      lastError: null,
      stillRunning: false,
      progress: null,
      lastActivityAt: null,
      blockedReason: 'Need a Linear token',
      blockedSource: 'reported',
    });
    expect(result.incomplete).toBe(true);
    expect(result.blockedReason).toBe('Need a Linear token');
    expect(result.hint).toMatch(/Need a Linear token/);
    expect(result.hint).toMatch(/Do not send_to_chat/);
  });

  it('classifies a failed turn and tells the coordinator not to retry quota', () => {
    const result = waitForTurnToolResult({
      id: 't1',
      status: 'error',
      taskState: 'failed',
      text: '',
      lastError: 'You have hit your session limit',
      stillRunning: false,
      progress: null,
      lastActivityAt: null,
    });
    expect(result.failureClass).toBe('quota');
    expect(result.hint).toMatch(/Do not retry/);
    const runner = waitForTurnToolResult({
      id: 't1',
      status: 'error',
      taskState: 'failed',
      text: '',
      lastError: 'connection stalled',
      stillRunning: false,
      progress: null,
      lastActivityAt: null,
    });
    expect(runner.failureClass).toBe('timeout');
    expect(runner.hint).toMatch(/One retry is reasonable/);
  });
});

describe('waitForTurnToolResult elapsed time', () => {
  const base = {
    id: 't',
    status: 'idle',
    taskState: 'completed' as const,
    text: 'done',
    lastError: null,
    stillRunning: false,
    progress: null,
    lastActivityAt: null,
  };

  it('reports time since the first prompt next to usage', () => {
    expect(waitForTurnToolResult({ ...base, sinceFirstPromptMs: 90_000 }).sinceFirstPromptMs).toBe(90_000);
    expect(waitForTurnToolResult(base).sinceFirstPromptMs).toBeNull();
  });
});
