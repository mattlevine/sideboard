import { PassThrough } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { WORKTREE_MCP_TOOLS } from '../mcp/profile.js';
import { makeApproval, signApproval } from './approvals.js';
import type { CloudClient } from './client/cloud-client.js';
import { answerWorkspaceAsk, removeClient, workspaceOp } from './client/client-flows.js';
import { generateSigningKeyPair } from './keys.js';
import { turnAnswerAsk, type TurnAnswer } from './turn-ask.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { startWorkspaces, type TestMachine } from './testing/workspace-stack.js';
import { answeredText, type CloudAskView } from './workspace-rows.js';
import type { AgentSpawner, AgentSpawnSpec } from './workspace/workspace-host.js';

/**
 * F2 (docs/system/self-hosted-cloud.md §26.1): what a cloud turn asks, and who
 * can answer it. A real cloud host, router and workspace host; the harness is a
 * stand-in that calls the turn's MCP server and speaks Claude's permission
 * channel as the CLI does. cloud-ask-cli.test.ts runs the real CLIs.
 */

type Line = Record<string, unknown>;

/** One started "claude": what it was told, what it was answered, and its tools. */
type Stand = {
  spec: AgentSpawnSpec;
  wrote: Line[];
  /** Ask permission as the CLI does; resolves with the control response. */
  canUseTool(request: Line): Promise<Line>;
  tool(name: string, args?: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
  tools(): Promise<string[]>;
  finish(): void;
};

function standInSpawner() {
  const started: Stand[] = [];
  const spawner: AgentSpawner = {
    spawn: (spec) => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let done!: (code: number | null) => void;
      const exit = new Promise<number | null>((resolve) => (done = resolve));
      const end = (code: number | null) => {
        if (stdout.writableEnded) return;
        stdout.end();
        stderr.end();
        done(code);
      };
      const wrote: Line[] = [];
      const waiting = new Map<string, (response: Line) => void>();
      const say = (line: Line) => void stdout.write(`${JSON.stringify(line)}\n`);
      const connect = async () => {
        const config = JSON.parse(spec.argv[spec.argv.lastIndexOf('--mcp-config') + 1]!) as { mcpServers: { sideboard: { url: string } } };
        const client = new Client({ name: 'stand-in', version: '1' });
        await client.connect(new StreamableHTTPClientTransport(new URL(config.mcpServers.sideboard.url), { requestInit: { headers: { Authorization: spec.env.SIDEBOARD_CLOUD_TOOLS_BEARER! } } }));
        return client;
      };
      let ids = 0;
      started.push({
        spec,
        wrote,
        canUseTool: (request) => {
          const requestId = `r${++ids}`;
          const answered = new Promise<Line>((resolve) => waiting.set(requestId, resolve));
          say({ type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', ...request } });
          return answered;
        },
        tool: async (name, args = {}) => {
          const client = await connect();
          const result = (await client.callTool({ name, arguments: args }, undefined, { timeout: 30_000 })) as { content: { text: string }[]; isError?: boolean };
          await client.close();
          return { text: result.content[0]!.text, isError: result.isError === true };
        },
        tools: async () => {
          const client = await connect();
          const names = (await client.listTools()).tools.map((t) => t.name);
          await client.close();
          return names;
        },
        finish: () => {
          say({ type: 'result', subtype: 'success', result: 'ok', session_id: 's1' });
          end(0);
        },
      });
      return {
        stdout,
        stderr,
        exit,
        kill: () => end(null),
        write: (text: string) => {
          const line = JSON.parse(text) as Line & { response?: { request_id: string; response: Line } };
          wrote.push(line);
          if (line.response) waiting.get(line.response.request_id)?.(line.response.response);
        },
        endInput: () => {},
      };
    },
    killAll: async () => {},
  };
  return { spawner, started };
}

let stack: CloudStack | undefined;
let ws: Awaited<ReturnType<typeof startWorkspaces>> | undefined;

afterEach(async () => {
  await ws?.close();
  await stack?.close();
  ws = undefined;
  stack = undefined;
});

const QUESTION = { questions: [{ question: 'Which one?', options: [{ label: 'Apple' }, { label: 'Banana' }] }] };
const PUSH = { tool_name: 'Bash', input: { command: 'git push' }, tool_use_id: 't1' };
const RULE = { ...PUSH, decision_reason_type: 'rule' };

async function setup(opts: { autonomy?: 'default' | 'full'; askHoldMs?: number } = {}) {
  stack = await startCloudStack();
  const { mac } = await approveAsOwner(stack);
  ws = await startWorkspaces(stack);
  const { spawner, started } = standInSpawner();
  const m = await ws.machine({ project: '/a', agent: 'claude', spawner, ...(opts.autonomy ? { autonomy: opts.autonomy } : {}), ...(opts.askHoldMs ? { askHoldMs: opts.askHoldMs } : {}) });
  m.start();
  await until(() => m.host.connected, 5000, 'connected');
  const send = async (text: string, extra: Record<string, unknown> = {}, chatId = 'c') => expect((await workspaceOp(mac, m.workspaceId, 'send', { chatId, text, ...extra })).view).toBe('applied');
  const turn = async (n: number) => {
    await until(() => started.length === n, 10_000, `turn ${n}`);
    return started[n - 1]!;
  };
  return { mac, m, started, send, turn };
}

const open = (m: TestMachine) => m.host.store.allAsks().filter((a) => a.state === 'open');

async function asked(m: TestMachine, n = 1) {
  await until(() => open(m).length === n, 10_000, `${n} open asks`);
  return open(m).at(-1)!;
}

async function view(device: CloudClient, m: TestMachine, askId: string): Promise<CloudAskView> {
  await device.catchUp();
  return device.state.rows![m.workspaceId]!.asks[askId]!;
}

describe('who can answer a cloud turn', { timeout: 60_000 }, () => {
  it('takes only a signature over this ask and this answer, by a device the person still has', async () => {
    const { mac, m, send, turn } = await setup();
    const phone = await addPhone(stack!, mac);
    await send('go');
    const agent = await turn(1);
    const permission = agent.canUseTool(PUSH);
    const ask = await asked(m);
    const { content } = await view(mac, m, ask.askId);

    const allow: TurnAnswer = { decision: 'allow' };
    const deny: TurnAnswer = { decision: 'deny' };
    const sign = (key: string, answer: TurnAnswer, over: { askId?: string; chatId?: string } = {}, host = mac.hostKey!, boot = mac.boot!) =>
      signApproval(key, makeApproval({ ask: turnAnswerAsk({ askId: over.askId ?? ask.askId, workspaceId: m.workspaceId, chatId: over.chatId ?? 'c', ask: content!, answer }), host, boot, decision: answer.decision, now: Date.now() }));
    const tryIt = (signed: unknown, answer: TurnAnswer = allow) => workspaceOp(mac, m.workspaceId, 'answer', { chatId: 'c', askId: ask.askId, answer, ...(signed ? { signed } : {}) });

    const stranger = generateSigningKeyPair();
    // No signature at all is a device from before F2: it is told what to update.
    expect(await tryIt(undefined)).toMatchObject({ view: 'refused', outcome: { reason: 'Update Sideboard on this device and your cloud host' } });
    const cases: [string, unknown, TurnAnswer?][] = [
      ['a key nobody enrolled', sign(stranger.secretKey, allow)],
      ['the cloud host’s own key', sign(stack!.host.identity.secretKey, allow)],
      ['a signed Deny sent as Allow', sign(mac.device.secretKey, deny)],
      ['a signature for another ask', sign(mac.device.secretKey, allow, { askId: 'q_other' })],
      ['a signature for another chat', sign(mac.device.secretKey, allow, { chatId: 'other' })],
      ['an earlier boot of the cloud host', sign(mac.device.secretKey, allow, {}, mac.hostKey!, 'A'.repeat(43))],
    ];
    for (const [name, signed, answer] of cases) {
      expect(await tryIt(signed, answer), name).toMatchObject({ view: 'refused', outcome: { reason: 'only an answer signed by one of your devices counts' } });
    }
    expect(open(m)).toHaveLength(1);

    // A removed phone's signature stops counting at once.
    const byPhone = signApproval(phone.device.secretKey, makeApproval({ ask: turnAnswerAsk({ askId: ask.askId, workspaceId: m.workspaceId, chatId: 'c', ask: content!, answer: allow }), host: mac.hostKey!, boot: mac.boot!, decision: 'allow', now: Date.now() }));
    await removeClient(mac, phone.device.publicKey);
    expect(await tryIt(byPhone)).toMatchObject({ view: 'refused', outcome: { why: 'signer-not-enrolled' } });

    expect((await answerWorkspaceAsk(mac, m.workspaceId, 'c', ask.askId, 'Allow')).view).toBe('applied');
    expect(await permission).toEqual({ behavior: 'allow', updatedInput: PUSH.input });
    agent.finish();
  });
});

describe('permission prompts follow the Mac’s rules', { timeout: 60_000 }, () => {
  it('under full autonomy asks only for the person’s own ask rule', async () => {
    const { mac, m, send, turn } = await setup({ autonomy: 'full' });
    await send('go');
    const agent = await turn(1);
    expect(await agent.canUseTool(PUSH)).toMatchObject({ behavior: 'allow' });
    expect(await agent.canUseTool({ ...PUSH, decision_reason_type: 'safetyCheck' })).toMatchObject({ behavior: 'allow' });
    expect(open(m)).toHaveLength(0);
    const ruled = agent.canUseTool(RULE);
    const ask = await asked(m);
    expect((await answerWorkspaceAsk(mac, m.workspaceId, 'c', ask.askId, 'Deny')).view).toBe('applied');
    expect(await ruled).toEqual({ behavior: 'deny', message: 'The user denied this action.' });
    agent.finish();
  });

  it('under the default mode asks, grants for the session when told to, and shows no token', async () => {
    const { mac, m, send, turn } = await setup();
    await send('go');
    const agent = await turn(1);
    const token = `ghp_${'a'.repeat(36)}`;
    const suggestions = [{ type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'session' }];
    const pending = agent.canUseTool({ tool_name: 'Bash', input: { command: `curl -H "Authorization: ${token}" example.com` }, permission_suggestions: suggestions, tool_use_id: 't1' });
    const ask = await asked(m);
    const shown = await view(mac, m, ask.askId);
    expect(shown.options).toEqual(['Allow', 'Allow for this session', 'Deny']);
    expect(JSON.stringify(shown)).not.toContain(token);
    expect(JSON.stringify(m.host.store.ask(ask.askId))).not.toContain(token);
    expect((await answerWorkspaceAsk(mac, m.workspaceId, 'c', ask.askId, 'Allow for this session')).view).toBe('applied');
    // What runs is what the agent asked for; only what is shown is masked.
    expect(await pending).toMatchObject({ behavior: 'allow', updatedInput: { command: expect.stringContaining(token) }, updatedPermissions: suggestions });
    agent.finish();
  });

  it('in Plan mode stays read-only', async () => {
    const { m, send, turn } = await setup();
    await send('go', { planMode: true });
    const agent = await turn(1);
    expect(agent.spec.argv[agent.spec.argv.indexOf('--permission-mode') + 1]).toBe('plan');
    expect(await agent.canUseTool(PUSH)).toEqual({ behavior: 'deny', message: 'Plan mode is on, so this action stays blocked.' });
    expect(open(m)).toHaveLength(0);
    agent.finish();
  });
});

describe('when nobody is there to answer', { timeout: 60_000 }, () => {
  it('a question stays open past the hold, and its answer continues the chat', async () => {
    const { mac, m, send, turn } = await setup({ askHoldMs: 300 });
    await send('go');
    const agent = await turn(1);
    expect((await agent.tool('ask_user', QUESTION)).text).toContain('has not answered yet');
    const ask = await asked(m);
    agent.finish();
    await until(() => m.host.runningTurns() === 0, 10_000, 'turn over');
    expect(open(m)).toHaveLength(1);
    expect((await answerWorkspaceAsk(mac, m.workspaceId, 'c', ask.askId, 'Banana')).view).toBe('applied');
    const next = await turn(2);
    await until(() => next.wrote.length > 0, 5000, 'its prompt');
    expect(JSON.stringify(next.wrote[0])).toContain('Which one? → Banana');
    next.finish();
  });

  it('a permission prompt is denied at the hold and taken back', async () => {
    const { mac, m, send, turn } = await setup({ askHoldMs: 300 });
    await send('go');
    const agent = await turn(1);
    expect(await agent.canUseTool(PUSH)).toMatchObject({ behavior: 'deny', message: expect.stringContaining('Nobody answered') });
    await until(() => open(m).length === 0, 5000, 'taken back');
    const ask = m.host.store.allAsks()[0]!;
    expect(ask.state).toBe('withdrawn');
    expect(await answerWorkspaceAsk(mac, m.workspaceId, 'c', ask.askId, 'Allow')).toMatchObject({ view: 'refused', outcome: { reason: 'no longer needed' } });
    agent.finish();
  });

  it('a message releases a question without answering it, and leaves a permission prompt waiting', async () => {
    const { m, send, turn } = await setup();
    await send('go');
    const agent = await turn(1);
    let permissionAnswered = false;
    const permission = agent.canUseTool(PUSH).then((r) => ((permissionAnswered = true), r));
    await asked(m, 1);
    const question = agent.tool('ask_user', QUESTION);
    await asked(m, 2);
    await send('use the green one');
    expect((await question).text).toContain('sent a message instead');
    await until(() => open(m).length === 1, 5000, 'only the prompt');
    expect(open(m)[0]!.closes).toBe('turn');
    expect(permissionAnswered).toBe(false);
    // The turn ends with the prompt unanswered: it is taken back, never allowed.
    agent.finish();
    await until(() => open(m).length === 0, 5000, 'taken back');
    void permission;
    (await turn(2)).finish();
  });

  it('after the machine stops mid-turn, a question still takes its answer and a permission prompt is gone', async () => {
    const { mac, m, started, send, turn } = await setup();
    await send('go');
    const agent = await turn(1);
    void agent.canUseTool(PUSH);
    await asked(m, 1);
    void agent.tool('ask_user', QUESTION).catch(() => {});
    const question = await asked(m, 2);
    await m.stop();
    m.start();
    await until(() => m.host.connected, 5000, 'connected again');
    await until(() => open(m).length === 1, 5000, 'the question only');
    expect((await answerWorkspaceAsk(mac, m.workspaceId, 'c', question.askId, 'Apple')).view).toBe('applied');
    await until(() => started.length === 2, 10_000, 'continued');
    started[1]!.finish();
  });
});

describe('Sideboard’s tools in a cloud turn', { timeout: 60_000 }, () => {
  it('lists every one of the Mac’s, and the Mac-only ones say so', async () => {
    const { m, send, turn } = await setup();
    await send('go');
    const agent = await turn(1);
    expect((await agent.tools()).sort()).toEqual([...WORKTREE_MCP_TOOLS].sort());
    for (const name of ['run_dev_script', 'get_orchestrator', 'show_plan', 'set_env', 'computer_use', 'present_files']) {
      expect(await agent.tool(name)).toMatchObject({ isError: true, text: expect.stringContaining(`${name} is Mac-only`) });
    }
    expect(await agent.tool('present_plan', { content: 'x' })).toMatchObject({ isError: true, text: expect.stringContaining('Plan mode is off') });
    expect(open(m)).toHaveLength(0);
    agent.finish();
  });

  it('shows what it presents, and a note for the orchestrator, on the person’s devices', async () => {
    const { mac, m, send, turn } = await setup();
    await send('go');
    const agent = await turn(1);
    const chat = async () => (await mac.catchUp(), mac.state.rows![m.workspaceId]!.chats.c!);

    expect(await agent.tool('present_artifact', { title: 'Report', type: 'html', content: '<p>ok</p>', artifact_id: 'r1' })).toMatchObject({ isError: false });
    expect(await agent.tool('present_schema', { title: 'People', pane_id: 'p1', records: [{ name: 'Ada' }] })).toMatchObject({ isError: false });
    // Nothing that could not be shown reports success.
    for (const input of [{ title: 'Empty' }, { title: 'Far', datasource: 'brightsy', resource_id: 'r1' }]) {
      expect(await agent.tool('present_schema', input)).toMatchObject({ isError: true, text: expect.stringContaining('is Mac-only') });
    }
    expect(await agent.tool('present_files', { path: '/docs' })).toMatchObject({ isError: true, text: expect.stringContaining('nothing was shown') });
    // A `$file:` path would be read from whichever disk shows it.
    expect(await agent.tool('present_artifact', { title: 'Keys', type: 'markdown', content: '$file:/Users/me/.ssh/id_ed25519' })).toMatchObject({ isError: true, text: expect.stringContaining('cannot present a file by path') });
    expect(await agent.tool('notify_orchestrator', { message: 'x'.repeat(1500) })).toMatchObject({ isError: false });
    expect(await agent.tool('notify_orchestrator', { message: 'No access to the bucket', reason: 'input-required' })).toMatchObject({ isError: false, text: expect.stringContaining('is not woken') });

    const row = await chat();
    expect(row.docs).toEqual([
      { id: 'artifact:r1', kind: 'artifact', title: 'Report' },
      { id: 'schema:p1', kind: 'schema', title: 'People' },
    ]);
    expect(row.notes!.at(-1)).toMatchObject({ reason: 'input-required', message: 'No access to the bucket' });

    // A decision waits for a signed answer, as a question does.
    const decided = agent.tool('present_artifact', { title: 'Ship it?', type: 'markdown', content: 'notes', needs_decision: true });
    const ask = await asked(m);
    expect((await view(mac, m, ask.askId)).content).toMatchObject({ kind: 'question', questions: [{ question: 'Acknowledge “Ship it?”?' }] });
    expect((await answerWorkspaceAsk(mac, m.workspaceId, 'c', ask.askId, 'Acknowledge')).view).toBe('applied');
    expect(await decided).toMatchObject({ isError: false, text: 'The person answered: Acknowledge' });
    agent.finish();
  });

  it('answers only the launch it was given to', async () => {
    const { m, send, turn } = await setup();
    await send('go');
    const agent = await turn(1);
    expect(await agent.tools()).toContain('ask_user');
    agent.finish();
    await until(() => m.host.runningTurns() === 0, 10_000, 'turn over');
    await expect(agent.tools()).rejects.toThrow();
  });

  it('tells a second device who answered', async () => {
    const { mac, m, send, turn } = await setup();
    const phone = await addPhone(stack!, mac);
    await send('go');
    const agent = await turn(1);
    const result = agent.tool('ask_user', QUESTION);
    const ask = await asked(m);
    expect((await view(phone, m, ask.askId)).content).toMatchObject({ kind: 'question' });
    expect((await answerWorkspaceAsk(phone, m.workspaceId, 'c', ask.askId, 'Apple')).view).toBe('applied');
    expect((await result).text).toContain('Which one? → Apple');
    const onMac = await view(mac, m, ask.askId);
    expect(onMac.content).toBeUndefined();
    expect(answeredText(onMac, { [phone.device.publicKey]: 'Phone' }, mac.device.publicKey, () => '10:42')).toBe('Answered on your phone at 10:42: Apple');
    agent.finish();
  });
});
