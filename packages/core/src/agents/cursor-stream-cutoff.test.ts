import { describe, expect, it } from 'vitest';
import {
  CURSOR_STREAM_CUTOFF_CONTINUE_LIMIT,
  classifyCursorStreamIdle,
  crashContinueCountAfterRespawn,
  createCursorStreamToolProgress,
  cursorModelDisplayName,
  formatCursorStreamIdleError,
  looksLikeCursorStreamCutOff,
  looksLikeCursorStreamFailure,
  looksLikeCursorStreamIdle,
  nextCrashContinueCount,
  noteCursorAgentEvent,
  type CursorStreamIdleKind,
} from './cursor-stream-cutoff.js';
import {
  shouldFeedErrorBackToAgent,
  shouldRetryFailedAgentTurn,
  turnFailChatText,
} from './error-detail.js';

type Event = Parameters<typeof noteCursorAgentEvent>[1];

function classify(events: Event[]): CursorStreamIdleKind {
  const state = createCursorStreamToolProgress();
  for (const event of events) noteCursorAgentEvent(state, event);
  return classifyCursorStreamIdle(state);
}

describe('cursor-stream-cutoff', () => {
  it('does not treat idle-after-tools as an HTTP/2 cutoff', () => {
    const detail = 'Cursor run failed: Cursor stopped responding after a tool call (Grok 4.7)';
    expect(looksLikeCursorStreamIdle(detail)).toBe(true);
    expect(looksLikeCursorStreamFailure(detail)).toBe(true);
    expect(looksLikeCursorStreamCutOff(detail)).toBe(false);
    expect(nextCrashContinueCount(detail, 0)).toBe(1);
    expect(nextCrashContinueCount(detail, 1)).toBeNull();
    expect(nextCrashContinueCount('Premature close', 0)).toBe(1);
    expect(nextCrashContinueCount('Premature close', CURSOR_STREAM_CUTOFF_CONTINUE_LIMIT - 1)).toBe(
      CURSOR_STREAM_CUTOFF_CONTINUE_LIMIT,
    );
  });

  it('labels Grok catalog ids and omits Auto', () => {
    expect(cursorModelDisplayName('grok-4.7')).toBe('Grok 4.7');
    expect(cursorModelDisplayName('auto')).toBe('');
  });

  it('fails every early idle end, and finishes an idle after the reply', () => {
    expect(formatCursorStreamIdleError('after_tool', 'grok-4.7')).toBe(
      'Cursor stopped responding after a tool call (Grok 4.7)',
    );
    expect(formatCursorStreamIdleError('after_tool', 'default')).toBe(
      'Cursor stopped responding after a tool call',
    );
    expect(formatCursorStreamIdleError('during_tool')).toBe(
      'Cursor stopped responding during a tool call',
    );
    expect(formatCursorStreamIdleError('no_reply', 'auto')).toBe(
      'Cursor stopped responding before it replied',
    );
    expect(formatCursorStreamIdleError('after_reply', 'grok-4.7')).toBeNull();
    for (const kind of ['after_tool', 'during_tool', 'no_reply'] as const) {
      expect(looksLikeCursorStreamIdle(`Cursor run failed: ${formatCursorStreamIdleError(kind)}`)).toBe(true);
    }
  });

  const reply = (data: string): Event => ({ type: 'stdout', data });
  it.each<[string, Event[], CursorStreamIdleKind]>([
    ['only thinking', [{ type: 'thinking', data: 'hmm' }], 'no_reply'],
    ['a reply', [reply('All done — tests pass.')], 'after_reply'],
    [
      'a tool still running',
      [reply('Running the suite.'), { type: 'tool_use', id: 'sh1' }, { type: 'tool_result', id: 'sh1', partial: true }],
      'during_tool',
    ],
    [
      'a tool running while its nested Task child talks',
      [{ type: 'tool_use', id: 'sh1' }, { type: 'stdout', data: 'child says hi', parentId: 'sh1' }],
      'during_tool',
    ],
    ['a finished tool, no reply', [{ type: 'tool_use', id: 'r1' }, { type: 'tool_result', id: 'r1' }], 'after_tool'],
    [
      'a finished tool, then only thinking and nested output',
      [
        reply('I will check git status.'),
        { type: 'tool_result' },
        { type: 'thinking', data: 'still waiting on the model' },
        { type: 'stdout', data: 'nested subagent', parentId: 'call-1' },
      ],
      'after_tool',
    ],
    [
      'a finished tool, then a reply',
      [{ type: 'tool_use', id: 'r1' }, { type: 'tool_result', id: 'r1' }, reply('The file looks fine.')],
      'after_reply',
    ],
    [
      // The stream and onDelta both report a tool; a late duplicate start for
      // a finished id must not turn a finished reply into a running tool.
      'a late duplicate start for a finished tool',
      [{ type: 'tool_use', id: 'r1' }, { type: 'tool_result', id: 'r1' }, reply('Done.'), { type: 'tool_use', id: 'r1' }],
      'after_reply',
    ],
    [
      'a second tool still running after the first finished',
      [{ type: 'tool_use', id: 'r1' }, { type: 'tool_result', id: 'r1' }, { type: 'tool_use', id: 'r2' }],
      'during_tool',
    ],
    [
      'a new tool after the reply',
      [{ type: 'tool_use', id: 'r1' }, { type: 'tool_result', id: 'r1' }, reply('Next.'), { type: 'tool_use', id: 'r2' }],
      'during_tool',
    ],
  ])('classifies an idle trip after %s', (_name, events, kind) => {
    expect(classify(events)).toBe(kind);
  });
});

