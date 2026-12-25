import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { injectedSideboardMcpEnv } from '../mcp/profile.js';
import type { AgentEvent, MessagePart } from '../types/thread.js';
import { parseBrightsyCliLine } from './brightsy.js';
import { BRIGHTSY_REQUEST_MAX_CHARS, runBrightsyTurn, type BrightsyLine, type BrightsyTurnDeps, type BrightsyTurnRequest } from './brightsy-loop.js';
import { applyAgentEvent, normalizeParseResult, partsToAssistantText } from './message-parts.js';

let cwd = '';

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'sb-brightsy-loop-'));
  execFileSync('git', ['init', '-q'], { cwd });
  writeFileSync(join(cwd, 'notes.txt'), 'alpha\nbeta\n');
  writeFileSync(join(cwd, 'AGENTS.md'), 'Say hello in French.\n');
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

type Body = {
  messages: Array<Record<string, unknown>>;
  tools: Array<{ function: { name: string } }>;
  context: string;
  mode: string;
  model?: string;
};

const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const delta = (d: Record<string, unknown>, finish?: string) =>
  frame({ choices: [{ delta: d, ...(finish ? { finish_reason: finish } : {}) }] });
const says = (text: string) => delta({ content: text }, 'stop');
const calls = (...list: Array<[string, string, unknown]>) =>
  delta(
    {
      tool_calls: list.map(([id, name, args]) => ({
        id,
        type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      })),
    },
    'tool_calls',
  );

/** A Brightsy that answers each request with the next scripted response. */
function fakeApi(...responses: Array<string | Response>) {
  const bodies: Body[] = [];
  const tokens: string[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as Body);
    tokens.push(String((init.headers as Record<string, string>).Authorization));
    const next = responses.shift() ?? says('done');
    return typeof next === 'string' ? new Response(`${next}data: [DONE]\n\n`) : next;
  }) as typeof fetch;
  return { fetch: fetchImpl, bodies, tokens };
}

function request(patch: Partial<BrightsyTurnRequest> = {}): BrightsyTurnRequest {
  return {
    cwd,
    threadId: 't1',
    endpoint: 'https://brightsy.test',
    accountId: 'acc',
    accessToken: 'token',
    agentId: 'default',
    planMode: false,
    permissionMode: 'acceptEdits',
    history: [],
    prompt: 'go',
    instructions: 'STANDING RULES',
    mcpServers: [],
    agentRpc: null,
    ...patch,
  };
}

/** Run a turn and store its output the way Sideboard does. */
async function run(patch: Partial<BrightsyTurnRequest>, deps: BrightsyTurnDeps) {
  const lines: BrightsyLine[] = [];
  let parts: MessagePart[] = [];
  const events: AgentEvent[] = [];
  const exit = await runBrightsyTurn(
    request(patch),
    (line) => {
      lines.push(line);
      for (const event of normalizeParseResult(parseBrightsyCliLine(JSON.stringify(line)))) {
        events.push(event);
        parts = applyAgentEvent(parts, event);
      }
    },
    deps,
  );
  const tools = parts.filter((p): p is Extract<MessagePart, { type: 'tool' }> => p.type === 'tool');
  return { exit, lines, events, parts, tools, text: partsToAssistantText(parts) };
}

const toolResults = (body: Body) => body.messages.filter((m) => m.role === 'tool');

