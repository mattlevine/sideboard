import { describe, expect, it } from 'vitest';
import { looksLikeInvalidAgentSession } from '../agents/error-detail.js';
import type { TurnCommand } from '../agents/types.js';
import type { ThreadMessage } from '../types/thread.js';
import { isResumeNote } from '../threads/injected-notices.js';
import { resumeFailure, resumeNoteMessage, resumeNoteText, runWithResumeFallback, sessionIdFromOutput, type TurnRun, type TurnRunner } from './resume-fallback.js';

// What the installed CLIs printed (Claude Code 2.1.347 and 2.1.358, Codex 0.177.4 and 0.180.0) for an id they do not have.
const CLAUDE_FAILED: TurnRun = {
  exitCode: 1,
  stdout:
    '{"type":"result","subtype":"error_during_execution","is_error":true,"num_turns":0,"session_id":"11111111-2222-3333-4444-555555555555","errors":["No conversation found with session ID: 11111111-2222-3333-4444-555555555555"],"startup_failure_reason":"resume_target_not_found"}\n',
  stderr: 'No conversation found with session ID: 11111111-2222-3333-4444-555555555555\n',
};
const CODEX_FAILED: TurnRun = {
  exitCode: 1,
  stdout: '',
  stderr:
    'Reading additional input from stdin. Close stdin to start the turn.\nError: thread/resume: thread/resume failed: no rollout found for thread id 11111111-2222-3333-4444-555555555555 (code -32600)\n',
};
const CLAUDE_OK = (id: string): TurnRun => ({
  exitCode: 0,
  stdout: `{"type":"system","subtype":"init","session_id":"${id}"}\n{"type":"assistant","message":{}}\n{"type":"result","is_error":false,"result":"hi","session_id":"${id}"}\n`,
  stderr: '',
});
const CODEX_OK = (id: string): TurnRun => ({
  exitCode: 0,
  stdout: `{"type":"thread.started","thread_id":"${id}"}\n{"type":"turn.started"}\n{"type":"item.completed","item":{"type":"agent_message","text":"hi"}}\n`,
  stderr: '',
});

describe('resumeFailure', () => {
  it('knows Claude\'s message for a session it does not have', () => {
    expect(resumeFailure('claude', CLAUDE_FAILED)).toBe('No conversation found with session ID: 11111111-2222-3333-4444-555555555555');
  });

  it('knows Claude\'s message when only stdout has it', () => {
    expect(resumeFailure('claude', { ...CLAUDE_FAILED, stderr: '' })).toMatch(/No conversation found/);
  });

  it('knows Codex\'s message, and drops its "Error:" label', () => {
    expect(resumeFailure('codex', CODEX_FAILED)).toBe('thread/resume: thread/resume failed: no rollout found for thread id 11111111-2222-3333-4444-555555555555 (code -32600)');
  });

  it('agrees with the Mac orchestrator\'s own check for a stale session (agents/error-detail.ts), so both retry the same failures', () => {
    expect(looksLikeInvalidAgentSession(resumeFailure('claude', CLAUDE_FAILED)!)).toBe(true);
    expect(looksLikeInvalidAgentSession(resumeFailure('codex', CODEX_FAILED)!)).toBe(true);
  });

  it('is not a failed resume when the turn succeeded', () => {
    expect(resumeFailure('claude', CLAUDE_OK('x'))).toBeNull();
    expect(resumeFailure('codex', CODEX_OK('x'))).toBeNull();
  });

  it('is not a failed resume when the model had already said or done something, whatever the message', () => {
    const late = { exitCode: 1, stdout: `${CLAUDE_OK('x').stdout}`, stderr: 'No conversation found with session ID: a subagent\'s' };
    expect(resumeFailure('claude', late)).toBeNull();
    const codexLate = { exitCode: 1, stdout: '{"type":"turn.started"}\n', stderr: 'no rollout found for thread id x' };
    expect(resumeFailure('codex', codexLate)).toBeNull();
  });

  it('is not a failed resume for other failures: quota, auth, a crash with no message', () => {
    expect(resumeFailure('claude', { exitCode: 1, stdout: '', stderr: 'Credit balance is too low' })).toBeNull();
    expect(resumeFailure('codex', { exitCode: 1, stdout: '', stderr: 'Error: 401 Unauthorized' })).toBeNull();
    expect(resumeFailure('codex', { exitCode: 137, stdout: '', stderr: '' })).toBeNull();
  });

  it('needs a nonzero exit', () => {
    expect(resumeFailure('claude', { ...CLAUDE_FAILED, exitCode: 0 })).toBeNull();
  });
});

