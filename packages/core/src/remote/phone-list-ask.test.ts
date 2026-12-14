import { describe, expect, it } from 'vitest';
import { phoneAskQuestions, phoneListAsk } from './phone-list-ask.js';

describe('phoneListAsk', () => {
  it('sends the open-chat ask its trimmed header', () => {
    expect(phoneAskQuestions([{ question: 'Q', header: ' Pick ', options: [{ label: 'A', description: 'd' }] }])).toEqual([
      { question: 'Q', header: 'Pick', options: [{ label: 'A', description: 'd' }] },
    ]);
    expect(phoneAskQuestions([{ question: 'Q', options: [{ label: 'A' }] }])).toEqual([{ question: 'Q', options: [{ label: 'A' }] }]);
  });

  it('keeps the header and the options, with descriptions only when set', () => {
    const ask = phoneListAsk([
      { question: 'Q', header: ' Pick ', options: [{ label: 'A' }, { label: 'B', description: 'the other one' }] },
      { question: 'R', options: [{ label: 'C' }] },
    ]);
    expect(ask).toEqual({
      questions: [
        { question: 'Q', header: 'Pick', options: [{ label: 'A' }, { label: 'B', description: 'the other one' }] },
        { question: 'R', options: [{ label: 'C' }] },
      ],
    });
  });

  it('a former Post to X ask is a plain choice now', () => {
    const ask = phoneListAsk([{ question: 'Ship it', header: 'Post to X', options: [{ label: 'Post' }, { label: "Don't post" }] }]);
    expect(ask).not.toHaveProperty('draft');
    expect(ask.questions[0]!.options.map((o) => o.label)).toEqual(['Post', "Don't post"]);
  });
});