describe('runBrightsyTurn', () => {
  it('sends local tools, runs the one the model picks, and returns its result to the model', async () => {
    const api = fakeApi(calls(['Read:0', 'Read', { file_path: 'notes.txt' }]), says('The file says alpha.'));
    const turn = await run({}, { fetch: api.fetch });

    expect(turn.exit).toBe(0);
    expect(api.bodies[0]!.tools.map((t) => t.function.name)).toEqual(['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash']);
    expect(api.bodies[0]!.mode).toBe('agent');
    expect(api.bodies[0]!.context).toContain(cwd);
    expect(api.bodies[0]!.context).toContain('Say hello in French.');
    expect(api.bodies[0]!.context).toContain('STANDING RULES');
    expect(api.bodies[1]!.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
    expect(toolResults(api.bodies[1]!)[0]).toMatchObject({ tool_call_id: 'Read:0', name: 'Read' });
    expect(String(toolResults(api.bodies[1]!)[0]!.content)).toContain('beta');
    expect(turn.tools).toMatchObject([{ name: 'Read', status: 'done' }]);
    expect(turn.text).toBe('The file says alpha.');
    expect(turn.lines.at(-1)).toEqual({ type: 'done' });
  });

  it('shows an edit as a diff', async () => {
    const api = fakeApi(
      calls(['a', 'Edit', { file_path: 'notes.txt', old_string: 'beta', new_string: 'gamma\ndelta' }]),
    );
    const turn = await run({}, { fetch: api.fetch });

    expect(readFileSync(join(cwd, 'notes.txt'), 'utf8')).toBe('alpha\ngamma\ndelta\n');
    expect(turn.tools).toMatchObject([
      { name: 'Edit', status: 'done', filePath: 'notes.txt', additions: 2, deletions: 1 },
    ]);
    expect(turn.tools[0]!.input).toMatchObject({ old_string: 'beta', new_string: 'gamma\ndelta' });
  });

  it('keeps repeated model call ids apart', async () => {
    const api = fakeApi(
      calls(['Read:0', 'Read', { file_path: 'notes.txt' }]),
      calls(['Read:0', 'Read', { file_path: 'AGENTS.md' }]),
    );
    const turn = await run({}, { fetch: api.fetch });

    expect(turn.tools).toHaveLength(2);
    expect(String(turn.tools[1]!.result)).toContain('French');
    const ids = toolResults(api.bodies[2]!).map((m) => m.tool_call_id);
    expect(new Set(ids).size).toBe(2);
  });

  it('calls a Sideboard tool through the Sideboard MCP server', async () => {
    const source = fileURLToPath(new URL('../mcp/run-stdio.ts', import.meta.url));
    const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
    const data = join(cwd, '.appdata');
    const api = fakeApi(
      calls([
        'x',
        'mcp__sideboard__present_artifact',
        { type: 'markdown', title: 'Brightsy note', content: '# hi' },
      ]),
      says('Shown.'),
    );
    const turn = await run(
      {
        mcpServers: [
          {
            name: 'sideboard',
            source: 'sideboard',
            command: process.execPath,
            args: ['--import', tsx, source],
            env: { ...injectedSideboardMcpEnv({ threadId: 't1' }), SIDEBOARD_APP_DATA: data },
          },
        ],
      },
      { fetch: api.fetch },
    );

    const names = api.bodies[0]!.tools.map((t) => t.function.name);
    expect(names).toContain('mcp__sideboard__present_artifact');
    expect(names).toContain('mcp__sideboard__ask_user');
    expect(turn.tools).toMatchObject([{ name: 'mcp__sideboard__present_artifact', status: 'done' }]);
    expect(String(toolResults(api.bodies[1]!)[0]!.content)).toContain('Brightsy note');
  }, 60_000);

  it('waits for approval before running a tool, and returns a refusal to the model', async () => {
    const api = fakeApi(calls(['a', 'Bash', { command: 'rm -rf notes.txt' }]), says('Understood, I will not.'));
    const asked: unknown[] = [];
    let answer!: (value: unknown) => void;
    let waiting!: () => void;
    const prompted = new Promise<void>((done) => (waiting = done));
    const running = run(
      {},
      {
        fetch: api.fetch,
        permissionCall: (method, params) => {
          asked.push([method, params]);
          waiting();
          return new Promise((done) => (answer = done));
        },
      },
    );

    await prompted;
    await new Promise((done) => setTimeout(done, 50));
    expect(api.bodies).toHaveLength(1);
    expect(existsSync(join(cwd, 'notes.txt'))).toBe(true);
    expect(asked).toMatchObject([['permission.ask', { threadId: 't1', toolName: 'Bash' }]]);

    answer({ behavior: 'deny', message: 'Not that file.' });
    const turn = await running;

    expect(existsSync(join(cwd, 'notes.txt'))).toBe(true);
    expect(toolResults(api.bodies[1]!)[0]!.content).toBe('Permission denied: Not that file.');
    expect(turn.tools).toMatchObject([{ name: 'Bash', status: 'error' }]);
    expect(turn.text).toBe('Understood, I will not.');
  });

  it('runs the tool once the person allows it', async () => {
    const api = fakeApi(calls(['a', 'Bash', { command: 'rm -rf notes.txt' }]));
    await run({}, { fetch: api.fetch, permissionCall: async () => ({ behavior: 'allow' }) });
    expect(existsSync(join(cwd, 'notes.txt'))).toBe(false);
  });

  it('offers only reading tools in plan mode and refuses a write anyway', async () => {
    const api = fakeApi(calls(['a', 'Write', { file_path: 'new.txt', content: 'x' }]), says('Here is the plan.'));
    await run({ planMode: true, permissionMode: 'plan' }, { fetch: api.fetch });

    expect(api.bodies[0]!.tools.map((t) => t.function.name)).toEqual(['Read', 'Glob', 'Grep']);
    expect(api.bodies[0]!.mode).toBe('plan');
    expect(existsSync(join(cwd, 'new.txt'))).toBe(false);
    expect(toolResults(api.bodies[1]!)[0]!.content).toMatch(/Plan mode/);
  });

  it('stops a running command when the turn is stopped', async () => {
    const stop = new AbortController();
    const api = fakeApi(calls(['a', 'Bash', { command: 'sleep 20; touch late.txt' }]));
    const started = Date.now();
    setTimeout(() => stop.abort(), 1_000);
    const turn = await run({ permissionMode: 'bypassPermissions' }, { fetch: api.fetch, signal: stop.signal });

    expect(turn.exit).toBe(130);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(api.bodies).toHaveLength(1);
    expect(existsSync(join(cwd, 'late.txt'))).toBe(false);
  }, 30_000);

  it('passes the results of the server’s own tools back with ours', async () => {
    const mixed =
      delta({ tool_calls: [{ id: 's1', function: { name: 'get_record', arguments: '{}' } }] }) +
      delta({ tool_call_id: 's1', content: 'RECORD' }) +
      calls(['a', 'Read', { file_path: 'notes.txt' }]);
    const api = fakeApi(mixed);
    const turn = await run({}, { fetch: api.fetch });

    expect(turn.tools).toMatchObject([
      { name: 'get_record', status: 'done', result: 'RECORD' },
      { name: 'Read', status: 'done' },
    ]);
    expect(toolResults(api.bodies[1]!).map((m) => m.name)).toEqual(['get_record', 'Read']);
  });

  it('answers a tool nobody has with an error so the model can go on', async () => {
    const api = fakeApi(calls(['a', 'Teleport', {}]), says('Never mind.'));
    const turn = await run({}, { fetch: api.fetch });
    expect(toolResults(api.bodies[1]!)[0]!.content).toBe('Permission denied: Unknown tool: Teleport');
    expect(turn.exit).toBe(0);
  });

  it('sends an image a tool read as a follow-up message', async () => {
    writeFileSync(join(cwd, 'dot.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
    const api = fakeApi(calls(['a', 'Read', { file_path: 'dot.png' }]));
    await run({}, { fetch: api.fetch });
    const last = api.bodies[1]!.messages.at(-1)!;
    expect(last.role).toBe('user');
    expect(JSON.stringify(last.content)).toContain('data:image/png;base64,');
  });

  it('takes back retracted text', async () => {
    const api = fakeApi(delta({ content: 'Hello there.' }) + delta({ retract_text: ' there' }, 'stop'));
    const turn = await run({}, { fetch: api.fetch });
    expect(turn.text).toBe('Hello.');
  });

  it('refreshes the login once after a 401', async () => {
    const api = fakeApi(new Response('{}', { status: 401 }), says('ok'));
    const turn = await run({}, { fetch: api.fetch, refreshToken: async () => 'fresh' });
    expect(api.tokens).toEqual(['Bearer token', 'Bearer fresh']);
    expect(turn.exit).toBe(0);
  });

  it('fails the turn with the API’s message', async () => {
    const api = fakeApi(new Response(JSON.stringify({ error: { message: 'No credits' } }), { status: 402 }));
    const turn = await run({}, { fetch: api.fetch });
    expect(turn.exit).toBe(1);
    expect(turn.text).toContain('HTTP 402');
    expect(turn.text).toContain('No credits');
  });

  it('keeps one long turn within the request budget, each call with its result', async () => {
    writeFileSync(join(cwd, 'big.txt'), `${'y'.repeat(99)}\n`.repeat(1_000));
    const reads = Array.from({ length: 30 }, (_, i) =>
      calls([`c${i}`, 'Read', { file_path: 'big.txt', offset: i + 1 }]),
    );
    const api = fakeApi(...reads);
    const turn = await run({ prompt: 'read it all' }, { fetch: api.fetch });

    expect(turn.exit).toBe(0);
    for (const body of api.bodies) {
      expect(JSON.stringify(body.messages).length).toBeLessThan(BRIGHTSY_REQUEST_MAX_CHARS + 5_000);
      const ids = body.messages.flatMap((m) =>
        ((m.tool_calls ?? []) as Array<{ id: string }>).map((c) => c.id),
      );
      expect(toolResults(body).map((m) => (m.role === 'tool' ? m.tool_call_id : ''))).toEqual(ids);
    }
    const last = api.bodies.at(-1)!;
    expect(JSON.stringify(last.messages)).toContain('read it all');
    // The newest result is whole.
    expect((toolResults(last).at(-1)!.content as string).length).toBeGreaterThan(20_000);
  });

  it('stops a model that repeats one call with one answer', async () => {
    const again = () => calls(['a', 'Read', { file_path: 'notes.txt' }]);
    const api = fakeApi(again(), again(), again(), again(), again());
    const turn = await run({}, { fetch: api.fetch });
    expect(turn.exit).toBe(1);
    expect(api.bodies).toHaveLength(4);
  });
});
