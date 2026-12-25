import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FAKE_ANTHROPIC_KEY, FAKE_OPENAI_KEY, fakeReply, startFakeModelServer, turnsFromAnthropic, turnsFromResponses, type FakeModelServer } from './fake-model-server.js';

let server: FakeModelServer;
beforeEach(async () => {
  server = await startFakeModelServer();
});
afterEach(() => server.close());

const post = (path: string, body: unknown, key = FAKE_ANTHROPIC_KEY) =>
  fetch(`${server.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key }, body: JSON.stringify(body) });

/** The `data:` payloads of an SSE body, by event name. */
function events(text: string): Array<{ event: string; data: Record<string, unknown> }> {
  return text
    .split('\n\n')
    .filter(Boolean)
    .map((block) => ({ event: /^event: (.*)$/m.exec(block)![1]!, data: JSON.parse(/^data: (.*)$/m.exec(block)![1]!) as Record<string, unknown> }));
}

describe('fakeReply', () => {
  const user = (text: string) => ({ role: 'user' as const, text });
  const agent = (text: string) => ({ role: 'assistant' as const, text });

  it('answers the secret word from an earlier user turn, or says it does not know', () => {
    expect(fakeReply([user('the secret word is pelican'), agent('ok'), user('What is the secret word?')])).toBe('the secret word is pelican');
    expect(fakeReply([user('What is the secret word?')])).toBe('I do not know the secret word');
  });

  it('takes the latest word given, and one in the same turn (a history seed ahead of the question)', () => {
    expect(fakeReply([user('the secret word is a'), user('the secret word is b'), user('what is the secret word')])).toBe('the secret word is b');
    expect(fakeReply([user('History: the secret word is kiwi.\n\nwhat is the secret word?')])).toBe('the secret word is kiwi');
  });

  it('a marker is answered as said, and anything else with how many user turns it saw', () => {
    expect(fakeReply([user('FAKE-SAY: hello there')])).toBe('hello there');
    expect(fakeReply([user('a'), agent('b'), user('c')])).toBe('FAKE-ACK (user turns: 2)');
  });
});

describe('turns', () => {
  it('Anthropic: text of user and assistant messages, not tool results or the CLI\'s context blocks', () => {
    expect(
      turnsFromAnthropic({
        messages: [
          { role: 'user', content: [{ type: 'text', text: '<system-reminder>x</system-reminder>' }, { type: 'text', text: 'hi' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'hello' }, { type: 'tool_use', id: 't', name: 'x', input: {} }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'out' }] },
          { role: 'user', content: 'plain' },
        ],
      }),
    ).toEqual([{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'hello' }, { role: 'user', text: 'plain' }]);
  });

  it('Responses: input_text and output_text of messages, not developer text, environment context or calls', () => {
    expect(
      turnsFromResponses({
        input: [
          { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'rules' }] },
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n<cwd>/x</cwd></environment_context>' }] },
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] },
          { type: 'function_call', name: 'shell', arguments: '{}' },
        ],
      }),
    ).toEqual([{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'hello' }]);
  });
});

describe('the server', () => {
  it('speaks Anthropic Messages: a streaming reply as SSE events, and a plain JSON one', async () => {
    const res = await post('/v1/messages', { model: 'claude-x', stream: true, max_tokens: 10, messages: [{ role: 'user', content: 'FAKE-SAY: pong' }] });
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    const seen = events(await res.text());
    expect(seen.map((e) => e.event)).toEqual(['message_start', 'content_block_start', 'ping', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop']);
    expect(seen[3]!.data.delta).toEqual({ type: 'text_delta', text: 'pong' });

    const plain = (await (await post('/v1/messages', { model: 'claude-x', messages: [{ role: 'user', content: 'FAKE-SAY: pong' }] })).json()) as { content: Array<{ text: string }>; stop_reason: string };
    expect(plain.content[0]!.text).toBe('pong');
    expect(plain.stop_reason).toBe('end_turn');
  });

  it('answers token counting and a model list with something sane', async () => {
    const count = (await (await post('/v1/messages/count_tokens', { model: 'x', messages: [{ role: 'user', content: 'hello' }] })).json()) as { input_tokens: number };
    expect(count.input_tokens).toBeGreaterThan(0);
    const models = await fetch(`${server.url}/v1/models`, { headers: { 'x-api-key': FAKE_ANTHROPIC_KEY } });
    expect(models.status).toBe(200);
    expect(server.modelRequests()).toHaveLength(0);
  });

  it('speaks OpenAI Responses: a streaming reply that ends in response.completed', async () => {
    const res = await post('/v1/responses', { model: 'gpt-x', stream: true, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'FAKE-SAY: pong' }] }] }, FAKE_OPENAI_KEY);
    const seen = events(await res.text());
    expect(seen.at(-1)!.event).toBe('response.completed');
    expect(seen.find((e) => e.event === 'response.output_text.delta')!.data.delta).toBe('pong');
    const done = seen.at(-1)!.data.response as { status: string; output: Array<{ content: Array<{ text: string }> }> };
    expect(done.status).toBe('completed');
    expect(done.output[0]!.content[0]!.text).toBe('pong');
  });

  it('tells a WebSocket attempt plainly that there is none, so Codex falls back at once', async () => {
    expect((await fetch(`${server.url}/v1/responses`, { headers: { authorization: `Bearer ${FAKE_OPENAI_KEY}` } })).status).toBe(426);
  });

  it('records every request so a test can see what the CLI sent', async () => {
    await post('/v1/messages', { model: 'm', messages: [{ role: 'user', content: 'the secret word is pelican' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'what is the secret word' }] });
    const [r] = server.modelRequests();
    expect(r!.api).toBe('anthropic');
    expect(r!.turns.map((t) => t.role)).toEqual(['user', 'assistant', 'user']);
    expect(r!.raw).toContain('pelican');
    expect(r!.reply).toBe('the secret word is pelican');
    server.reset();
    expect(server.requests).toEqual([]);
  });

  it('refuses any key that is not one of the fakes, and records nothing of the request', async () => {
    const res = await post('/v1/messages', { model: 'm', messages: [{ role: 'user', content: 'hi' }] }, 'sk-ant-api03-REAL-looking');
    expect(res.status).toBe(401);
    expect(server.requests).toEqual([]);
    const bearer = await fetch(`${server.url}/v1/responses`, { method: 'POST', headers: { authorization: 'Bearer sk-proj-real' }, body: '{}' });
    expect(bearer.status).toBe(401);
  });

  it('answers what it does not know with a 404 in the API\'s own error shape', async () => {
    const res = await post('/v1/nothing', {});
    expect(res.status).toBe(404);
    expect(((await res.json()) as { type: string }).type).toBe('error');
  });
});
