import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isResumeNote } from '../threads/injected-notices.js';
import { createEmptyThread, readThread, writeThread } from '../store/thread-store.js';
import type { AgentKind, Thread } from '../types/thread.js';
import type { ComposedTurn } from './turn-compose.js';
import { missingSessionLine, retryFailedTurn, type TurnEnd, type TurnRetryHost } from './turn-retry.js';

describe('missingSessionLine', () => {
  it('is the CLI line that says the session is missing, without Codex\'s "Error:"', () => {
    expect(missingSessionLine('warming up\nNo conversation found with session ID: abc')).toBe('No conversation found with session ID: abc');
    expect(missingSessionLine('Error: thread/resume failed: no rollout found for thread id abc (code -32600)')).toBe(
      'thread/resume failed: no rollout found for thread id abc (code -32600)',
    );
  });

  it('is null when no line says it, and cut to 200 characters', () => {
    expect(missingSessionLine('Your credit balance is too low')).toBeNull();
    expect(missingSessionLine(`session not found ${'x'.repeat(400)}`)).toHaveLength(200);
  });
});

describe('retryFailedTurn', () => {
  let dataDir: string;
  let host: TurnRetryHost;
  let spawned: Array<{ thread: Thread; input: { cachedPrefix?: string; prompt: string } }>;
  let afterRetryPrefix: string[];

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-turn-retry-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    spawned = [];
    afterRetryPrefix = [];
    host = {
      isolated: true,
      stoppedTurns: new Set(),
      crashContinued: new Map(),
      activeTurns: new Map(),
      processes: new Map(),
      requireThread: (ref) => readThread(ref)!,
      emit: vi.fn(),
      spawnTurn: async (thread, input) => {
        spawned.push({ thread, input });
        return {
          pid: undefined,
          kill: vi.fn(),
          done: Promise.resolve({ exitCode: 0, sessionId: 'fresh', assistantText: ' ok ', parts: [], usage: null }),
        };
      },
    };
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function chat(agent: AgentKind = 'claude'): Thread {
    mkdirSync(join(dataDir, 'wt'), { recursive: true });
    const t = createEmptyThread({
      title: 'chat',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/chat',
      worktreePath: join(dataDir, 'wt'),
      repoPath: join(dataDir, 'repo'),
      agent,
      status: 'running',
    });
    t.sessionId = 'saved';
    t.messages = [
      { role: 'agent', text: 'earlier', ts: '2026-01-01T00:00:00.000Z' },
      { role: 'user', text: 'the ask', ts: '2026-01-01T00:00:01.000Z' },
    ];
    writeThread(t);
    return t;
  }

  const composed = (threadId: string): ComposedTurn => ({
    thread: readThread(threadId)!,
    cachedPrefix: '',
    systemPrompt: 'reminders',
    promptForAgent: () => 'the ask',
    // The messages the seed is built from: what the chat holds at this call.
    retryPrefix: (t) => {
      afterRetryPrefix = t.messages.map((m) => m.text);
      return 'SEED';
    },
    peerNotes: null,
  });

  const failed = (detail: string, over: Partial<TurnEnd> = {}): TurnEnd => ({
    assistantText: '',
    parts: [],
    usage: undefined,
    exitCode: 1,
    detail,
    lastStderr: detail,
    ...over,
  });

  const run = (t: Thread, f: TurnEnd, tail: string[] = []) =>
    retryFailedTurn(host, { threadId: t.id, worktreePath: t.worktreePath, composed: composed(t.id), promptForAgent: 'the ask', stderrTail: tail, failed: f });

  it('on a missing session, clears it, seeds the retry, and appends one note after the seed is built', async () => {
    const t = chat();
    const end = await run(t, failed('No conversation found with session ID: saved'));

    expect(end).toMatchObject({ assistantText: 'ok', exitCode: 0 });
    // The seed saw the chat as it was: the person's message last, no note yet.
    expect(afterRetryPrefix).toEqual(['earlier', 'the ask']);
    const live = readThread(t.id)!;
    expect(live.messages.map((m) => m.text).slice(0, 2)).toEqual(['earlier', 'the ask']);
    expect(live.messages).toHaveLength(3);
    expect(live.messages[2]).toMatchObject({ role: 'agent' });
    expect(isResumeNote(live.messages[2]!.text)).toBe(true);
    expect(live.messages[2]!.text).toContain('No conversation found with session ID: saved');
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.thread.sessionId).toBeNull();
    expect(spawned[0]!.input).toMatchObject({ cachedPrefix: 'SEED', prompt: 'the ask', systemPrompt: 'reminders' });
    expect(live.sessionId).toBe('fresh');
  });

  it('says so on stderr, as before, and in the live stream', async () => {
    const t = chat();
    const tail: string[] = [];
    await run(t, failed('session not found'), tail);

    expect(tail).toContain('Agent session missing — starting a fresh session');
    expect(host.emit).toHaveBeenCalledWith({ type: 'turn_output', threadId: t.id, event: { type: 'stderr', data: 'Agent session missing — starting a fresh session' } });
  });

  it('leaves no note for an out-of-memory retry, which also starts a fresh session', async () => {
    const t = chat();
    const end = await run(t, failed('FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory'));

    expect(end).not.toBeNull();
    const live = readThread(t.id)!;
    expect(live.messages).toHaveLength(2);
    expect(spawned[0]!.thread.sessionId).toBeNull();
  });

  it('does not retry a failure a second run will not fix', async () => {
    const t = chat();
    expect(await run(t, failed('Your credit balance is too low'))).toBeNull();
    expect(spawned).toHaveLength(0);
    expect(readThread(t.id)!.sessionId).toBe('saved');
    expect(readThread(t.id)!.messages).toHaveLength(2);
  });

  it('does not retry a turn that said something, that exited 0, or that was stopped', async () => {
    const t = chat();
    const missing = 'No conversation found with session ID: saved';
    expect(await run(t, failed(missing, { assistantText: 'partial' }))).toBeNull();
    expect(await run(t, failed(missing, { parts: [{ type: 'text', text: 'x' }] }))).toBeNull();
    expect(await run(t, failed(missing, { exitCode: 0 }))).toBeNull();
    host.stoppedTurns.add(t.id);
    expect(await run(t, failed(missing))).toBeNull();
    expect(spawned).toHaveLength(0);
    expect(readThread(t.id)!.messages).toHaveLength(2);
  });

  it('does not retry a missing session when the chat has none to drop', async () => {
    const t = chat();
    writeThread({ ...t, sessionId: null });
    expect(await run(t, failed('No conversation found with session ID: saved'))).toBeNull();
    expect(readThread(t.id)!.messages).toHaveLength(2);
  });

  it('runs the retry once: a retry that fails again is returned, not retried', async () => {
    const t = chat();
    host.spawnTurn = async (thread, input) => {
      spawned.push({ thread, input });
      return { pid: undefined, kill: vi.fn(), done: Promise.resolve({ exitCode: 1, sessionId: null, assistantText: '', parts: [], usage: null }) };
    };
    const tail: string[] = [];
    const end = await run(t, failed('No conversation found with session ID: saved'), tail);

    expect(spawned).toHaveLength(1);
    expect(end?.exitCode).toBe(1);
    expect(readThread(t.id)!.messages.filter((m) => isResumeNote(m.text))).toHaveLength(1);
  });

  it('keeps the session and leaves no note when a Codex plugin is isolated', async () => {
    const t = chat('codex');
    const end = await run(t, failed('AuthRequired: posthog mcp transport died\nsession not found'));

    expect(end).not.toBeNull();
    const live = readThread(t.id)!;
    expect(live.isolateCodexPlugins).toBe(true);
    expect(spawned[0]!.thread.sessionId).toBe('saved');
    expect(spawned[0]!.input).toMatchObject({ isolateCodexPlugins: true });
    expect(live.messages.filter((m) => isResumeNote(m.text))).toHaveLength(0);
  });

describe('missingSessionLine on a long line', () => {
  it('cuts around the CLI’s message, not at the start of the line', () => {
    const line = `${'telemetry '.repeat(60)}Error: thread/resume: thread/resume failed: no rollout found for thread id saved (code -32600)`;
    const cut = missingSessionLine(line)!;
    expect(cut.length).toBeLessThanOrEqual(200);
    expect(cut).toContain('no rollout found for thread id saved');
  });
});
});
