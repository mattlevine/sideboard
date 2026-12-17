import { describe, expect, it } from 'vitest';
import type { Thread, ThreadMessage } from '../types/thread.js';
import {
  digestHistorySignals,
  extractErrorText,
  formatHistorySignals,
  normalizeSignalText,
  parseHistorySince,
} from './history-signals.js';

const NOW = Date.parse('2026-12-03T12:00:00.000Z');
const WEEK_AGO = NOW - 7 * 86_400_000;

function thread(id: string, messages: ThreadMessage[], extra: Partial<Thread> = {}): Thread {
  return {
    id,
    title: `Chat ${id}`,
    userSetTitle: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z',
    messages,
    attachments: [],
    status: 'archived',
    agent: 'cursor',
    repoPath: '/Users/me/Projects/sideboard',
    ...extra,
  } as Thread;
}

function agentWithToolError(name: string, result: string, ts = '2026-12-02T10:00:00.000Z'): ThreadMessage {
  return {
    role: 'agent',
    text: '',
    ts,
    parts: [{ type: 'tool', id: 't1', name, status: 'error', result }],
  };
}

describe('normalizeSignalText', () => {
  it('collapses urls, ids, paths, parentheticals, and numbers', () => {
    expect(
      normalizeSignalText(
        'GitHub issue id must be #123, a number, or an issue URL (got https://github.com/a/b/pull/36)',
      ),
    ).toBe('GitHub issue id must be #<n>, a number, or an issue URL');
    expect(
      normalizeSignalText('Cursor run failed (run-a1860cd3-e908-426b-a524-0985b7585ac1): Connection stalled'),
    ).toBe('Cursor run failed: Connection stalled');
    expect(normalizeSignalText('Path does not exist: /Users/me/sideboard/workspaces/x/apps')).toBe(
      'Path does not exist: <path>',
    );
  });
});

describe('extractErrorText', () => {
  it('reads nested and flat JSON errors', () => {
    expect(extractErrorText('{"status":"error","error":{"message":"not found","path":""}}')).toBe('not found');
    expect(extractErrorText('{"error":"bad id"}')).toBe('bad id');
    expect(extractErrorText('{"error":true,"lastError":"No pull request linked."}')).toBe(
      'No pull request linked.',
    );
    expect(extractErrorText('Connection closed')).toBe('Connection closed');
  });
});

