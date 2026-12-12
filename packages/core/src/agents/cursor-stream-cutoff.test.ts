import { describe, expect, it } from 'vitest';
import {
  CURSOR_STREAM_CUTOFF_CONTINUE_LIMIT,
  classifyCursorStreamIdle,
  createCursorStreamToolProgress,
  cursorModelDisplayName,
  formatCursorStreamIdleAfterToolsError,
  formatCursorStreamIdleError,
  isCursorIdleAfterCompletedTool,
  looksLikeCursorStreamCutOff,
  looksLikeCursorStreamFailure,
  looksLikeCursorStreamIdle,
  nextCrashContinueCount,
  noteCursorAgentEvent,
} from './cursor-stream-cutoff.js';
import {
  shouldFeedErrorBackToAgent,
  shouldRetryFailedAgentTurn,
  turnFailChatText,
} from './error-detail.js';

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
    expect(formatCursorStreamIdleAfterToolsError('grok-4.7')).toBe(
      'Cursor stopped responding after a tool call (Grok 4.7)',
    );
    expect(formatCursorStreamIdleAfterToolsError('default')).toBe(
      'Cursor stopped responding after a tool call',
    );
  });

  it('treats idle after a completed tool with no follow-up text as a stall', () => {
    const state = createCursorStreamToolProgress();
    noteCursorAgentEvent(state, { type: 'stdout', data: 'I will check git status.' });
    noteCursorAgentEvent(state, {
      type: 'tool_result',
      data: undefined,
      partial: true,
    });
    expect(isCursorIdleAfterCompletedTool(state)).toBe(false);
    noteCursorAgentEvent(state, { type: 'tool_result' });
    expect(isCursorIdleAfterCompletedTool(state)).toBe(true);
    noteCursorAgentEvent(state, { type: 'thinking', data: 'still waiting on the model' });
    expect(isCursorIdleAfterCompletedTool(state)).toBe(true);
    noteCursorAgentEvent(state, {
      type: 'stdout',
      data: 'nested subagent',
      parentId: 'call-1',
    });
    expect(isCursorIdleAfterCompletedTool(state)).toBe(true);
    noteCursorAgentEvent(state, { type: 'stdout', data: 'Here is the review.' });
    expect(isCursorIdleAfterCompletedTool(state)).toBe(false);
  });

  it('classifies where the turn was when the idle guard tripped', () => {
    const empty = createCursorStreamToolProgress();
    noteCursorAgentEvent(empty, { type: 'thinking', data: 'hmm' });
    expect(classifyCursorStreamIdle(empty)).toBe('no_reply');

    const replied = createCursorStreamToolProgress();
    noteCursorAgentEvent(replied, { type: 'stdout', data: 'All done — tests pass.' });
    expect(classifyCursorStreamIdle(replied)).toBe('after_reply');

    const running = createCursorStreamToolProgress();
    noteCursorAgentEvent(running, { type: 'stdout', data: 'Running the suite.' });
    noteCursorAgentEvent(running, { type: 'tool_use', id: 'sh1' });
    noteCursorAgentEvent(running, { type: 'tool_result', id: 'sh1', partial: true });
    expect(classifyCursorStreamIdle(running)).toBe('during_tool');
    // A nested Task child finishing does not end the parent tool.
    noteCursorAgentEvent(running, { type: 'stdout', data: 'child says hi', parentId: 'sh1' });
    expect(classifyCursorStreamIdle(running)).toBe('during_tool');

    const finished = createCursorStreamToolProgress();
    noteCursorAgentEvent(finished, { type: 'tool_use', id: 'r1' });
    noteCursorAgentEvent(finished, { type: 'tool_result', id: 'r1' });
    expect(classifyCursorStreamIdle(finished)).toBe('after_tool');
    noteCursorAgentEvent(finished, { type: 'stdout', data: 'The file looks fine.' });
    expect(classifyCursorStreamIdle(finished)).toBe('after_reply');
    // The stream and onDelta both report a tool; a late duplicate start for a
    // finished id must not turn a finished reply into a running tool.
    noteCursorAgentEvent(finished, { type: 'tool_use', id: 'r1' });
    expect(classifyCursorStreamIdle(finished)).toBe('after_reply');
    noteCursorAgentEvent(finished, { type: 'tool_use', id: 'r2' });
    expect(classifyCursorStreamIdle(finished)).toBe('during_tool');
  });

  it('fails every early idle end, and finishes an idle after the reply', () => {
    expect(formatCursorStreamIdleError('after_tool', 'grok-4.7')).toBe(
      'Cursor stopped responding after a tool call (Grok 4.7)',
    );
    expect(formatCursorStreamIdleError('during_tool')).toBe(
      'Cursor stopped responding during a tool call',
    );
    expect(formatCursorStreamIdleError('no_reply', 'auto')).toBe(
      'Cursor stopped responding before it replied',
    );
    expect(formatCursorStreamIdleError('after_reply', 'grok-4.7')).toBeNull();
  });
});

