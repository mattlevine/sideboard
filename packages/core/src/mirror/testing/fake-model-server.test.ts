import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FAKE_ANTHROPIC_KEY, FAKE_OPENAI_KEY, fakeReply, fakeToolCall, startFakeModelServer, turnsFromAnthropic, turnsFromResponses, type FakeModelServer } from './fake-model-server.js';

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

describe('fakeToolCall', () => {
  const user = (text: string) => [{ role: 'user' as const, text }];

  it('asks for one tool from a marker in the last user turn: a shell command, a file write, a file edit, an MCP tool, a subagent', () => {
    expect(fakeToolCall(user('FAKE-TOOL: pwd > where.txt'), false)).toEqual({ name: 'Bash', input: { command: 'pwd > where.txt', description: 'fake tool call' } });
    expect(fakeToolCall(user('FAKE-WRITE: /tmp/x.txt'), false)).toMatchObject({ name: 'Write', input: { file_path: '/tmp/x.txt' } });
    expect(fakeToolCall(user('FAKE-AGENT: say hi'), false)).toMatchObject({ name: 'Agent', input: { prompt: 'say hi' } });
    expect(fakeToolCall(user('FAKE-EDIT: out.txt'), false)).toEqual({ name: 'Edit', input: { file_path: 'out.txt', old_string: 'one', new_string: 'ONE' } });
    expect(fakeToolCall(user('FAKE-MCP: ping'), false)).toEqual({ name: 'mcp__stub__ping', input: {} });
    expect(fakeToolCall(user('hello'), false)).toBeNull();
  });

  it('asks for nothing once the tool\'s result is back', () => {
    expect(fakeToolCall(user('FAKE-TOOL: pwd'), true)).toBeNull();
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

  it('asks Claude for a tool, and says `tool done` once the result is back', async () => {
    const asked = await post('/v1/messages', { model: 'm', stream: true, messages: [{ role: 'user', content: 'FAKE-TOOL: pwd' }] });
    const start = events(await asked.text()).find((e) => e.event === 'content_block_start')!;
    expect(start.data.content_block).toMatchObject({ type: 'tool_use', name: 'Bash' });
    const back = await post('/v1/messages', {
      model: 'm',
      messages: [
        { role: 'user', content: 'FAKE-TOOL: pwd' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_fake_01', name: 'Bash', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_fake_01', content: '/x' }] },
      ],
    });
    expect(JSON.stringify(await back.json())).toContain('tool done');
  });

  it('asks Codex for its exec tool, and says `tool done` once the output is back', async () => {
    const asked = await post('/v1/responses', { model: 'm', stream: true, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'FAKE-TOOL: pwd' }] }] }, FAKE_OPENAI_KEY);
    const done = events(await asked.text()).find((e) => e.event === 'response.output_item.done')!;
    expect(done.data.item).toMatchObject({ type: 'custom_tool_call', name: 'exec' });
    const back = await post(
      '/v1/responses',
      { model: 'm', stream: false, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'FAKE-TOOL: pwd' }] }, { type: 'custom_tool_call_output', call_id: 'call_fake_01', output: '/x' }] },
      FAKE_OPENAI_KEY,
    );
    expect(JSON.stringify(await back.json())).toContain('tool done');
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
    // The headers are kept, without the credential.
    expect(r!.headers['content-type']).toBe('application/json');
    expect(Object.keys(r!.headers)).not.toEqual(expect.arrayContaining(['x-api-key']));
    expect(JSON.stringify(r!.headers)).not.toContain(FAKE_ANTHROPIC_KEY);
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
