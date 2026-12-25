import { describe, expect, it } from 'vitest';
import type { MessagePart, ThreadMessage } from '../types/thread.js';
import { BRIGHTSY_HISTORY_MAX_CHARS, brightsyHistory, NO_RESULT_RECORDED } from './brightsy-history.js';

const user = (text: string): ThreadMessage => ({ role: 'user', text }) as ThreadMessage;
const agent = (parts: MessagePart[]): ThreadMessage => ({ role: 'agent', text: '', parts }) as ThreadMessage;
const tool = (id: string, name: string, patch: Partial<Extract<MessagePart, { type: 'tool' }>>) =>
  ({ type: 'tool', id, name, description: name, status: 'done', ...patch }) as MessagePart;

describe('brightsyHistory', () => {
  it('keeps tool calls and results when a chat resumes', () => {
    const history = brightsyHistory([
      user('read it'),
      agent([
        { type: 'text', text: 'Looking.' },
        tool('brightsy_1', 'Read', { input: { file_path: 'a.ts' }, result: '1\tconst a = 1' }),
        { type: 'text', text: 'It sets a.' },
      ]),
      user('and now?'),
    ]);

    expect(history).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'read it' }] },
      {
        role: 'assistant',
        content: 'Looking.',
        tool_calls: [{ id: 'call_h1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"a.ts"}' } }],
      },
      { role: 'tool', tool_call_id: 'call_h1', name: 'Read', content: '1\tconst a = 1' },
      { role: 'assistant', content: 'It sets a.' },
    ]);
  });

  it('answers every call, including one Stop cut off', () => {
    const history = brightsyHistory([
      user('run'),
      agent([tool('x', 'Bash', { input: { command: 'sleep 9' }, status: 'running' })]),
      user('again'),
    ]);
    expect(history.at(-1)).toMatchObject({ role: 'tool', content: NO_RESULT_RECORDED });
  });

  it('starts from the last summarize_context', () => {
    const history = brightsyHistory([
      user('old request'),
      agent([tool('s', 'summarize_context', { result: 'We are fixing login.' })]),
      user('newer'),
      agent([{ type: 'text', text: 'ok' }]),
      user('current'),
    ]);
    expect(JSON.stringify(history)).toContain('We are fixing login.');
    expect(JSON.stringify(history)).not.toContain('old request');
    expect(JSON.stringify(history)).not.toContain('current');
  });

  it('drops the oldest messages past the budget, never half of a tool call', () => {
    const turns = Array.from({ length: 6 }, (_, i) => [
      user(`ask ${i}`),
      agent([tool(`t${i}`, 'Read', { result: 'x'.repeat(400) })]),
    ]).flat();
    const history = brightsyHistory([...turns, user('now')], { maxChars: 2_000 });

    expect(JSON.stringify(history[0])).toContain('omitted for length');
    expect(JSON.stringify(history)).not.toContain('ask 0');
    const calls = history.flatMap((m) => (m.role === 'assistant' ? (m.tool_calls ?? []) : []));
    const results = history.filter((m) => m.role === 'tool');
    expect(calls.map((c) => c.id)).toEqual(results.map((r) => (r.role === 'tool' ? r.tool_call_id : '')));
  });

  it('shortens the newest turn to fit, keeping the request it answered', () => {
    const parts = Array.from({ length: 80 }, (_, i) =>
      tool(`t${i}`, 'Read', { input: { file_path: `f${i}` }, result: 'x'.repeat(12_000) }),
    );
    const history = brightsyHistory([
      user('do the big thing'),
      agent([...parts, { type: 'text', text: 'All read.' }]),
      user('now'),
    ]);

    expect(JSON.stringify(history).length).toBeLessThanOrEqual(BRIGHTSY_HISTORY_MAX_CHARS);
    expect(JSON.stringify(history[0])).toContain('do the big thing');
    expect(JSON.stringify(history.at(-1))).toContain('All read.');
    const calls = history.flatMap((m) => (m.role === 'assistant' ? (m.tool_calls ?? []) : []));
    const results = history.filter((m) => m.role === 'tool');
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.map((c) => c.id)).toEqual(results.map((r) => (r.role === 'tool' ? r.tool_call_id : '')));
  });

  it('cuts one oversized step rather than dropping it', () => {
    const history = brightsyHistory(
      [user('write it'), agent([tool('t', 'Write', { input: { file_path: 'a', content: 'z'.repeat(5_000) }, result: 'r'.repeat(5_000) })]), user('now')],
      { maxChars: 2_000 },
    );
    expect(JSON.stringify(history).length).toBeLessThanOrEqual(2_000);
    const call = history.find((m) => m.role === 'assistant')!;
    expect(call.role === 'assistant' && JSON.parse(call.tool_calls![0]!.function.arguments)).toMatchObject({ file_path: 'a' });
    expect(history.some((m) => m.role === 'tool')).toBe(true);
  });
});
