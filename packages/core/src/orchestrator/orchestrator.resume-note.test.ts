import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isResumeNote } from '../threads/injected-notices.js';
import { createEmptyThread, readThread, writeThread } from '../store/thread-store.js';
import type { AgentKind, Thread } from '../types/thread.js';

type OnEvent = (e: { type: string; data: string }) => void;
type Spawn = { sessionId: string | null; cachedPrefix: string; prompt: string; messages: string[] };
const spawns = vi.hoisted((): Spawn[] => []);
const spawnAgentTurn = vi.hoisted(() => vi.fn());

vi.mock('../agents/spawn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agents/spawn.js')>();
  return { ...actual, spawnAgentTurn };
});

import { Orchestrator } from './orchestrator.js';

const CLAUDE_MISSING = 'No conversation found with session ID: saved';
const CODEX_MISSING = 'Error: thread/resume: thread/resume failed: no rollout found for thread id saved (code -32600)';

/** One fake spawn: records what it was asked, says `stderr`, and ends as given. */
const fakeRun = (stderr: string, end: { exitCode: number; sessionId?: string | null; text?: string }) =>
  async (thread: Thread, input: { cachedPrefix?: string; prompt: string }, onEvent: OnEvent) => {
    spawns.push({
      sessionId: thread.sessionId,
      cachedPrefix: input.cachedPrefix ?? '',
      prompt: input.prompt,
      // What the chat held at this spawn: the seed is built before it.
      messages: (readThread(thread.id)?.messages ?? []).map((m) => `${m.role}:${m.text}`),
    });
    if (stderr) onEvent({ type: 'stderr', data: stderr });
    const text = end.text ?? '';
    return {
      pid: 0,
      kill: vi.fn(),
      done: Promise.resolve({
        exitCode: end.exitCode,
        sessionId: end.sessionId ?? null,
        assistantText: text,
        parts: text ? [{ type: 'text', text }] : [],
        usage: null,
      }),
    };
  };

