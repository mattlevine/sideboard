import { afterEach, describe, expect, it, vi } from 'vitest';
import Anthropic from '@anthropic-ai/sdk-responder';
import { respondToRun } from './responder.js';
import { createResponderMemory, type ResponderMemoryState } from './responder-memory.js';
import { modelSettings } from './responder-model.js';
import {
  fakeTools, MODEL_KEY, reply, report, results, say, scripted, testConfig, testInput, testRun, use,
} from './responder-fixtures.js';

const block = () => use('block_address', { value: '203.0.113.7', reason: 'It signed in.' });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('respondToRun', () => {
  it('reaches only the Messages API through the SDK, whatever the environment says', async () => {
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://elsewhere.example.com');
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'another-credential-canary');
    vi.stubEnv('ANTHROPIC_CUSTOM_HEADERS', 'x-api-key: another-credential-canary\nauthorization: another-credential-canary');
    const sent: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      sent.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
      return Response.json(reply([report()]));
    });
    const out = await respondToRun(testInput(scripted(), { model: undefined }));
    expect(out).toMatchObject({ kind: 'report' });
    expect(sent).toHaveLength(1);
    const { url, headers, body } = sent[0]!;
    expect(url.startsWith('https://api.anthropic.com/v1/messages')).toBe(true);
    expect([headers.get('authorization'), headers.get('x-api-key')]).toContain(
      headers.get('x-api-key') ? MODEL_KEY : `Bearer ${MODEL_KEY}`,
    );
    expect(JSON.stringify([...headers])).not.toContain('another-credential-canary');
    expect(headers.get('anthropic-beta')).toContain('server-side-fallback-2026-07-01');
    expect(body).toMatchObject({ model: 'claude-opus-5-6', fallbacks: 'default', max_tokens: 16_000 });
  });

  it('keeps what was done when the memory cannot be saved mid-run', async () => {
    const memory = createResponderMemory();
    let calls = 0;
    const flaky = { ...memory, takeCall: async (max: number, at: number) => {
      if (++calls > 1) throw new Error('disk full');
      return memory.takeCall(max, at);
    } };
    const out = await respondToRun(testInput(scripted(reply([block()])), { memory: flaky }));
    expect(out).toMatchObject({ kind: 'no-response', actions: [{ state: 'done' }] });
    expect(await respondToRun(testInput(scripted(reply([block()])), { memory }))).toMatchObject({ repeat: true });
  });

  it('asks no model about a quiet run', async () => {
    const fake = scripted(reply([report()]));
    const out = await respondToRun(testInput(fake, { run: testRun('OK', { quiet: true }) }));
    expect(out).toEqual({ kind: 'quiet' });
    expect(fake.requests).toHaveLength(0);
  });

  it('looks up, acts, then reports what the tools did', async () => {
    const tools = fakeTools();
    const fake = scripted(
      reply([use('account_status', { value: 'u_1001' })]),
      reply([block()]),
      reply([report({ verdict: 'got-in', summary: 'Someone signed in. I blocked the address.', recommendations: ['Turn on two-step sign-in.'] })]),
    );
    const out = await respondToRun(testInput(fake, { tools }));
    expect(tools.calls).toEqual(['lookup:account_status:u_1001', 'act:block_address:203.0.113.7']);
    expect(out).toMatchObject({
      kind: 'report',
      repeat: false,
      report: {
        verdict: 'got-in',
        summary: 'Done: block_address 203.0.113.7.\n\nSomeone signed in. I blocked the address.',
        recommendations: ['Turn on two-step sign-in.'],
        actions: [{ action: 'block_address', value: '203.0.113.7', state: 'done', reason: 'It signed in.' }],
      },
    });
    expect(results(fake.requests[2]!)[0]!.content).toBe('state: done');
  });

  it('offers only the configured tools and report, with no request, header or key name', async () => {
    const fake = scripted(reply([report()]));
    await respondToRun(testInput(fake));
    const request = fake.requests[0]!;
    expect(request.tools!.map((t) => (t as { name: string }).name)).toEqual(['account_status', 'block_address', 'report']);
    const sent = JSON.stringify(request);
    for (const secret of [MODEL_KEY, 'admin.example.com', 'header-canary', 'BLOCK_KEY_CANARY', 'READ_KEY_CANARY', 'protected-account-canary', '192.0.2.0']) {
      expect(sent).not.toContain(secret);
    }
  });

  it('passes the output, notifications and refusals as tagged data under an id that changes', async () => {
    const run = testRun('line one', { notifications: ['ding'], refused: ['GET /other'], counted: false });
    const texts: string[] = [];
    for (let i = 0; i < 2; i++) {
      const fake = scripted(reply([report()]));
      await respondToRun(testInput(fake, { run }));
      texts.push(fake.requests[0]!.messages[0]!.content as string);
    }
    const [facts, data] = texts[0]!.split(/<untrusted-data id="[0-9a-f]{16}">\n/);
    expect(facts).toContain('counted as a completed check: no');
    expect(facts).not.toContain('line one');
    for (const part of ['line one', 'ding', 'GET /other']) expect(data).toContain(part);
    const id = (text: string) => /id="([0-9a-f]+)"/.exec(text)![1];
    expect(id(texts[0]!)).not.toBe(id(texts[1]!));
  });

  it('cuts long output, says so, and does not accept benign for it', async () => {
    const fake = scripted(reply([report({ verdict: 'benign' })]));
    const lines = Array.from({ length: 5_000 }, (_, i) => `line ${i} ${'x'.repeat(30)}`);
    const out = await respondToRun(testInput(fake, { run: testRun(['first', ...lines, 'last'].join('\n')) }));
    const sent = fake.requests[0]!.messages[0]!.content as string;
    expect(sent.length).toBeLessThan(60_000);
    expect(sent).toContain('first\nline 0 ');
    expect(sent).toContain('\nlast\n');
    expect(sent).toContain('complete: no');
    expect(out).toMatchObject({ report: { verdict: 'unsure', recommendations: [expect.stringContaining('too long')] } });
  });

  it('asks again for a report given in plain text, beside an action, or off the schema', async () => {
    const fake = scripted(
      reply([say('It looks fine.')]),
      reply([block(), report()]),
      reply([use('report', { verdict: 'fine', summary: '' })]),
      reply([report({ verdict: 'got-in' })]),
    );
    const out = await respondToRun(testInput(fake));
    expect(out).toMatchObject({ kind: 'report', report: { verdict: 'got-in' } });
    expect(fake.requests).toHaveLength(4);
    expect(results(fake.requests[2]!)).toEqual([
      { content: 'state: done', is_error: false },
      { content: expect.stringContaining('turn of its own'), is_error: true },
    ]);
    expect(results(fake.requests[3]!)[0]).toMatchObject({ is_error: true });
  });

  it('stops after its turns, telling the model on the last but one', async () => {
    const fake = scripted(reply([say('thinking about it')]));
    const out = await respondToRun(testInput(fake, { limits: { turns: 3 } }));
    expect(out).toMatchObject({ kind: 'no-response', reason: 'limit', actions: [] });
    expect(fake.requests).toHaveLength(3);
    const looping = scripted(reply([use('account_status', { value: 'u_1' })]));
    await respondToRun(testInput(looping, { limits: { turns: 3 } }));
    expect(JSON.stringify(looping.requests[2]!.messages.at(-1))).toContain('last turn');
  });

  it('accepts a report beside an action on the last turn', async () => {
    const out = await respondToRun(testInput(scripted(reply([block(), report()])), { limits: { turns: 1 } }));
    expect(out).toMatchObject({ kind: 'report', report: { actions: [{ state: 'done' }] } });
  });

  it('stops at the token and time limits', async () => {
    const tokens = scripted(reply([use('account_status', { value: 'u_1' })]));
    expect(await respondToRun(testInput(tokens, { limits: { tokens: 100 } }))).toMatchObject({ reason: 'limit' });
    expect(tokens.requests).toHaveLength(1);
    const hung = { requests: [], model: () => new Promise<never>(() => {}) };
    expect(await respondToRun(testInput(hung, { limits: { ms: 20 } }))).toMatchObject({
      kind: 'no-response', reason: 'time',
    });
  });

  it('records an action that never answered as unconfirmed, not done', async () => {
    const tools = { ...fakeTools(), act: () => new Promise<never>(() => {}) };
    const out = await respondToRun(testInput(scripted(reply([block()])), { tools, limits: { ms: 20 } }));
    expect(out).toMatchObject({
      kind: 'no-response',
      reason: 'time',
      actions: [{ state: 'failed', canUndo: false, detail: expect.stringContaining('may or may not') }],
    });
  });

  it.each([
    ['no key', { apiKey: null }, scripted(reply([report()])), 'key'],
    ['a refused key', {}, scripted(new Anthropic.AuthenticationError(401, undefined, `bad ${MODEL_KEY}`, new Headers())), 'key'],
    ['a failing API', {}, scripted(new Error(`overloaded ${MODEL_KEY}`)), 'model'],
    ['a refusal', {}, scripted(reply([], { stop_reason: 'refusal' })), 'declined'],
    ['a request that timed out', {}, scripted(new Anthropic.APIConnectionTimeoutError()), 'time'],
    ['a cut-off reply', {}, scripted(reply([block()], { stop_reason: 'max_tokens' })), 'limit'],
    ['a cap of none', { config: testConfig({ maxCallsPerDay: 0 }) }, scripted(reply([report()])), 'cap'],
  ])('gives no response for %s, without the key in the detail', async (_, over, fake, reason) => {
    const tools = fakeTools();
    const out = await respondToRun(testInput(fake, { tools, ...over }));
    expect(out).toMatchObject({ kind: 'no-response', reason, actions: [] });
    expect(JSON.stringify(out)).not.toContain(MODEL_KEY);
    expect(tools.calls).toEqual([]);
  });

  it.each([
    ['a name used twice', ['account_status']],
    ['the name report', ['report']],
    ['a name with a space', ['block address']],
  ])('refuses a config with %s', async (_, names) => {
    const config = testConfig();
    config.actions[0]!.name = names[0]!;
    const fake = scripted(reply([report()]));
    expect(await respondToRun(testInput(fake, { config }))).toMatchObject({ reason: 'config' });
    expect(fake.requests).toHaveLength(0);
  });

  it('keeps what was done when the model then fails, and does not do it again', async () => {
    const tools = fakeTools();
    const memory = createResponderMemory();
    const first = await respondToRun(testInput(scripted(reply([block()]), new Error('down')), { tools, memory }));
    expect(first).toMatchObject({ kind: 'no-response', actions: [{ state: 'done' }], repeat: false });
    const second = scripted(reply([report()]));
    expect(await respondToRun(testInput(second, { tools, memory }))).toMatchObject({ reason: 'model', repeat: true });
    expect(second.requests).toHaveLength(0);
    expect(tools.calls).toHaveLength(1);
  });

  it('asks for a refused value once more only after a lookup has answered since', async () => {
    let tries = 0;
    const tools = fakeTools({ act: () => ({ state: ++tries === 1 ? 'refused' : 'done' }) });
    const look = () => use('account_status', { value: 'u_1001' });
    const fake = scripted(
      reply([block()]),
      // Nothing has been looked up since, so nothing is sent.
      reply([block()]),
      reply([look()]),
      reply([block()]),
      // Done now: not again, whatever is looked up.
      reply([use('account_status', { value: 'u_1002' })]),
      reply([block()]),
      reply([report()]),
    );
    await respondToRun(testInput(fake, { tools }));
    expect(tools.calls.filter((c) => c.startsWith('act:'))).toHaveLength(2);
    expect(results(fake.requests[2]!)[0]!.content).toContain('Already called');
    expect(results(fake.requests[4]!)[0]!.content).toContain('state: done');
    expect(results(fake.requests[6]!)[0]!.content).toContain('Already called');
  });

  it('judges the same output once, across a restart, and again when the config changes', async () => {
    let stored: ResponderMemoryState | null = null;
    const memory = () => createResponderMemory(stored, (state) => void (stored = state));
    const fake = scripted(reply([report()]));
    await respondToRun(testInput(fake, { memory: memory() }));
    expect(await respondToRun(testInput(fake, { memory: memory() }))).toMatchObject({ kind: 'report', repeat: true });
    expect(fake.requests).toHaveLength(1);
    await respondToRun(testInput(fake, { memory: memory(), config: testConfig({ mode: 'ask' }) }));
    await respondToRun(testInput(fake, { memory: memory(), run: testRun('something else') }));
    expect(fake.requests).toHaveLength(3);
  });

  it('tries again when nothing was done and the model had failed', async () => {
    const memory = createResponderMemory();
    await respondToRun(testInput(scripted(new Error('down')), { memory }));
    expect(await respondToRun(testInput(scripted(reply([report()])), { memory }))).toMatchObject({ kind: 'report' });
  });

  it('counts every model call against the day, and starts over the next day', async () => {
    let at = Date.UTC(2027, 0, 1, 23);
    let stored: ResponderMemoryState | null = null;
    const memory = createResponderMemory(null, (state) => void (stored = state));
    const config = testConfig({ maxCallsPerDay: 2 });
    const go = (output: string, fake: ReturnType<typeof scripted>) =>
      respondToRun(testInput(fake, { memory, config, run: testRun(output), now: () => at }));
    const two = scripted(reply([use('account_status', { value: 'u_1' })]), reply([report()]));
    expect(await go('one', two)).toMatchObject({ kind: 'report' });
    const third = scripted(reply([report()]));
    expect(await go('two', third)).toMatchObject({ kind: 'no-response', reason: 'cap' });
    expect(third.requests).toHaveLength(0);
    expect(stored).toMatchObject({ calls: 2 });
    at += 2 * 3_600_000;
    expect(await go('two', third)).toMatchObject({ kind: 'report' });
  });

  it.each([
    ['not accepted', Anthropic.AuthenticationError, 401],
    ['not permitted', Anthropic.PermissionDeniedError, 403],
  ])('keeps the day’s calls when the key is %s', async (_, Refusal, status) => {
    let stored: ResponderMemoryState | null = null;
    const memory = createResponderMemory(null, (state) => void (stored = state));
    const config = testConfig({ maxCallsPerDay: 1 });
    const go = (output: string, fake: ReturnType<typeof scripted>) =>
      respondToRun(testInput(fake, { memory, config, run: testRun(output) }));
    const wrong = () => scripted(new Refusal(status as 401 & 403, undefined, 'refused', new Headers()));
    for (const output of ['one', 'two', 'three']) {
      expect(await go(output, wrong())).toMatchObject({ kind: 'no-response', reason: 'key' });
    }
    expect(stored).toMatchObject({ calls: 0 });
    // The key put right the same day: the call is still there.
    expect(await go('four', scripted(reply([report()])))).toMatchObject({ kind: 'report' });
  });

  it('sends each model the settings it takes', () => {
    expect(modelSettings('claude-opus-5-6')).toMatchObject({
      thinking: { type: 'adaptive' }, output_config: { effort: 'high' }, fallbacks: 'default',
    });
    expect(modelSettings('claude-haiku-5-5')).not.toHaveProperty('fallbacks');
    expect(modelSettings('claude-haiku-4-5')).toEqual({});
  });
});
