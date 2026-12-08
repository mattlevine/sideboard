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

describe('parseHistorySince', () => {
  it('reads relative windows and ISO dates', () => {
    expect(parseHistorySince('7d', NOW)).toBe(WEEK_AGO);
    expect(parseHistorySince('36h', NOW)).toBe(NOW - 36 * 3_600_000);
    expect(parseHistorySince('2026-12-01', NOW)).toBe(Date.parse('2026-12-01'));
    expect(() => parseHistorySince('soon', NOW)).toThrow(/--since/);
  });
});
