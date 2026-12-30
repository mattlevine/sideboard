import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  handleJobStop,
  handleJobWait,
  handlePresentArtifact,
  handleRuntimePing,
  handleTurnWait,
  presentArtifactResult,
} from './handlers.js';
import {
  AGENT_RPC_CALL_GUARD_MS,
  AGENT_RPC_CLAUDE_SDK_TOOL_TIMEOUT_MS,
  AGENT_RPC_HOLD_CLIENT_GUARD_MS,
  AGENT_RPC_JOB_HOLD_MAX_MS,
  AGENT_RPC_PROTOCOL_VERSION,
} from './protocol.js';
import { CURSOR_STREAM_IDLE_MS } from '../agents/cursor-session.js';
import {
  waitForDetachedJob,
  MAX_JOB_DELTA_CHARS,
  MAX_JOB_DELTA_LINES,
  type WaitForJobResult,
} from '../mcp/wait-for-job.js';
import type { WaitForTurnToolResult } from '../mcp/wait-for-turn.js';

describe('agent-rpc handlers', () => {
  it('pings with the protocol version', async () => {
    const result = await handleRuntimePing({}, {
      cwd: '/tmp',
      notify: () => undefined,
    });
    expect(result.ok).toBe(true);
    expect(result.protocolVersion).toBe(AGENT_RPC_PROTOCOL_VERSION);
    expect(result.pid).toBe(process.pid);
  });

  it('accepts presentArtifact without echoing content', async () => {
    const result = await handlePresentArtifact(
      {
        title: 'Doc',
        type: 'html',
        content: '<h1>secret</h1>',
        artifact_id: 'a1',
      },
      { cwd: '/tmp', notify: () => undefined },
    );
    expect(result.ok).toBe(true);
    expect(result.artifact_id).toBe('a1');
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('tells the agent to wait when the artifact needs a decision', async () => {
    const result = await handlePresentArtifact(
      {
        title: 'Notes',
        type: 'markdown',
        content: 'secret body',
        artifact_id: 'notes',
        needs_decision: true,
      },
      { cwd: '/tmp', notify: () => undefined },
    );
    expect(result.message).toMatch(/Needs you/);
    expect(JSON.stringify(result)).not.toContain('secret body');
  });

  it('rejects presentArtifact without a title', async () => {
    await expect(
      handlePresentArtifact({ type: 'html', content: '' }, {
        cwd: '/tmp',
        notify: () => undefined,
      }),
    ).rejects.toThrow(/title/);
  });

  it('holds job.wait until stillRunning is false and notifies progress', async () => {
    const notifies: unknown[] = [];
    const slices: WaitForJobResult[] = [
      {
        stillRunning: true,
        ok: false,
        failed: false,
        status: 'running',
        id: 'pack',
        delta: 'a',
        progress: 'building',
      },
      {
        stillRunning: false,
        ok: true,
        failed: false,
        status: 'ok',
        id: 'pack',
        delta: 'done',
        progress: 'ok',
      },
    ];
    const waitFn = vi.fn(async (_cwd: string, _id: string) => slices.shift()!);
    const result = await handleJobWait(
      { id: 'pack', cwd: '/work' },
      { cwd: '/', notify: (_m, p) => notifies.push(p) },
      waitFn,
    );
    expect(result.ok).toBe(true);
    expect(result.stillRunning).toBe(false);
    expect(waitFn).toHaveBeenCalledTimes(2);
    expect(notifies).toHaveLength(1);
    expect(waitFn.mock.calls[0]?.[0]).toBe('/work');
  });

  it('job.wait requires an absolute cwd in params (desktop cwd is not the worktree)', async () => {
    const waitFn = vi.fn(async (_cwd: string, id: string) => ({
      stillRunning: false,
      ok: true,
      failed: false,
      status: 'ok' as const,
      id,
      delta: '',
      progress: 'ok',
    }));
    const ctx = { cwd: '/', notify: () => undefined };
    await handleJobWait({ id: 'pack', cwd: '/repo/wt' }, ctx, waitFn);
    expect(waitFn.mock.calls[0]?.[0]).toBe('/repo/wt');
    await expect(handleJobWait({ id: 'pack' }, ctx, waitFn)).rejects.toMatchObject({
      rpcCode: -32602,
    });
    await expect(handleJobWait({ id: 'pack', cwd: 'wt' }, ctx, waitFn)).rejects.toMatchObject({
      rpcCode: -32602,
    });
  });

  it('job.stop requires an absolute cwd in params', async () => {
    const ctx = { cwd: '/', notify: () => undefined };
    await expect(handleJobStop({ id: 'pack' }, ctx)).rejects.toMatchObject({
      rpcCode: -32602,
    });
    await expect(handleJobStop({ id: 'pack', cwd: 'wt' }, ctx)).rejects.toMatchObject({
      rpcCode: -32602,
    });
  });

  it('holds turn.wait until stillRunning is false and notifies progress', async () => {
    const notifies: unknown[] = [];
    const slices: WaitForTurnToolResult[] = [
      {
        id: 'child-1',
        status: 'running',
        taskState: 'working',
        text: '',
        lastError: null,
        stillRunning: true,
        progress: 'Read foo.ts',
        lastActivityAt: 't1',
        usage: null,
        hint: 'Child is still working. Call wait_for_turn again. Do not send_to_chat a check-in (that steers / interrupts) or assume a hang while progress is updating.',
        incomplete: false,
      },
      {
        id: 'child-1',
        status: 'idle',
        taskState: 'completed',
        text: 'done',
        lastError: null,
        stillRunning: false,
        progress: null,
        lastActivityAt: 't2',
        usage: { inputTokens: 12, outputTokens: 4, costUsd: 0.01 },
        hint: undefined,
        incomplete: false,
      },
    ];
    const waitFn = vi.fn(async (_ref: string) => slices.shift()!);
    const result = await handleTurnWait(
      { ref: 'child-1' },
      { cwd: '/', notify: (_m, p) => notifies.push(p) },
      waitFn,
    );
    expect(result.stillRunning).toBe(false);
    expect(result.taskState).toBe('completed');
    expect(result.text).toBe('done');
    expect(result.usage).toEqual({ inputTokens: 12, outputTokens: 4, costUsd: 0.01 });
    expect(waitFn).toHaveBeenCalledTimes(2);
    expect(notifies).toHaveLength(1);
    expect(waitFn.mock.calls[0]?.[0]).toBe('child-1');
  });

  it('turn.wait requires ref', async () => {
    const waitFn = vi.fn(async () => ({
      id: 'x',
      status: 'idle',
      taskState: 'completed' as const,
      text: '',
      lastError: null,
      stillRunning: false,
      progress: null,
      lastActivityAt: null,
      usage: null,
      hint: undefined,
      incomplete: false,
    }));
    await expect(
      handleTurnWait({}, { cwd: '/', notify: () => undefined }, waitFn),
    ).rejects.toMatchObject({ rpcCode: -32602 });
    expect(waitFn).not.toHaveBeenCalled();
  });
});

function running(id: string, delta = ''): WaitForJobResult {
  return {
    stillRunning: true,
    ok: false,
    failed: false,
    status: 'running',
    id,
    delta,
    progress: 'building',
  };
}

function never<T>(): Promise<T> {
  return new Promise<T>(() => undefined);
}

describe('held waits return within the hold', () => {
  const ctx = { cwd: '/', notify: () => undefined };

  afterEach(() => {
    vi.useRealTimers();
  });

  it('job.wait returns at the hold when a slice overruns its timeout', async () => {
    const holdMs = 300;
    // Ignores timeoutMs and takes 200ms per slice: the second slice ends past the hold.
    const waitFn = vi.fn(
      (_cwd: string, id: string, _opts?: { timeoutMs?: number }) =>
        new Promise<WaitForJobResult>((resolve) => setTimeout(() => resolve(running(id, 'x')), 200)),
    );
    const started = Date.now();
    const result = await handleJobWait({ id: 'overrun', cwd: '/work' }, ctx, waitFn, { holdMs });
    const elapsed = Date.now() - started;
    expect(result.stillRunning).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(holdMs - 5);
    expect(elapsed).toBeLessThan(holdMs + 100);
    // Every slice was offered at most the time left in the hold.
    for (const call of waitFn.mock.calls) {
      expect(call[2]?.timeoutMs).toBeLessThanOrEqual(holdMs);
    }
  });

  it('job.wait returns stillRunning at the hold when the waiter never answers', async () => {
    const started = Date.now();
    const result = await handleJobWait(
      { id: 'stuck', cwd: '/work' },
      ctx,
      () => never(),
      { holdMs: 150 },
    );
    expect(Date.now() - started).toBeLessThan(250);
    expect(result).toMatchObject({ stillRunning: true, status: 'running', id: 'stuck' });
    expect(result.hint).toMatch(/wait_for_job again/);
  });

  it('job.wait returns by AGENT_RPC_JOB_HOLD_MAX_MS with a waiter that overruns every slice', async () => {
    vi.useFakeTimers();
    // Each slice asks for at most 10s and takes 45s (the MCP waiter max, `MCP_WAIT_FOR_JOB_MAX_MS`).
    const waitFn = vi.fn(
      (_cwd: string, id: string) =>
        new Promise<WaitForJobResult>((resolve) => setTimeout(() => resolve(running(id)), 45_000)),
    );
    let settled: WaitForJobResult | undefined;
    void handleJobWait({ id: 'hold-max', cwd: '/work' }, ctx, waitFn).then((r) => {
      settled = r;
    });
    await vi.advanceTimersByTimeAsync(AGENT_RPC_JOB_HOLD_MAX_MS - 1);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled?.stillRunning).toBe(true);
  });

  it('job.wait hands log lines from a late slice to the next wait', async () => {
    let lateResolve: ((r: WaitForJobResult) => void) | undefined;
    const first = await handleJobWait(
      { id: 'carry', cwd: '/work' },
      ctx,
      () =>
        new Promise<WaitForJobResult>((resolve) => {
          lateResolve = resolve;
        }),
      { holdMs: 50 },
    );
    expect(first.delta).toBe('');
    lateResolve?.(running('carry', 'line 1'));
    await Promise.resolve();
    const second = await handleJobWait(
      { id: 'carry', cwd: '/work' },
      ctx,
      async (_cwd, id) => ({ ...running(id, 'line 2'), stillRunning: false, ok: true, status: 'ok' }),
      { holdMs: 50 },
    );
    expect(second.delta).toBe('line 1\nline 2');
  });

  it('job.wait caps the joined delta when a late slice carries lines', async () => {
    const line = (prefix: string, i: number) => `${prefix}${i} ${'x'.repeat(40)}`;
    const big = (prefix: string) => Array.from({ length: 80 }, (_, i) => line(prefix, i)).join('\n');
    let lateResolve: ((r: WaitForJobResult) => void) | undefined;
    await handleJobWait(
      { id: 'cap', cwd: '/work' },
      ctx,
      () =>
        new Promise<WaitForJobResult>((resolve) => {
          lateResolve = resolve;
        }),
      { holdMs: 50 },
    );
    lateResolve?.(running('cap', big('late ')));
    await Promise.resolve();
    const next = await handleJobWait(
      { id: 'cap', cwd: '/work' },
      ctx,
      async (_cwd, id) => ({ ...running(id, big('next ')), stillRunning: false, ok: true, status: 'ok' }),
      { holdMs: 50 },
    );
    // Each part alone is at the cap; joined, it is trimmed back to it, keeping the newest lines.
    expect(next.delta.length).toBeLessThanOrEqual(MAX_JOB_DELTA_CHARS + 40);
    expect(next.delta.split('\n').length).toBeLessThanOrEqual(MAX_JOB_DELTA_LINES + 2);
    expect(next.delta).toMatch(/earlier lines omitted|truncated/);
    expect(next.delta.endsWith(line('next ', 79))).toBe(true);
  });

  /** One slice per step, in order. */
  const slices = (id: string, ...deltas: string[]) => {
    let at = 0;
    return async (): Promise<WaitForJobResult> => {
      const last = at === deltas.length - 1;
      return { ...running(id, deltas[at++]), stillRunning: !last };
    };
  };

  it('job.wait gives what earlier slices read as `earlier`, and leaves delta to the last', async () => {
    const result = await handleJobWait({ id: 'whole', cwd: '/work' }, ctx, slices('whole', 'a', 'b', 'c'));
    expect(result).toMatchObject({ earlier: 'a\nb', delta: 'c', progress: 'building' });
    // In print order, so the reply reads that way without being told to.
    expect(Object.keys(result).indexOf('earlier')).toBe(Object.keys(result).indexOf('delta') - 1);
    const one = await handleJobWait({ id: 'one', cwd: '/work' }, ctx, slices('one', 'a'));
    expect(one).not.toHaveProperty('earlier');
  });

  it('job.wait counts blank lines, and every omitted line, across the slices it reads', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'sb-hold-read-'));
    const dir = join(cwd, '.context', '.sideboard', 'detached-jobs', 'real');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'pid'), `${process.pid}\n`);
    const writes = [Array.from({ length: 100 }, (_, i) => `L${i}`).join('\n'), '', 'z'];
    const result = await handleJobWait({ id: 'real', cwd }, ctx, async (root, id) => {
      appendFileSync(join(dir, 'log'), `${writes.shift()}\n`);
      if (!writes.length) {
        rmSync(join(dir, 'pid'));
        writeFileSync(join(dir, 'exit'), '0\n');
      }
      return waitForDetachedJob(root, id, { until: () => true });
    });
    // 101 lines before the last slice; the blank one is the newest of them.
    const lines = result.earlier!.split('\n');
    expect(lines[0]).toBe('…(21 earlier lines omitted)');
    expect(lines).toHaveLength(MAX_JOB_DELTA_LINES + 1);
    expect(lines.slice(-2)).toEqual(['L99', '']);
    expect(result.delta).toBe('z');
    rmSync(cwd, { recursive: true, force: true });
  });

  it('job.wait does not repeat the last slice when the hold ends as it answers', async () => {
    vi.useFakeTimers();
    let n = 0;
    const waitFn = () =>
      new Promise<WaitForJobResult>((resolve) => setTimeout(() => resolve(running('edge', `l${++n}`)), 100));
    const pending = handleJobWait({ id: 'edge', cwd: '/work' }, ctx, waitFn, { holdMs: 200 });
    await vi.advanceTimersByTimeAsync(200);
    expect(await pending).toMatchObject({ earlier: 'l1', delta: 'l2' });
  });

  /** A first hold that reads `a`; the slice reading `b` misses it, and lands when `land` runs. */
  const holdWithLateSlice = async (id: string) => {
    let call = 0;
    let lateResolve: ((r: WaitForJobResult) => void) | undefined;
    const first = await handleJobWait(
      { id, cwd: '/work' },
      ctx,
      () =>
        call++ === 0
          ? Promise.resolve(running(id, 'a'))
          : new Promise<WaitForJobResult>((resolve) => {
              lateResolve = resolve;
            }),
      { holdMs: 50 },
    );
    expect(first.delta).toBe('a');
    return async () => {
      lateResolve?.(running(id, 'b'));
      await Promise.resolve();
    };
  };

  it('a late slice leaves the next replies in the order the job printed', async () => {
    const land = await holdWithLateSlice('late-held');
    await land();
    const next = slices('late-held', 'c', 'd');
    const second = await handleJobWait({ id: 'late-held', cwd: '/work' }, ctx, next, { holdMs: 50 });
    const third = await handleJobWait({ id: 'late-held', cwd: '/work' }, ctx, next, { holdMs: 50 });
    const read = [second, third].flatMap((r) => [r.earlier, r.delta]).filter(Boolean).join('\n');
    expect(read).toBe('b\nc\nd');
    // A reply that leads with late lines reads one slice, so `delta` is composed as on `main`.
    expect(second).toMatchObject({ delta: 'b\nc' });
    expect(second).not.toHaveProperty('earlier');
  });

  it('a hold that starts with a slice still out reads one slice, so its lines can follow', async () => {
    const land = await holdWithLateSlice('late-out');
    const next = slices('late-out', 'c', 'd');
    const second = await handleJobWait({ id: 'late-out', cwd: '/work' }, ctx, next, { holdMs: 50 });
    expect(second).toMatchObject({ delta: 'c' });
    expect(second).not.toHaveProperty('earlier');
    await land();
    const third = await handleJobWait({ id: 'late-out', cwd: '/work' }, ctx, next, { holdMs: 50 });
    expect(third).toMatchObject({ delta: 'b\nd' });
  });

  it('job.wait reads one slice for a caller that is catching up on a late reply', async () => {
    const result = await handleJobWait({ id: 'catch-up', cwd: '/work', catchUp: true }, ctx, slices('catch-up', 'a', 'b'));
    expect(result).toMatchObject({ delta: 'a' });
    expect(result).not.toHaveProperty('earlier');
  });

  it('turn.wait returns at the hold when the waiter never answers', async () => {
    const started = Date.now();
    const result = await handleTurnWait({ ref: 'child-1' }, ctx, () => never(), { holdMs: 150 });
    expect(Date.now() - started).toBeLessThan(250);
    expect(result).toMatchObject({ stillRunning: true, id: 'child-1', taskState: 'working' });
  });

  it('turn.wait keeps a shorter requested hold', async () => {
    vi.useFakeTimers();
    let settled = false;
    void handleTurnWait({ ref: 'c', timeoutMs: 5_000 }, ctx, () => never()).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
  });
});

describe('client timeouts sit above the hold', () => {
  it('every hook guard and harness timeout leaves room for the hold reply', () => {
    // Hook guards (Claude runner, Cursor hook, OpenCode plugin).
    expect(AGENT_RPC_HOLD_CLIENT_GUARD_MS).toBeGreaterThan(AGENT_RPC_JOB_HOLD_MAX_MS);
    expect(AGENT_RPC_CALL_GUARD_MS).toBeLessThan(AGENT_RPC_CLAUDE_SDK_TOOL_TIMEOUT_MS);
    // Harness timeouts above the hook guard.
    expect(AGENT_RPC_HOLD_CLIENT_GUARD_MS).toBeLessThan(CURSOR_STREAM_IDLE_MS);
    expect(AGENT_RPC_HOLD_CLIENT_GUARD_MS).toBeLessThan(AGENT_RPC_CLAUDE_SDK_TOOL_TIMEOUT_MS);
  });
});

describe('presentArtifactResult', () => {
  it('defaults log mode to append', () => {
    const result = presentArtifactResult({
      title: 'Log',
      type: 'log',
      artifact_id: 'j1',
    });
    expect(result.mode).toBe('append');
  });
});
