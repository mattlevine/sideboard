import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CURSOR_SLEEP_GAP_MS,
  CURSOR_STREAM_IDLE_MS,
  CURSOR_STREAM_IDLE_POLL_MS,
  cursorDisallowedTools,
  cursorErrorMessage,
  cursorSendOptions,
  cursorSessionRecoveryMessage,
  isAgentBusyError,
  isUnresumableCursorSession,
  isRetryableCursorTransportError,
  iterateUntilIdle,
  retryOnceOnRetryableCursorError,
  withCursorLocalHangGuards,
} from './cursor-session.js';

describe('isAgentBusyError', () => {
  it('detects the SDK active-run conflict message', () => {
    expect(
      isAgentBusyError(
        new Error('Agent agent-e721fcef-4894-423c-ac9d-58382e7d9835 already has active run'),
      ),
    ).toBe(true);
    expect(isAgentBusyError(Object.assign(new Error('busy'), { name: 'AgentBusyError' }))).toBe(
      true,
    );
    expect(isAgentBusyError(new Error('[agent_busy] agent still running'))).toBe(true);
    expect(isAgentBusyError(new Error('Request failed: agent still running'))).toBe(true);
  });

  it('ignores unrelated errors', () => {
    expect(isAgentBusyError(new Error('Agent agent-1 not found'))).toBe(false);
    expect(isAgentBusyError(new Error('invalid API key'))).toBe(false);
  });
});

describe('isUnresumableCursorSession', () => {
  it('detects missing cloud / cwd agent ids', () => {
    expect(
      isUnresumableCursorSession(
        new Error('Agent agent-1ff554d1-14d1-42ff-9034-b9d2fe69e5f2 not found'),
      ),
    ).toBe(true);
    expect(
      isUnresumableCursorSession(
        Object.assign(new Error('gone'), { name: 'AgentNotFoundError' }),
      ),
    ).toBe(true);
  });

  it('detects corrupt local JSONL checkpoints', () => {
    expect(
      isUnresumableCursorSession(
        new Error(
          'Corrupt local agent checkpoint: missing root blob 52f9ce3384de6735ceb611b8b38704ca5f589260ac68e9d5a6bb6578ceff2130 for agent agent-250b79b9-aa90-4f50-9558-9b0914a563f6',
        ),
      ),
    ).toBe(true);
    expect(
      isUnresumableCursorSession(
        new Error('Cursor startup failed: missing root blob abc for agent agent-1'),
      ),
    ).toBe(true);
  });

  it('detects a missing local run row (concurrent JSONL rewrite)', () => {
    expect(
      isUnresumableCursorSession(
        new Error(
          'Run run-fafc1435-48a8-41ad-b506-d649a5fb34a9 not found for agent agent-cd0cd0da-30de-4d5a-8e0a-3b984e889994',
        ),
      ),
    ).toBe(true);
    expect(
      isUnresumableCursorSession(
        new Error(
          'Cursor startup failed: Run run-fafc1435-48a8-41ad-b506-d649a5fb34a9 not found for agent agent-cd0cd0da-30de-4d5a-8e0a-3b984e889994',
        ),
      ),
    ).toBe(true);
  });

  it('ignores auth, model, and busy failures', () => {
    expect(isUnresumableCursorSession(new Error('invalid API key'))).toBe(false);
    expect(isUnresumableCursorSession(new Error('model gpt-x not found'))).toBe(false);
    expect(isUnresumableCursorSession(new Error('already has active run'))).toBe(false);
    expect(isUnresumableCursorSession(new Error('Request failed: agent still running'))).toBe(
      false,
    );
    expect(isUnresumableCursorSession(new Error('Credit balance is too low'))).toBe(false);
    expect(isUnresumableCursorSession(new Error('the agent config was not found'))).toBe(
      false,
    );
  });
});

describe('cursorSessionRecoveryMessage', () => {
  it('includes the previous agent id when resuming', () => {
    expect(
      cursorSessionRecoveryMessage(new Error('Agent agent-1 not found'), 'agent-1'),
    ).toMatch(/agent-1 is unresumable.*starting a new session/i);
  });

  it('still explains create-path failures', () => {
    expect(cursorSessionRecoveryMessage(new Error('missing root blob x'), null)).toMatch(
      /starting a new session/i,
    );
  });

  it('stringifies non-Error values', () => {
    expect(cursorErrorMessage('plain')).toBe('plain');
  });
});