describe('digestHistorySignals', () => {
  it('groups the same Sideboard tool error across chats and ranks it first', () => {
    const issueErr = (url: string) =>
      `{"error":"GitHub issue id must be #123, a number, or an issue URL (got ${url})"}`;
    const digest = digestHistorySignals({
      sinceMs: WEEK_AGO,
      untilMs: NOW,
      threads: [
        thread('a', [agentWithToolError('mcp__sideboard__github_get_issue', issueErr('https://x/pull/1'))]),
        thread('b', [agentWithToolError('mcp__sideboard__github_get_issue', issueErr('https://x/pull/2'))]),
        thread('c', [
          agentWithToolError('edit', '{"status":"error","error":{"message":"The string to replace was not found."}}'),
        ]),
      ],
    });
    expect(digest.signals[0]).toMatchObject({
      kind: 'tool-error',
      owner: 'sideboard',
      count: 2,
      chats: 2,
      label: 'mcp__sideboard__github_get_issue: GitHub issue id must be #<n>, a number, or an issue URL',
    });
    expect(digest.signals[0]!.samples.map((s) => s.chatId)).toEqual(['a', 'b']);
    expect(digest.signals[0]!.samples[0]!.repo).toBe('sideboard');
    expect(digest.signals[1]).toMatchObject({ owner: 'agent', chats: 1 });
    expect(digest.scanned.chats).toBe(3);
  });

  it('reads crash-recover notes and skips detached-job keep-alives', () => {
    const recover = (detail: string): ThreadMessage => ({
      role: 'user',
      origin: 'continue',
      ts: '2026-12-02T10:00:00.000Z',
      text: `The previous agent process ended before it finished. Error:\nCursor run failed: ${detail}`,
    });
    const digest = digestHistorySignals({
      sinceMs: WEEK_AGO,
      untilMs: NOW,
      threads: [
        thread('a', [recover('Cursor stopped responding after a tool call (Grok 4.7) — retry the turn')]),
        thread('b', [recover('Cursor stopped responding after a tool call — retry the turn')]),
        thread('c', [
          {
            role: 'user',
            origin: 'continue',
            ts: '2026-12-02T10:00:00.000Z',
            text: 'Detached job still running: acp. Loop wait_for_job.',
          },
        ]),
      ],
    });
    expect(digest.signals).toHaveLength(1);
    expect(digest.signals[0]).toMatchObject({ kind: 'crash-recover', owner: 'sideboard', chats: 2 });
  });

  it('flags a person pushing back only right after an agent turn', () => {
    const digest = digestHistorySignals({
      sinceMs: WEEK_AGO,
      untilMs: NOW,
      threads: [
        thread('a', [
          { role: 'user', text: "don't do that yet", ts: '2026-12-02T09:00:00.000Z' },
          { role: 'agent', text: 'Done.', ts: '2026-12-02T09:01:00.000Z' },
          { role: 'user', text: 'why did you add that to the skill?', ts: '2026-12-02T09:02:00.000Z' },
          { role: 'user', text: 'thanks, looks good', ts: '2026-12-02T09:03:00.000Z' },
        ]),
      ],
    });
    expect(digest.signals).toHaveLength(1);
    expect(digest.signals[0]).toMatchObject({ kind: 'correction', owner: 'person', count: 1 });
    expect(digest.signals[0]!.samples[0]!.excerpt).toBe('why did you add that to the skill?');
  });

  it('respects the window and counts failed chats, quota, checks, and run scripts', () => {
    const digest = digestHistorySignals({
      sinceMs: WEEK_AGO,
      untilMs: NOW,
      threads: [
        thread('old', [agentWithToolError('mcp__sideboard__get_chat', 'boom', '2026-11-01T00:00:00.000Z')], {
          updatedAt: '2026-11-01T00:00:00.000Z',
        }),
        thread('failed', [], { status: 'error', lastError: 'spawn claude ENOENT' }),
        thread('quota', [], { quotaResumeAt: '2026-12-02T15:00:00.000Z' }),
        thread('ci', [], { prChecksFailed: true, prUrl: 'https://github.com/a/b/pull/9' }),
      ],
      runLogs: [
        { key: 'wt-1-run-dev', mtimeMs: NOW - 1000, scriptName: 'dev', exitCode: 1, output: 'ok\nError: EADDRINUSE :5173\n' },
        { key: 'wt-2-run-dev', mtimeMs: NOW - 1000, scriptName: 'dev', exitCode: 143, output: 'stopped' },
        { key: 'wt-3-run-dev', mtimeMs: WEEK_AGO - 1000, scriptName: 'dev', exitCode: 1, output: 'Error: old' },
      ],
    });
    const kinds = digest.signals.map((s) => s.kind).sort();
    expect(kinds).toEqual(['checks-failed', 'failed-chat', 'quota', 'run-script']);
    expect(digest.signals.find((s) => s.kind === 'run-script')!.label).toBe(
      'Run script "dev" exited 1: Error: EADDRINUSE :<n>',
    );
    expect(digest.scanned).toEqual({ chats: 3, messages: 0, runLogs: 2 });
  });

  it('formats a readable report and an empty window', () => {
    const empty = digestHistorySignals({ sinceMs: WEEK_AGO, untilMs: NOW, threads: [] });
    expect(formatHistorySignals(empty)).toContain('No recurring friction');
    const one = digestHistorySignals({
      sinceMs: WEEK_AGO,
      untilMs: NOW,
      threads: [thread('abcdef123', [agentWithToolError('mcp__sideboard__list_prs', 'Required at repoPath')])],
    });
    const text = formatHistorySignals(one);
    expect(text).toContain('1. [sideboard] mcp__sideboard__list_prs: Required at repoPath — 1× in 1 chat');
    expect(text).toContain('Chat abcdef123 (sideboard abcdef12)');
  });
});