describe('a turn whose session will not resume', () => {
  let dataDir: string;
  let lastChatId = '';

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-resume-note-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    vi.stubEnv('HOME', dataDir);
    spawns.length = 0;
    spawnAgentTurn.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  /** A chat with two earlier messages and a saved session, then the person's next message is run. */
  async function runNextTurn(agent: AgentKind) {
    mkdirSync(join(dataDir, 'wt'), { recursive: true });
    const chat = createEmptyThread({
      title: 'chat',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/chat',
      worktreePath: join(dataDir, 'wt'),
      repoPath: join(dataDir, 'repo'),
      agent,
      status: 'idle',
    });
    chat.sessionId = 'saved';
    chat.messages = [
      { role: 'user', text: 'first question about the parser', ts: '2026-01-01T00:00:00.000Z' },
      { role: 'agent', text: 'first answer about the parser', ts: '2026-01-01T00:00:01.000Z' },
    ];
    writeThread(chat);
    lastChatId = chat.id;
    const orch = new Orchestrator() as unknown as { runTurn: (threadId: string, prompt: string) => Promise<void> };
    await orch.runTurn(chat.id, 'now do the lexer');
    return readThread(chat.id)!;
  }

  for (const [agent, stderr] of [
    ['claude', CLAUDE_MISSING],
    ['codex', CODEX_MISSING],
  ] as const) {
    describe(`${agent}`, () => {
      beforeEach(() => {
        spawnAgentTurn
          .mockImplementationOnce(fakeRun(stderr, { exitCode: 1 }))
          .mockImplementationOnce(fakeRun('', { exitCode: 0, sessionId: 'fresh-1', text: 'lexer done' }));
      });

      it('retries once as a fresh session and the chat gets exactly one note, before the reply', async () => {
        const chat = await runNextTurn(agent);

        expect(spawns).toHaveLength(2);
        expect(spawns[0]!.sessionId).toBe('saved');
        expect(spawns[1]!.sessionId).toBeNull();
        const notes = chat.messages.filter((m) => isResumeNote(m.text));
        expect(notes).toHaveLength(1);
        expect(notes[0]).toMatchObject({ role: 'agent' });
        expect(notes[0]!.origin).toBeUndefined();
        expect(notes[0]!.text).toMatch(/could not resume this chat's earlier session \(.+\)\. It started a new session from the chat's history instead\./);
        expect(notes[0]!.text).toContain(agent === 'claude' ? 'No conversation found with session ID' : 'no rollout found for thread id');
        expect(chat.messages.map((m) => `${m.role}:${m.text.slice(0, 12)}`)).toEqual([
          'user:first questi',
          'agent:first answer',
          'user:now do the l',
          'agent:Sideboard co',
          'agent:lexer done',
        ]);
      });

      it('seeds the retry from the history, not from the note, and sends the last message as the prompt', async () => {
        await runNextTurn(agent);

        // The seed is built from the chat before the note: the earlier messages,
        // not the note (appended first, it would take the last message's place
        // in `slice(0, -1)` and the person's message would be in the seed twice).
        const seed = spawns[1]!.cachedPrefix;
        expect(seed).toContain('first question about the parser');
        expect(seed).toContain('first answer about the parser');
        expect(seed).not.toContain('could not resume');
        expect(seed).not.toContain('now do the lexer');
        expect(spawns[1]!.prompt).toContain('now do the lexer');
        // At the second spawn the chat is as the first saw it; the note follows once that session has started.
        expect(spawns[1]!.messages.at(-1)).toBe('user:now do the lexer');
        expect(spawns[0]!.messages.at(-1)).toBe('user:now do the lexer');
      });

      it('replaces the session id, runs no third turn and queues nothing', async () => {
        const chat = await runNextTurn(agent);

        expect(chat.sessionId).toBe('fresh-1');
        expect(chat.status).toBe('idle');
        expect(chat.queue).toEqual([]);
        expect(chat.lastError ?? null).toBeNull();
        expect(spawnAgentTurn).toHaveBeenCalledTimes(2);
      });
    });
  }

  it('still says so when long telemetry lines come before the CLI’s missing-session line (Codex 0.180.0)', async () => {
    // The stderr summary keeps only its first 500 characters, so the line that names the problem is not in it.
    const telemetry = (n: number) => `2026-12-25T07:00:0${n}Z INFO codex_otel::traces: ${'span '.repeat(120)}`;
    const stderr = [telemetry(1), telemetry(2), CODEX_MISSING].join('\n');
    spawnAgentTurn
      .mockImplementationOnce(async (thread: Thread, input: { cachedPrefix?: string; prompt: string }, onEvent: OnEvent) => {
        for (const line of stderr.split('\n')) onEvent({ type: 'stderr', data: line });
        return fakeRun('', { exitCode: 1 })(thread, input, onEvent);
      })
      .mockImplementationOnce(fakeRun('', { exitCode: 0, sessionId: 'fresh-3', text: 'lexer done' }));

    const chat = await runNextTurn('codex');

    expect(spawnAgentTurn).toHaveBeenCalledTimes(2);
    const notes = chat.messages.filter((m) => isResumeNote(m.text));
    expect(notes).toHaveLength(1);
    // The note shows the CLI's own words, cut around them, not the telemetry in front.
    expect(notes[0]!.text).toContain('no rollout found for thread id');
    expect(notes[0]!.text).not.toContain('span span span span span');
    expect(chat.sessionId).toBe('fresh-3');
  });

  it('puts no note in the chat when the retry cannot start, since no new session did', async () => {
    spawnAgentTurn
      .mockImplementationOnce(fakeRun(CLAUDE_MISSING, { exitCode: 1 }))
      .mockImplementationOnce(async () => {
        throw new Error('spawn failed');
      });

    const chat = await runNextTurn('claude').catch(() => readThread(lastChatId)!);

    expect(chat.messages.filter((m) => isResumeNote(m.text))).toHaveLength(0);
  });

  it('retries only once: a second missing session leaves one note and the error', async () => {
    spawnAgentTurn.mockImplementation(fakeRun(CLAUDE_MISSING, { exitCode: 1 }));

    const chat = await runNextTurn('claude');

    expect(spawnAgentTurn).toHaveBeenCalledTimes(2);
    expect(chat.messages.filter((m) => isResumeNote(m.text))).toHaveLength(1);
    expect(chat.status).toBe('error');
  });

  it('puts no note in the chat when the resume failed for another reason', async () => {
    spawnAgentTurn.mockImplementation(fakeRun('Your credit balance is too low to access the API', { exitCode: 1 }));

    const chat = await runNextTurn('claude');

    expect(spawnAgentTurn).toHaveBeenCalledTimes(1);
    expect(chat.messages.filter((m) => isResumeNote(m.text))).toHaveLength(0);
    expect(chat.sessionId).toBe('saved');
  });

  it('puts no note in the chat when a crash is retried (the session is not what failed)', async () => {
    spawnAgentTurn
      .mockImplementationOnce(fakeRun('FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory', { exitCode: 134 }))
      .mockImplementationOnce(fakeRun('', { exitCode: 0, sessionId: 'fresh-2', text: 'lexer done' }));

    const chat = await runNextTurn('claude');

    expect(spawnAgentTurn).toHaveBeenCalledTimes(2);
    expect(chat.messages.filter((m) => isResumeNote(m.text))).toHaveLength(0);
    expect(chat.messages.at(-1)).toMatchObject({ role: 'agent', text: 'lexer done' });
    expect(chat.sessionId).toBe('fresh-2');
  });
}, 60_000);