describe('isRetryableCursorTransportError', () => {
  it('detects SDK isRetryable and Network request failed', () => {
    expect(
      isRetryableCursorTransportError(
        Object.assign(new Error('Network request failed'), { isRetryable: true }),
      ),
    ).toBe(true);
    expect(isRetryableCursorTransportError(new Error('Network request failed'))).toBe(true);
    expect(
      isRetryableCursorTransportError(
        new Error('[unknown] [internal] Stream closed with error code NGHTTP2_INTERNAL_ERROR'),
      ),
    ).toBe(true);
    expect(
      isRetryableCursorTransportError(new Error('[unknown] Premature close')),
    ).toBe(true);
    expect(isRetryableCursorTransportError(new Error('[unavailable] Error'))).toBe(true);
    expect(
      isRetryableCursorTransportError(
        new Error('[unknown] [canceled] http/2 stream closed with error code CANCEL (0x8)'),
      ),
    ).toBe(true);
    expect(isRetryableCursorTransportError(new Error('Model unavailable'))).toBe(false);
    expect(
      isRetryableCursorTransportError(new Error('Stream closed with error code')),
    ).toBe(false);
  });

  it('ignores auth and credits even when marked retryable', () => {
    expect(
      isRetryableCursorTransportError(
        Object.assign(new Error('invalid API key'), { isRetryable: true }),
      ),
    ).toBe(false);
    expect(isRetryableCursorTransportError(new Error('Credit balance is too low'))).toBe(false);
    expect(isRetryableCursorTransportError(new Error('model gpt-x not found'))).toBe(false);
  });
});

