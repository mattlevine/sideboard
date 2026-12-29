/** When output that failed to be judged is tried again, so one alert cannot use up the day. */
import { describe, expect, it } from 'vitest';
import { respondToRun } from './responder.js';
import { createResponderMemory, type ResponderMemoryState } from './responder-memory.js';
import { fakeTools, reply, report, say, scripted, testConfig, testInput, use, type Step } from './responder-fixtures.js';

const MINUTE = 60_000;
const block = reply([use('block_address', { value: '203.0.113.7', reason: 'r' })]);

/** The same output, fired every five minutes for a day. */
async function aDayOf(step: Step, over: { turns?: number } = {}) {
  let at = Date.UTC(2027, 0, 1);
  let stored: ResponderMemoryState | null = null;
  const fake = scripted(step);
  const attempts: number[] = [];
  for (let firing = 0; firing < 288; firing++, at += 5 * MINUTE) {
    const before = fake.requests.length;
    // A new memory each time, as after a restart.
    const memory = createResponderMemory(stored, (state) => void (stored = state));
    const out = await respondToRun(testInput(fake, { memory, now: () => at, limits: over }));
    expect(out.kind).toBe('no-response');
    if (fake.requests.length > before) attempts.push(firing * 5);
  }
  return { calls: fake.requests.length, attempts };
}

describe('a judgement that failed', () => {
  it.each([
    ['a refusal', reply([], { stop_reason: 'refusal' }), 1],
    ['a reply cut off', reply([say('…')], { stop_reason: 'max_tokens' }), 1],
    ['no report within its turns', reply([say('hm')]), 3],
  ])('is not tried again after %s', async (_, step, calls) => {
    expect(await aDayOf(step, { turns: 3 })).toEqual({ calls, attempts: [0] });
  });

  it('is tried again once at the next firing, then ever less often, when it might pass', async () => {
    expect(await aDayOf(new Error('overloaded'))).toEqual({ calls: 5, attempts: [0, 5, 20, 80, 320] });
  });

  it('keeps the reason while it waits, and a later success is remembered', async () => {
    let at = 0;
    const memory = createResponderMemory();
    const go = (step: Step) => respondToRun(testInput(scripted(step), { memory, now: () => at }));
    await go(new Error('down'));
    await go(new Error('still down'));
    expect(await go(reply([report()]))).toMatchObject({ reason: 'model', detail: 'still down', repeat: true });
    at += 15 * MINUTE;
    expect(await go(reply([report()]))).toMatchObject({ kind: 'report', repeat: false });
    at += 24 * 60 * MINUTE;
    expect(await go(new Error('down'))).toMatchObject({ kind: 'report', repeat: true });
  });

  it('judges again after a refused action and a model error', async () => {
    const memory = createResponderMemory();
    const tools = fakeTools({ act: () => ({ state: 'refused', canUndo: false }) });
    const first = await respondToRun(testInput(scripted(block, new Error('down')), { memory, tools }));
    expect(first).toMatchObject({ kind: 'no-response', actions: [{ state: 'refused' }] });
    const second = await respondToRun(testInput(scripted(reply([report()])), { memory, tools }));
    expect(second).toMatchObject({ kind: 'report', repeat: false });
  });

  it.each(['done', 'asking', 'failed'] as const)('does not act again after a %s action', async (state) => {
    const memory = createResponderMemory();
    const tools = fakeTools({ act: () => ({ state }) });
    await respondToRun(testInput(scripted(block, new Error('down')), { memory, tools }));
    const again = scripted(block);
    expect(await respondToRun(testInput(again, { memory, tools }))).toMatchObject({ repeat: true });
    expect(again.requests).toHaveLength(0);
    expect(tools.calls).toHaveLength(1);
  });

  it('is not remembered when no call was made', async () => {
    const memory = createResponderMemory();
    await respondToRun(testInput(scripted(reply([report()])), { memory, apiKey: null }));
    await respondToRun(testInput(scripted(reply([report()])), { memory, config: testConfig({ maxCallsPerDay: 0 }) }));
    expect(await respondToRun(testInput(scripted(reply([report()])), { memory }))).toMatchObject({ kind: 'report' });
  });
});