describe('sessionIdFromOutput', () => {
  it('reads Claude\'s from the init event and Codex\'s from thread.started', () => {
    expect(sessionIdFromOutput('claude', CLAUDE_OK('aaaa').stdout)).toBe('aaaa');
    expect(sessionIdFromOutput('codex', CODEX_OK('bbbb').stdout)).toBe('bbbb');
    expect(sessionIdFromOutput('codex', 'not json\n')).toBeNull();
    expect(sessionIdFromOutput('claude', '')).toBeNull();
  });
});

describe('runWithResumeFallback', () => {
  const history: ThreadMessage[] = [
    { role: 'user', text: 'Remember: the secret word is pelican.', ts: '2026-12-24T10:00:00.000Z' },
    { role: 'agent', text: 'OK', ts: '2026-12-24T10:00:01.000Z' },
  ];
  const turn = (sessionId: string | null, seed: string | null): TurnCommand => ({ file: 'cli', args: [String(sessionId), String(Boolean(seed))], cwd: '/w' });

  function setup(runs: TurnRun[]) {
    const seen: TurnCommand[] = [];
    const launches: Array<{ sessionId: string | null; seed: string | null }> = [];
    const runner: TurnRunner = async (cmd) => {
      seen.push(cmd);
      return runs[seen.length - 1]!;
    };
    const buildTurn = (launch: { sessionId: string | null; seed: string | null }) => {
      launches.push(launch);
      return turn(launch.sessionId, launch.seed);
    };
    return { seen, launches, runner, buildTurn };
  }

  it('runs the resume once when it works, and says nothing', async () => {
    const t = setup([CLAUDE_OK('sess-1')]);
    const r = await runWithResumeFallback({ harness: 'claude', sessionId: 'sess-1', history, buildTurn: t.buildTurn, runner: t.runner });
    expect(t.launches).toEqual([{ sessionId: 'sess-1', seed: null }]);
    expect(r).toMatchObject({ resumed: true, sessionId: 'sess-1', note: null });
  });

  it('retries once as a new session seeded from the chat when the CLI has no such session, and returns a note', async () => {
    const t = setup([CODEX_FAILED, CODEX_OK('fresh-1')]);
    const r = await runWithResumeFallback({ harness: 'codex', sessionId: '11111111-2222-3333-4444-555555555555', history, buildTurn: t.buildTurn, runner: t.runner });
    expect(t.launches).toHaveLength(2);
    expect(t.launches[0]).toEqual({ sessionId: '11111111-2222-3333-4444-555555555555', seed: null });
    expect(t.launches[1]!.sessionId).toBeNull();
    expect(t.launches[1]!.seed).toContain('the secret word is pelican');
    expect(r).toMatchObject({ resumed: false, sessionId: 'fresh-1' });
    expect(r.note).toMatch(/could not resume.*no rollout found.*new session from the chat/s);
  });

  it('retries only once: a second failure is returned as it is', async () => {
    const t = setup([CLAUDE_FAILED, CLAUDE_FAILED, CLAUDE_OK('never')]);
    const r = await runWithResumeFallback({ harness: 'claude', sessionId: 'gone', history, buildTurn: t.buildTurn, runner: t.runner });
    expect(t.seen).toHaveLength(2);
    expect(r.run).toBe(CLAUDE_FAILED);
    expect(r.note).not.toBeNull();
  });

  it('does not retry a failure that is not a missing session', async () => {
    const quota = { exitCode: 1, stdout: '', stderr: 'usage limit reached' };
    const t = setup([quota]);
    const r = await runWithResumeFallback({ harness: 'claude', sessionId: 'sess', history, buildTurn: t.buildTurn, runner: t.runner });
    expect(t.seen).toHaveLength(1);
    expect(r).toMatchObject({ run: quota, resumed: true, note: null });
  });

  it('a turn with no session to resume is run once, as the caller built it', async () => {
    const t = setup([CODEX_OK('new-1')]);
    const r = await runWithResumeFallback({ harness: 'codex', sessionId: null, history, buildTurn: t.buildTurn, runner: t.runner });
    expect(t.launches).toEqual([{ sessionId: null, seed: null }]);
    expect(r).toMatchObject({ resumed: false, sessionId: 'new-1', note: null });
  });
});

describe('resumeNoteMessage', () => {
  it('is an agent message in the chat, as Sideboard\'s other notes are', () => {
    expect(resumeNoteMessage('note', new Date('2026-12-24T10:00:00Z'))).toEqual({ role: 'agent', text: 'note', ts: '2026-12-24T10:00:00.000Z' });
  });

  it('is recognised as Sideboard\'s own note, and a reply that merely mentions it is not', () => {
    expect(isResumeNote(resumeNoteText('No conversation found with session ID: x'))).toBe(true);
    expect(isResumeNote(resumeNoteMessage(resumeNoteText('x')).text)).toBe(true);
    expect(isResumeNote("I found that Sideboard could not resume this chat's earlier session (see above)")).toBe(false);
  });
});