/**
 * Each early end of a Cursor turn, as the orchestrator sees it: the runner's
 * stderr summary, the agent bubble text, and whether parts were streamed.
 * Mirrors `maybeEnqueueCrashContinue` (feed back → next count) and the
 * empty-turn respawn (`shouldRetryFailedAgentTurn`).
 */
describe('a Cursor turn that ends early resumes once', () => {
  const idle = (kind: 'after_tool' | 'during_tool' | 'no_reply') =>
    `Cursor run failed: ${formatCursorStreamIdleError(kind, 'grok-4.7')}`;
  const paths: { name: string; detail: string; assistantText: string; partsCount: number }[] = [
    { name: 'idle after a tool', detail: idle('after_tool'), assistantText: 'Checking.', partsCount: 3 },
    { name: 'idle during a tool', detail: idle('during_tool'), assistantText: 'Running tests.', partsCount: 2 },
    { name: 'idle before a reply', detail: idle('no_reply'), assistantText: '', partsCount: 0 },
    {
      name: 'runner crash',
      detail: 'Cursor runner crashed in Node (uv_run)',
      assistantText: '',
      partsCount: 0,
    },
    {
      name: 'stream cutoff',
      detail: 'Cursor run failed (run-1): [unavailable] Error: premature close',
      assistantText: 'Reading the config.',
      partsCount: 4,
    },
  ];

  for (const p of paths) {
    it(`${p.name}: one resume, then parks`, () => {
      expect(looksLikeCursorStreamFailure(p.detail) || /crashed/.test(p.detail)).toBe(true);
      // The orchestrator passes the bubble text, which carries the failure.
      const chat = turnFailChatText({ exitCode: 2, assistantText: p.assistantText, detail: p.detail });
      expect(
        shouldFeedErrorBackToAgent({ detail: p.detail, assistantText: chat, partsCount: p.partsCount }),
      ).toBe(true);
      const cap = looksLikeCursorStreamCutOff(p.detail) ? CURSOR_STREAM_CUTOFF_CONTINUE_LIMIT : 1;
      // An empty turn is respawned in-turn first; for Cursor that respawn
      // takes the count to 1 itself.
      const emptyRespawn =
        !p.assistantText && p.partsCount === 0 && shouldRetryFailedAgentTurn(p.detail, { hasSession: true });
      let used = emptyRespawn ? 1 : 0;
      let resumes = emptyRespawn ? 1 : 0;
      for (let i = 0; i < 10; i++) {
        const next = nextCrashContinueCount(p.detail, used);
        if (next == null) break;
        used = next;
        resumes += 1;
      }
      expect(resumes).toBe(cap);
    });
  }

  it('does not resume an idle that came after the reply (the turn finished)', () => {
    expect(looksLikeCursorStreamIdle('Cursor stream idle after the reply — finishing the turn')).toBe(false);
  });
});