describe('interrupted tool calls', () => {
  const failed = agentWithToolError;
  const person = (ts = '2026-12-02T10:00:01.000Z'): ThreadMessage => ({ role: 'user', text: 'actually, do X', ts });
  const digest = (threads: Thread[]) => digestHistorySignals({ sinceMs: WEEK_AGO, untilMs: NOW, threads });
  const closedLabel = 'mcp__sideboard__wait_for_turn: Connection closed';

  it('skips a Sideboard MCP call cut off when a person sends a message mid-turn', () => {
    const d = digest([
      thread('a', [failed('mcp__sideboard__wait_for_turn', 'Connection closed'), person()]),
      // Parallel calls Stop cut off finish with no result; the turn still ended at the error.
      thread('b', [
        {
          role: 'agent',
          text: '',
          ts: '2026-12-02T10:00:00.000Z',
          parts: [
            { type: 'tool', id: 't1', name: 'mcp__sideboard__wait_for_turn', status: 'error', result: 'MCP error -32000: Connection closed' },
            { type: 'tool', id: 't2', name: 'mcp__sideboard__wait_for_turn', status: 'done' },
          ],
        },
        person('2026-12-02T10:00:00.250Z'),
      ]),
    ]);
    expect(d.signals).toEqual([]);
    expect(d.interrupts).toBe(2);
  });

  it('skips the marker each agent leaves on Stop, wherever it lands', () => {
    const d = digest([
      thread('claude', [failed('Bash', '[Request interrupted by user for tool use]')], { agent: 'claude' }),
      thread('perm', [
        failed('Bash', 'Tool permission request failed: AbortError: Tool permission stream closed before response received'),
        person(),
      ]),
      thread('opencode', [failed('bash', 'Tool execution aborted')], { agent: 'opencode' }),
      thread('codex', [failed('shell', 'aborted')], { agent: 'codex' }),
    ]);
    expect(d.signals).toEqual([]);
    expect(d.interrupts).toBe(4);
  });

  it('still counts a connection error the person did not cause', () => {
    const d = digest([
      // The turn went on after the error.
      thread('a', [
        {
          role: 'agent',
          text: '',
          ts: '2026-12-02T10:00:00.000Z',
          parts: [
            { type: 'tool', id: 't1', name: 'mcp__sideboard__wait_for_turn', status: 'error', result: 'Connection closed' },
            { type: 'text', text: 'The Sideboard server dropped; retrying.' },
          ],
        },
        person(),
      ]),
      // The agent process died and the host queued a recover, not a person.
      thread('b', [
        failed('mcp__sideboard__wait_for_turn', 'Connection closed'),
        { role: 'user', origin: 'continue', text: 'The previous agent process ended before it finished.', ts: '2026-12-02T10:00:02.000Z' },
      ]),
      // Nobody spoke next.
      thread('c', [failed('mcp__sideboard__wait_for_turn', 'Connection closed')]),
    ]);
    expect(d.signals.find((s) => s.kind === 'tool-error')).toMatchObject({
      owner: 'sideboard',
      label: closedLabel,
      count: 3,
      chats: 3,
    });
    expect(d.interrupts).toBe(0);
  });

  it('counts a call cut off by a Sideboard restart: the person wrote well after the turn', () => {
    // A restart leaves the same `Connection closed`, but the person can only write
    // once the app is back, long after the cut-off turn was saved.
    const d = digest([
      thread('a', [failed('mcp__sideboard__wait_for_turn', 'Connection closed'), person('2026-12-02T10:00:45.000Z')]),
    ]);
    expect(d.signals[0]).toMatchObject({ kind: 'tool-error', owner: 'sideboard', label: closedLabel, count: 1 });
    expect(d.interrupts).toBe(0);
  });

  it('still counts a real tool error followed by a person', () => {
    const d = digest([
      thread('a', [failed('mcp__sideboard__create_workspace', '{"error":"Workspace cap reached"}'), person()]),
    ]);
    expect(d.signals[0]).toMatchObject({ kind: 'tool-error', owner: 'sideboard', count: 1 });
    expect(d.interrupts).toBe(0);
  });

  it('reports skipped interrupts in the text report', () => {
    const d = digest([thread('a', [failed('Bash', '[Request interrupted by user]')])]);
    expect(formatHistorySignals(d)).toContain('Skipped 1 tool call a person interrupted');
  });
});

