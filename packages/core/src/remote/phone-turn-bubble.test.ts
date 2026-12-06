import { describe, expect, it } from 'vitest';
import {
  applyPhoneTurn,
  autoLoadImageBubbles,
  finishAgent,
  phoneAskIsLive,
  phoneTurnPatch,
  toolImageAutoLoads,
} from '../../../../apps/mobile/transcript.ts';

const app = { id: 'toolu_1', tool: 'mcp__dice__roll' };

describe('finishAgent', () => {
  it('keeps an MCP app when the finished turn has no text', () => {
    const streaming = [{ id: 'live', role: 'agent' as const, text: '', streaming: true }];
    expect(finishAgent(streaming, '', [app])).toEqual([
      { id: 'live', role: 'agent', text: '', streaming: false, apps: [app] },
    ]);
    expect(finishAgent([], '  ', [app])).toEqual([{ id: 'app-0', role: 'agent', text: '', apps: [app] }]);
  });

  it('keeps the turn screenshots under the finished reply', () => {
    const images = ['.context/cli/shot.png'];
    const streaming = [{ id: 'live', role: 'agent' as const, text: 'Looks right.', streaming: true }];
    expect(finishAgent(streaming, 'Looks right.', undefined, images)).toEqual([
      { id: 'live', role: 'agent', text: 'Looks right.', streaming: false, images },
    ]);
    expect(finishAgent([], '', undefined, images)).toEqual([
      { id: 'app-0', role: 'agent', text: '', images },
    ]);
    expect(
      applyPhoneTurn(
        { bubbles: [], questions: null, working: true },
        { op: 'assistant', text: 'Done.', images },
      ).bubbles[0]?.images,
    ).toEqual(images);
  });
});

describe('phone ask refresh', () => {
  it('does not clear the transcript or the sidebar snippet for an empty ask', () => {
    const bubbles = [{ id: 'live', role: 'agent' as const, text: 'still here', streaming: true }];
    const questions = [{ question: 'Which API?', options: [{ label: 'REST' }] }];
    expect(phoneTurnPatch('ask', '')).toEqual({ refreshQuestionsOnly: true });
    expect(phoneTurnPatch('ask', '', { live: true })).toEqual({
      refreshQuestionsOnly: false,
      status: 'idle',
    });
    expect(
      applyPhoneTurn(
        { bubbles, questions: null, working: true, activity: 'thinking' },
        { op: 'ask', text: '', questions },
      ),
    ).toEqual({
      bubbles: [{ id: 'live', role: 'agent', text: 'still here', streaming: false }],
      questions,
      working: false,
      activity: '',
    });
  });

  it('still records a real assistant reply', () => {
    expect(phoneTurnPatch('assistant', 'Done.')).toEqual({
      refreshQuestionsOnly: false,
      status: 'idle',
      preview: 'Done.',
    });
    expect(phoneTurnPatch('assistant', '   ')).toEqual({ refreshQuestionsOnly: false, status: 'idle' });
    expect(phoneAskIsLive({ working: true })).toBe(true);
    expect(phoneAskIsLive({ bubbles: [{ streaming: true }] })).toBe(true);
    expect(phoneAskIsLive({ status: 'running' })).toBe(true);
    expect(phoneAskIsLive({ status: 'stopped' })).toBe(false);
  });
});

describe('autoLoadImageBubbles', () => {
  it('loads only the newest turns that have screenshots', () => {
    const bubble = (id: string, images?: string[]) => ({ id, role: 'agent' as const, text: id, ...(images ? { images } : {}) });
    const bubbles = [bubble('a', ['1.png']), bubble('b', ['2.png']), bubble('c'), bubble('d', ['3.png'])];
    expect([...autoLoadImageBubbles(bubbles)]).toEqual(['d', 'b']);
    expect(autoLoadImageBubbles([]).size).toBe(0);
  });
});

describe('toolImageAutoLoads', () => {
  it('loads only the last image of a turn on its own', () => {
    const paths = ['1.png', '2.png', '3.png'];
    expect(paths.filter((path) => toolImageAutoLoads(paths, path))).toEqual(['3.png']);
    expect(toolImageAutoLoads([], '1.png')).toBe(false);
  });
});