describe('retryOnceOnRetryableCursorError', () => {
  it('retries once then succeeds', async () => {
    let calls = 0;
    const onRetry = vi.fn();
    const result = await retryOnceOnRetryableCursorError(
      async () => {
        calls += 1;
        if (calls === 1) {
          throw Object.assign(new Error('Network request failed'), { isRetryable: true });
        }
        return 'ok';
      },
      onRetry,
      0,
    );
    expect(result).toBe('ok');
    expect(calls).toBe(2);
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('does not retry permanent failures', async () => {
    await expect(
      retryOnceOnRetryableCursorError(async () => {
        throw new Error('invalid API key');
      }, undefined, 0),
    ).rejects.toThrow(/invalid API key/);
  });
});

describe('cursorSendOptions / withCursorLocalHangGuards', () => {
  it('expires a leftover local run on every send', () => {
    expect(cursorSendOptions()).toEqual({ local: { force: true } });
    expect(cursorSendOptions(undefined, 'plan')).toEqual({ local: { force: true }, mode: 'plan' });
    expect(cursorDisallowedTools(true)).toEqual([
      'read',
      'shell',
      'edit',
      'write',
      'delete',
      'task',
    ]);
    expect(cursorDisallowedTools(false)).toEqual(['read']);
    expect(cursorSendOptions({ sideboard: { command: 'sideboard' } })).toEqual({
      local: { force: true },
      mcpServers: { sideboard: { command: 'sideboard' } },
    });
    expect(cursorSendOptions({})).toEqual({ local: { force: true } });
  });

  it('disables SDK stall auto-retry on create/resume local options', () => {
    expect(withCursorLocalHangGuards({ cwd: '/tmp/wt' })).toEqual({
      cwd: '/tmp/wt',
      enableAgentRetries: false,
    });
  });
});

describe('iterateUntilIdle', () => {
  it('yields items then stops when the source ends', async () => {
    async function* src() {
      yield 1;
      yield 2;
    }
    const out: number[] = [];
    for await (const n of iterateUntilIdle(src(), 1_000)) out.push(n);
    expect(out).toEqual([1, 2]);
  });

  it('stops after idleMs of silence', async () => {
    async function* src() {
      yield 'a';
      await new Promise((r) => setTimeout(r, 80));
      yield 'b';
    }
    const idle = vi.fn();
    const out: string[] = [];
    for await (const n of iterateUntilIdle(src(), 20, idle)) out.push(n);
    expect(out).toEqual(['a']);
    expect(idle).toHaveBeenCalledOnce();
  });

  it('stays open when activity is bumped during stream silence', async () => {
    const activity = { at: Date.now() };
    const tick = setInterval(() => {
      activity.at = Date.now();
    }, 10);
    async function* src() {
      yield 'a';
      await new Promise((r) => setTimeout(r, 80));
      yield 'b';
    }
    const idle = vi.fn();
    const out: string[] = [];
    try {
      for await (const n of iterateUntilIdle(src(), 40, idle, activity)) out.push(n);
    } finally {
      clearInterval(tick);
    }
    expect(out).toEqual(['a', 'b']);
    expect(idle).not.toHaveBeenCalled();
  });

  it('exports a multi-minute default', () => {
    expect(CURSOR_STREAM_IDLE_MS).toBe(180_000);
    expect(CURSOR_SLEEP_GAP_MS).toBeLessThan(CURSOR_STREAM_IDLE_MS);
    expect(CURSOR_STREAM_IDLE_POLL_MS * 2).toBeLessThan(CURSOR_SLEEP_GAP_MS);
  });
});

describe('iterateUntilIdle across sleep', () => {
  // Fake timers: Date.now() and setTimeout move together, like Node on macOS
  // (libuv reads mach_continuous_time, so both count time asleep).
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A stream that yields 'a', then stays silent until release() is called. */
  function silentAfterFirst(): { src: AsyncIterable<string>; release: () => void } {
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    async function* gen() {
      yield 'a';
      await gate;
      yield 'b';
    }
    return { src: gen(), release };
  }

  async function drain(it: AsyncIterable<string>, out: string[]): Promise<void> {
    for await (const n of it) out.push(n);
  }

  /** Lid closed: wall clock and timers jump together, no poll runs in between. */
  async function sleepFor(ms: number): Promise<void> {
    vi.setSystemTime(Date.now() + ms);
    await vi.advanceTimersByTimeAsync(CURSOR_STREAM_IDLE_POLL_MS);
  }

  it('does not count time asleep as idle', async () => {
    const { src, release } = silentAfterFirst();
    const idle = vi.fn();
    const out: string[] = [];
    const done = drain(iterateUntilIdle(src, CURSOR_STREAM_IDLE_MS, idle, { at: Date.now() }), out);
    await vi.advanceTimersByTimeAsync(CURSOR_STREAM_IDLE_MS - 30_000);
    await sleepFor(2 * 60 * 60_000);
    // Awake again: a fresh window, so another 2.5 minutes of quiet is fine.
    await vi.advanceTimersByTimeAsync(CURSOR_STREAM_IDLE_MS - 30_000);
    expect(idle).not.toHaveBeenCalled();
    release();
    await done;
    expect(out).toEqual(['a', 'b']);
    expect(idle).not.toHaveBeenCalled();
  });

  it('still ends a stream that stays silent for the full window while awake', async () => {
    const { src } = silentAfterFirst();
    const idle = vi.fn();
    const out: string[] = [];
    const done = drain(iterateUntilIdle(src, CURSOR_STREAM_IDLE_MS, idle, { at: Date.now() }), out);
    await vi.advanceTimersByTimeAsync(CURSOR_STREAM_IDLE_MS - CURSOR_STREAM_IDLE_POLL_MS);
    expect(idle).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(CURSOR_STREAM_IDLE_POLL_MS);
    await done;
    expect(out).toEqual(['a']);
    expect(idle).toHaveBeenCalledOnce();
  });

  it('still ends a silent stream after waking from sleep', async () => {
    const { src } = silentAfterFirst();
    const idle = vi.fn();
    const out: string[] = [];
    const done = drain(iterateUntilIdle(src, CURSOR_STREAM_IDLE_MS, idle, { at: Date.now() }), out);
    await sleepFor(60 * 60_000);
    expect(idle).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(CURSOR_STREAM_IDLE_MS);
    await done;
    expect(idle).toHaveBeenCalledOnce();
  });

  it('counts idle from the last activity bump, not the last poll', async () => {
    const { src } = silentAfterFirst();
    const idle = vi.fn();
    const activity = { at: Date.now() };
    const done = drain(iterateUntilIdle(src, CURSOR_STREAM_IDLE_MS, idle, activity), []);
    await vi.advanceTimersByTimeAsync(CURSOR_STREAM_IDLE_MS - 5_000);
    activity.at = Date.now(); // e.g. wait_for_job progress
    await vi.advanceTimersByTimeAsync(CURSOR_STREAM_IDLE_MS - 5_000);
    expect(idle).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
    expect(idle).toHaveBeenCalledOnce();
  });
});
