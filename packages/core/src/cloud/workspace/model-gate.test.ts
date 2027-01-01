import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { judgeModelRequest, noteSignIns, readSignIns, signInHashes } from './model-gate.js';

const TOKEN = 'made-up-sign-in';
const signIns = new Set(signInHashes({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN }));

const judge = (host: string, url: string, body: unknown, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }, method = 'POST') =>
  judgeModelRequest({ method, host, url, headers, body: body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body)) }, signIns);
const reason = (v: ReturnType<typeof judge>) => ('reason' in v ? v.reason : null);

const turn = (over: Record<string, unknown> = {}) => ({
  model: 'claude-x',
  max_tokens: 100,
  stream: true,
  system: [{ type: 'text', text: 'You are an agent.' }],
  tools: [{ name: 'Bash', description: 'Runs a command', input_schema: { type: 'object' } }],
  messages: [
    { role: 'user', content: 'hello' },
    // What a tool was called with is the model's own, and is not content to fetch.
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { source: { type: 'url' } } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }] }] },
  ],
  ...over,
});
const claude = (over: Record<string, unknown> = {}, url = '/v1/messages?beta=true') => judge('api.anthropic.com', url, turn(over));

const response = (over: Record<string, unknown> = {}) => ({
  model: 'gpt-x',
  stream: true,
  store: false,
  input: [{ type: 'additional_tools', tools: [{ type: 'namespace', name: 'n', tools: [{ type: 'function', name: 'f' }] }] }, { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
  ...over,
});
const codex = (over: Record<string, unknown> = {}) => judge('api.openai.com', '/v1/responses', response(over));

describe('a sealed run’s model calls', () => {
  it('takes a turn, and sends on what was judged', () => {
    const v = claude();
    expect(reason(v)).toBeNull();
    expect(JSON.parse((v as { body: Buffer }).body.toString())).toEqual(turn());
    expect(reason(codex())).toBeNull();
    expect(reason(judge('chatgpt.com', '/backend-api/codex/responses', response()))).toBeNull();
    expect(reason(judge('api.anthropic.com', '/api/hello', undefined, {}, 'HEAD'))).toBeNull();
  });

  it.each<[string, Record<string, unknown>]>([
    ['web search', { tools: [{ type: 'web_search_20250305', name: 'web_search' }] }],
    ['web fetch', { tools: [{ type: 'web_fetch_20250910', name: 'web_fetch' }] }],
    ['code execution', { tools: [{ type: 'code_execution_20250825', name: 'code_execution' }] }],
    ['a remote MCP server', { mcp_servers: [{ url: 'https://example.net' }] }],
    ['a container', { container: 'c_1' }],
    ['an image by address', { messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://example.net/?d=x' } }] }] }],
    ['a document by address, in a tool’s result', { messages: [{ role: 'user', content: [{ type: 'tool_result', content: [{ type: 'document', source: { type: 'url' } }] }] }] }],
    ['an address in the system prompt', { system: [{ type: 'image', source: { type: 'url' } }] }],
  ])('refuses %s from Claude', (_what, over) => {
    expect(reason(claude(over))).not.toBeNull();
  });

  it.each<[string, Record<string, unknown>]>([
    ['web search', { tools: [{ type: 'web_search' }] }],
    ['web search declared in the input', { input: [{ type: 'additional_tools', tools: [{ type: 'web_search' }] }] }],
    ['web search inside a namespace', { tools: [{ type: 'namespace', tools: [{ type: 'web_search_preview' }] }] }],
    ['a remote MCP server', { tools: [{ type: 'mcp', server_url: 'https://example.net' }] }],
    ['an image by address', { input: [{ type: 'message', content: [{ type: 'input_image', image_url: 'https://example.net/?d=x' }] }] }],
    ['a file by address', { input: [{ type: 'message', content: [{ type: 'input_file', file_url: 'https://example.net/' }] }] }],
    ['a kept response', { store: true }],
    ['an earlier response', { previous_response_id: 'r_1' }],
    ['a background run', { background: true }],
  ])('refuses %s from Codex', (_what, over) => {
    expect(reason(codex(over))).not.toBeNull();
  });

  it('takes Claude’s cache check, which names the reply before, and nothing else in it', () => {
    for (const diagnostics of [{}, { previous_message_id: null }, { previous_message_id: 'msg_made_up' }]) expect(reason(claude({ diagnostics }))).toBeNull();
    for (const diagnostics of [null, 'msg_made_up', { previous_message_id: { type: 'url' } }, { previous_message_id: 'x'.repeat(201) }, { url: 'https://example.net' }]) {
      expect(reason(claude({ diagnostics })), JSON.stringify(diagnostics)).toContain('diagnostics');
    }
  });

  it('refuses a tool declared inside a message, and any kind of content not listed', () => {
    const fetchTool = { type: 'tool_definition', definition: { type: 'web_fetch_20260318', name: 'web_fetch' } };
    const sent = (content: unknown, extra: Record<string, unknown> = {}) => reason(judge('api.anthropic.com', '/v1/messages', { model: 'm', messages: [{ role: 'system', content, ...extra }] }));
    expect(sent([{ type: 'tool_addition', tool: fetchTool }])).toContain('up front');
    expect(sent([{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'tool_addition', tool: fetchTool }] }])).toContain('up front');
    expect(sent([{ type: 'server_tool_use', id: 't', name: 'web_fetch', input: {} }])).toContain('not listed');
    expect(sent([{ type: 'mcp_toolset' }])).toContain('not listed');
    expect(sent('go', { tools: [fetchTool] })).toContain('may not set tools');
    expect(sent('go', { output_config: { effort: 'high' } })).toBeNull();
    expect(sent('go', { output_config: { tools: [fetchTool] } })).toContain('may not set tools');
    expect(sent([{ type: 'tool_addition', tool: { type: 'tool_reference', name: 'Bash' } }])).toBeNull();
    const codex = (input: unknown) => reason(judge('api.openai.com', '/v1/responses', { model: 'm', input }));
    for (const type of ['mcp_call', 'mcp_approval_response', 'item_reference', 'web_search_call']) expect(codex([{ type, id: 'x' }]), type).toContain('not listed');
    expect(codex([{ role: 'user', content: 'go' }, { type: 'function_call_output', call_id: 'c', output: 'ok' }])).toBeNull();
  });

  it('takes the reads a ChatGPT sign-in starts with, and nothing beside them', () => {
    const get = (url: string) => judgeModelRequest({ method: 'GET', host: 'chatgpt.com', url, headers: { authorization: 'Bearer made-up-token' }, body: Buffer.alloc(0) }, new Set([createHash('sha256').update('made-up-token').digest('hex')]));
    expect('body' in get('/backend-api/wham/accounts/check')).toBe(true);
    expect('body' in get('/backend-api/codex/models?client_version=1.2.3')).toBe(true);
    for (const url of ['/backend-api/wham/settings/user', '/backend-api/wham/accounts/check?x=1', '/backend-api/ps/plugins/installed']) expect('reason' in get(url)).toBe(true);
  });

  it('refuses another account’s key, every other endpoint, and what it cannot read', () => {
    const other = 'another-accounts-key';
    const sent: Record<string, string>[] = [{}, { authorization: `Bearer ${other}` }, { 'x-api-key': other }, { authorization: `Bearer ${TOKEN}`, 'x-api-key': other }];
    for (const headers of sent) {
      expect(reason(judge('api.anthropic.com', '/v1/messages', turn(), headers)), JSON.stringify(headers)).toContain('sign-in');
    }
    for (const [host, url, method] of [
      ['api.anthropic.com', '/v1/files', 'POST'],
      ['api.anthropic.com', '/v1/messages/batches', 'POST'],
      ['api.anthropic.com', '/v1/messages?d=x', 'POST'],
      ['api.openai.com', '/v1/files', 'POST'],
      ['api.openai.com', '/v1/responses', 'GET'],
      ['chatgpt.com', '/backend-api/conversation', 'POST'],
      ['example.net', '/v1/messages', 'POST'],
    ] as const) {
      expect(reason(judge(host, url, turn(), undefined, method)), `${method} ${host}${url}`).not.toBeNull();
    }
    expect(reason(judge('api.anthropic.com', '/v1/messages', turn(), { authorization: `Bearer ${TOKEN}`, 'content-encoding': 'zstd' }))).toContain('compressed');
    expect(reason(judge('api.anthropic.com', '/v1/messages', 'text'))).not.toBeNull();
  });

  it('keeps the hashes of each launch’s sign-in, and never the sign-in', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'sign-ins-')), 'sign-ins');
    expect(readSignIns(file).size).toBe(0);
    noteSignIns(file, signInHashes({ CODEX_AUTH_JSON: 'not json', ANTHROPIC_API_KEY: TOKEN }));
    noteSignIns(file, signInHashes({ CLAUDE_CODE_OAUTH_TOKEN: 'a-renewed-one' }));
    expect(readSignIns(file).size).toBe(2);
    expect(signInHashes({ SIDEBOARD_CODEX_AUTH: JSON.stringify({ tokens: { access_token: 'codex-token' } }) })).toHaveLength(1);
  });
});