describe('deliberate stops', () => {
  const failed = agentWithToolError;
  const digest = (threads: Thread[]) => digestHistorySignals({ sinceMs: WEEK_AGO, untilMs: NOW, threads });
  const reason = "Paused for the night at the person's request; resume tomorrow with the client-journal id fix on #603.";
  const cutOff =
    'The tool call was interrupted before a result was received. It may or may not have completed on the server — verify before assuming it succeeded, and retry if needed.';
  // Two parallel waits the stop cut off, saved as the stopped turn unwound.
  const stoppedTurn = (ts = '2026-12-02T10:00:03.000Z'): ThreadMessage => ({
    role: 'agent',
    text: 'Waiting on CI.',
    ts,
    parts: [
      { type: 'tool', id: 't1', name: 'mcp__sideboard_rpc__wait_for_job', status: 'error', result: cutOff },
      { type: 'tool', id: 't2', name: 'mcp__sideboard_rpc__wait_for_job', status: 'error', result: cutOff },
    ],
  });
  const stopped = (kind: 'stop' | 'crash', note: string, messages: ThreadMessage[]) =>
    thread(kind, messages, {
      status: 'stopped',
      agent: 'claude',
      lastError: note,
      stop: { kind, reason: note, at: '2026-12-02T10:00:01.000Z' },
      updatedAt: '2026-12-02T10:00:03.000Z',
    });

  it('does not count a stop_chat with a reason as a failed chat, nor the calls it cut off as errors', () => {
    const d = digest([stopped('stop', reason, [stoppedTurn()])]);
    expect(d.signals).toEqual([]);
    expect(d.stops).toBe(1);
    expect(d.interrupts).toBe(2);
    expect(formatHistorySignals(d)).toContain('Skipped 1 chat stopped on purpose');
  });

  it('after archive, skips the stop but still counts the turn errors it can no longer place', () => {
    // Archive drops the record and its time, keeping only the reason, so a cut-off call
    // there may predate the stop. Here a restart cut the turn off an hour before a
    // stop_chat with a reason, then the chat was archived.
    const d = digest([
      thread('archived', [failed('mcp__sideboard__wait_for_turn', 'Connection closed', '2026-12-02T09:00:00.000Z')], {
        agent: 'claude',
        lastError: reason,
        stop: null,
        updatedAt: '2026-12-02T11:00:00.000Z',
      }),
    ]);
    expect(d.signals).toHaveLength(1);
    expect(d.signals[0]).toMatchObject({
      kind: 'tool-error',
      owner: 'sideboard',
      label: 'mcp__sideboard__wait_for_turn: Connection closed',
      count: 1,
    });
    expect(d.stops).toBe(1);
    expect(d.interrupts).toBe(0);
  });

  it('still counts a crash stop and the calls it cut off', () => {
    const d = digest([stopped('crash', 'Process died (exit 137)', [stoppedTurn()])]);
    expect(d.signals.find((s) => s.kind === 'failed-chat')).toMatchObject({
      owner: 'sideboard',
      label: 'claude chat failed: Process died',
    });
    expect(d.signals.find((s) => s.kind === 'tool-error')).toMatchObject({ owner: 'sideboard', count: 2 });
    expect(d.stops).toBe(0);
    expect(d.interrupts).toBe(0);
  });

  it('still counts a real error in the stopped turn, and a cut-off turn saved before the stop', () => {
    const real: ThreadMessage = {
      role: 'agent',
      text: '',
      ts: '2026-12-02T10:00:03.000Z',
      parts: [{ type: 'tool', id: 't1', name: 'mcp__sideboard__create_workspace', status: 'error', result: '{"error":"Workspace cap reached"}' }],
    };
    const d = digest([
      stopped('stop', reason, [real]),
      // A restart cut this turn off an hour before someone stopped the idle chat.
      thread('earlier', [stoppedTurn('2026-12-02T09:00:00.000Z')], {
        status: 'stopped',
        agent: 'claude',
        lastError: 'Stopped by the user',
        stop: { kind: 'stop', reason: 'Stopped by the user', at: '2026-12-02T10:00:01.000Z' },
      }),
    ]);
    expect(d.signals.map((s) => s.label).sort()).toEqual([
      'mcp__sideboard__create_workspace: Workspace cap reached',
      `mcp__sideboard_rpc__wait_for_job: ${normalizeSignalText(cutOff)}`,
    ]);
    expect(d.stops).toBe(2);
    expect(d.interrupts).toBe(0);
  });
});

describe('parseHistorySince', () => {
  it('reads relative windows and ISO dates', () => {
    expect(parseHistorySince('7d', NOW)).toBe(WEEK_AGO);
    expect(parseHistorySince('36h', NOW)).toBe(NOW - 36 * 3_600_000);
    expect(parseHistorySince('2026-12-01', NOW)).toBe(Date.parse('2026-12-01'));
    expect(() => parseHistorySince('soon', NOW)).toThrow(/--since/);
  });
});
