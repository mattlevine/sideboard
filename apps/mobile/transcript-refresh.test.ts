import { describe, expect, it } from 'vitest';
import { refreshedTranscript } from './transcript';

describe('refreshedTranscript', () => {
  const messages = [
    { role: 'user' as const, text: 'plan my week' },
    { role: 'agent' as const, text: '', apps: [{ id: 'toolu_6', tool: 'mcp__claude_ai_Scholar_MCP__show_study_plan' }] },
  ];

  it('takes the new bubbles and card refs but keeps a pending question', () => {
    const questions = [{ question: 'Which course?', options: [] }];
    const next = refreshedTranscript({ questions }, 'c1', messages, 'idle');
    expect(next.questions).toBe(questions);
    expect(next.working).toBe(false);
    expect(next.bubbles.map((bubble) => bubble.apps?.[0]?.id ?? null)).toEqual([null, 'toolu_6']);
  });

  it('has no question when the chat had none cached', () => {
    expect(refreshedTranscript(undefined, 'c1', messages, 'idle').questions).toBeNull();
  });
});