/**
 * Each early end of a Cursor turn, as the orchestrator sees it: the runner's
 * stderr summary, the agent bubble text, and whether parts were streamed.
 */
describe('a Cursor turn that ends early resumes once', () => {
  const idle = (kind: 'after_tool' | 'during_tool' | 'no_reply') =>
    `Cursor run failed: ${formatCursorStreamIdleError(kind, 'grok-4.7')}`;
  it.each([
    { name: 'idle after a tool', detail: idle('after_tool'), assistantText: 'Checking.', partsCount: 3, resumes: 1 },
    { name: 'idle during a tool', detail: idle('during_tool'), assistantText: 'Running tests.', partsCount: 2, resumes: 1 },
    { name: 'idle before a reply', detail: idle('no_reply'), assistantText: '', partsCount: 0, resumes: 1 },
    { name: 'runner crash', detail: 'Cursor runner crashed in Node (uv_run)', assistantText: '', partsCount: 0, resumes: 1 },
    {
      name: 'stream cutoff',
      detail: 'Cursor run failed (run-1): [unavailable] Error: premature close',
      assistantText: 'Reading the config.',
      partsCount: 4,
      resumes: CURSOR_STREAM_CUTOFF_CONTINUE_LIMIT,
    },
  ])('$name: $resumes resume(s), then parks', ({ detail, assistantText, partsCount, resumes }) => {
    // The orchestrator passes the bubble text, which carries the failure.
    const chat = turnFailChatText({ exitCode: 2, assistantText, detail });
    expect(shouldFeedErrorBackToAgent({ detail, assistantText: chat, partsCount })).toBe(true);
    // An empty turn is respawned in-turn first; that respawn uses a resume.
    const empty = !assistantText && partsCount === 0;
    expect(shouldRetryFailedAgentTurn(detail, { hasSession: true })).toBe(true);
    let used = empty ? crashContinueCountAfterRespawn('cursor', 0)! : 0;
    while (used < resumes) {
      expect(nextCrashContinueCount(detail, used)).toBe(used + 1);
      used += 1;
    }
    expect(nextCrashContinueCount(detail, used)).toBeNull();
  });

  it('counts a Cursor respawn as a resume, and leaves other agents alone', () => {
    expect(crashContinueCountAfterRespawn('cursor', 0)).toBe(1);
    expect(crashContinueCountAfterRespawn('cursor', 2)).toBe(3);
    expect(crashContinueCountAfterRespawn('claude', 0)).toBeNull();
    expect(crashContinueCountAfterRespawn('codex', 1)).toBeNull();
  });

  it('does not resume an idle that came after the reply (the turn finished)', () => {
    expect(looksLikeCursorStreamIdle('Cursor stream idle after the reply — finishing the turn')).toBe(false);
  });
});
