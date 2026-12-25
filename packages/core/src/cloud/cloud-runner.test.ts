import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONTEXT_COMPACT_CHARS } from '../composer/context-compact.js';
import { estimateThreadChars } from '../composer/context-estimate.js';
import { Orchestrator } from '../orchestrator/orchestrator.js';
import { updateAgentExecutable } from '../store/app-settings.js';
import { createEmptyThread, readThread, writeThread } from '../store/thread-store.js';
import type { Autonomy, Thread, ThreadMessage } from '../types/thread.js';
import type { CloudClient } from './client/cloud-client.js';
import { workspaceOp } from './client/client-flows.js';
import { canary, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { startWorkspaces, type TestMachine } from './testing/workspace-stack.js';
import type { TranscriptPage } from './workspace/transcript-page.js';
import type { AgentSpawner } from './workspace/workspace-host.js';

/**
 * A cloud chat runs on core's thread runner
 * (docs/system/self-hosted-cloud.md §26.1). The same harness output is played
 * to a chat on the Mac and to one in a cloud workspace (a real cloud host,
 * router and workspace host; only the harness process is a stand-in), and what
 * each stores and does is compared.
 */

type Agent = 'claude' | 'codex';

const line = (o: unknown) => JSON.stringify(o);
const claudeAssistant = (id: string, ...content: unknown[]) => line({ type: 'assistant', message: { id, content, usage: { input_tokens: 10, output_tokens: 5 } } });
const claudeResult = (id: string, content: string, isError = false) => line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] } });

/** One turn of each CLI: text, a command, an edit (a diff), a failed command, more text, usage. */
const OUTPUT: Record<Agent, { session: string; lines: string[] }> = {
  claude: {
    session: 'sess-1',
    lines: [
      line({ type: 'system', subtype: 'init', session_id: 'sess-1' }),
      line({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Looking.' } } }),
      claudeAssistant('m1', { type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }),
      claudeResult('t1', 'a.txt'),
      claudeAssistant('m2', { type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: 'a.txt', old_string: 'one', new_string: 'two' } }),
      claudeResult('t2', 'edited'),
      claudeAssistant('m3', { type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'false' } }),
      claudeResult('t3', 'exit 1', true),
      claudeAssistant('m4', { type: 'text', text: 'Done.' }),
      line({ type: 'result', subtype: 'success', result: 'Done.', session_id: 'sess-1', total_cost_usd: 0.01, usage: { input_tokens: 40, output_tokens: 20 } }),
    ],
  },
  codex: {
    session: 'cdx-1',
    lines: [
      line({ type: 'thread.started', thread_id: 'cdx-1' }),
      line({ type: 'turn.started' }),
      line({ type: 'item.completed', item: { id: 'i0', type: 'agent_message', text: 'Looking.' } }),
      line({ type: 'item.started', item: { id: 'i1', type: 'command_execution', command: 'ls', status: 'in_progress' } }),
      line({ type: 'item.completed', item: { id: 'i1', type: 'command_execution', command: 'ls', aggregated_output: 'a.txt', exit_code: 0, status: 'completed' } }),
      line({ type: 'item.completed', item: { id: 'i2', type: 'file_change', changes: [{ path: 'a.txt', kind: 'update' }], status: 'completed' } }),
      line({ type: 'item.completed', item: { id: 'i3', type: 'command_execution', command: 'false', exit_code: 1, status: 'failed' } }),
      line({ type: 'item.completed', item: { id: 'i4', type: 'agent_message', text: 'Done.' } }),
      line({ type: 'turn.completed', usage: { input_tokens: 40, cached_input_tokens: 0, output_tokens: 20 } }),
    ],
  },
};

/** The messages without clocks: what the two runners must agree on. */
function comparable(messages: ThreadMessage[]): unknown {
  return JSON.parse(JSON.stringify(messages, (key, value: unknown) => (/^(ts|durationMs|startedAt|updatedAt|endedAt|finishedAt)$/.test(key) ? undefined : value)));
}

/** A chat to drive, on the Mac or in a cloud workspace. */
type Chat = {
  send(text: string): Promise<void>;
  /** The Stop button: the queue is kept. */
  stop(): Promise<void>;
  /** Let the oldest running harness print its output and exit. */
  finish(): void;
  /** The command line of each harness started, in order. */
  argv(): string[][];
  thread(): Thread;
};

/** The person's message in each start: the Mac's prompt also carries its workspace playbook above it. */
const prompts = (chat: Chat, agent: Agent) => chat.argv().map((a) => (agent === 'claude' ? a[a.indexOf('-p') + 1]! : a.at(-1)!).trim().split(/\s+/).at(-1)!);
const snapshot = (chat: Chat, agent: Agent) => ({ started: prompts(chat, agent), queue: chat.thread().queue, status: chat.thread().status });

let stack: CloudStack | undefined;
let ws: Awaited<ReturnType<typeof startWorkspaces>> | undefined;
const cleanups: (() => void)[] = [];

afterEach(async () => {
  await ws?.close();
  await stack?.close();
  ws = undefined;
  stack = undefined;
  for (const c of cleanups.splice(0).reverse()) c();
  vi.unstubAllEnvs();
});

const temp = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), `sb-runner-${name}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** A local chat whose CLI is a script: it records its arguments, waits to be let go, then prints the turn. */
function macChat(agent: Agent, autonomy: Autonomy = 'default', hold = false): Chat {
  const dir = temp('mac');
  vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'app'));
  writeFileSync(join(dir, 'out'), `${OUTPUT[agent].lines.join('\n')}\n`);
  const cli = join(dir, agent);
  writeFileSync(
    cli,
    `#!${process.execPath}
const fs = require('node:fs');
const dir = ${JSON.stringify(dir)};
const n = fs.readdirSync(dir).filter((f) => f.startsWith('argv-')).length;
fs.writeFileSync(dir + '/argv-' + String(n).padStart(3, '0'), JSON.stringify(process.argv.slice(2)));
const go = () => ${hold} && !fs.existsSync(dir + '/go-' + n) ? setTimeout(go, 20) : process.stdout.write(fs.readFileSync(dir + '/out'));
go();
`,
  );
  chmodSync(cli, 0o755);
  updateAgentExecutable(agent, cli);
  const checkout = join(dir, 'checkout');
  execFileSync('git', ['init', '-q', '-b', 'main', checkout]);
  execFileSync('git', ['-C', checkout, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init']);
  const thread = createEmptyThread({ title: 'c', sourceType: 'branch', sourceRef: 'main', branchName: 'main', worktreePath: checkout, repoPath: checkout, agent, autonomy });
  writeThread(thread);
  const orch = new Orchestrator();
  cleanups.push(() => orch.stop(thread.id, { clearQueue: true }));
  let finished = 0;
  return {
    send: async (text) => void (await orch.send(thread.id, text, { followUp: 'queue' })),
    stop: async () => void orch.stop(thread.id, { clearQueue: false, notifyParent: false }),
    finish: () => {
      // Released in order; a stopped turn's process is already gone, so release the newest.
      finished = readdirSync(dir).filter((f) => f.startsWith('argv-')).length - 1;
      writeFileSync(join(dir, `go-${finished}`), '');
    },
    argv: () =>
      readdirSync(dir)
        .filter((f) => f.startsWith('argv-'))
        .sort()
        .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8') || '[]') as string[]),
    thread: () => readThread(thread.id)!,
  };
}

/** A stand-in process for the workspace host: the same output, on the same cue. `output` gives the nth turn's own lines. */
function fakeSpawner(agent: Agent, hold: boolean, output: (n: number) => string[] = () => OUTPUT[agent].lines) {
  const spawned: { argv: string[]; prompt?: string; finish(): void; say(some: number): void }[] = [];
  const spawner: AgentSpawner = {
    spawn: (spec) => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let done!: (code: number | null) => void;
      const exit = new Promise<number | null>((resolve) => (done = resolve));
      const end = (output: string, code: number | null) => {
        if (stdout.writableEnded) return;
        stdout.end(output);
        stderr.end();
        done(code);
      };
      const lines = output(spawned.length + 1);
      const finish = () => end(`${lines.join('\n')}\n`, 0);
      /** Print some of the turn, after what was printed before, and stay running. */
      let said = 0;
      const say = (some: number) => {
        stdout.write(`${lines.slice(said, some).join('\n')}\n`);
        said = some;
      };
      const started: (typeof spawned)[number] = { argv: spec.argv, finish, say };
      spawned.push(started);
      if (!hold) finish();
      // A cloud Claude turn gets its prompt as the first message on its permission channel, not on the command line.
      const write = (text: string) => void (started.prompt ??= (JSON.parse(text) as { message: { content: string } }).message.content);
      return { stdout, stderr, exit, kill: () => end('', null), ...(spec.duplex ? { write, endInput: () => {} } : {}) };
    },
    killAll: async () => {},
  };
  return { spawner, spawned };
}

async function cloudChat(agent: Agent, autonomy: Autonomy = 'default', hold = false, output?: (n: number) => string[]) {
  stack = await startCloudStack();
  const { mac, result } = await approveAsOwner(stack, [{ id: 'env:/a:K', project: '/a', name: 'K', kind: 'env', version: 1, value: canary(), cloudOnly: true, cloudOnlyConfirmed: true }]);
  expect(result.ok).toBe(true);
  ws = await startWorkspaces(stack);
  const { spawner, spawned } = fakeSpawner(agent, hold, output);
  const m = await ws.machine({ project: '/a', agent, autonomy, spawner });
  m.start();
  await until(() => m.host.connected, 5000, 'connected');
  return { chat: cloudDriver(mac, m, spawned), machine: m, client: mac, spawned };
}

const recordPath = (m: TestMachine) => join(m.dir, 'store', 'app', 'threads', 'c.json');
const record = (m: TestMachine) => JSON.parse(readFileSync(recordPath(m), 'utf8')) as Thread;

function cloudDriver(client: CloudClient, m: TestMachine, spawned: { argv: string[]; prompt?: string; finish(): void }[]): Chat {
  return {
    send: async (text) => {
      const sent = await workspaceOp(client, m.workspaceId, 'send', { chatId: 'c', text });
      expect(sent.view).toBe('applied');
    },
    stop: async () => {
      const turnId = m.host.store.chat('c')!.turns.at(-1)!.turnId;
      const stopped = await workspaceOp(client, m.workspaceId, 'stop', { chatId: 'c', turnId });
      expect(stopped.view).toBe('applied');
    },
    finish: () => spawned.at(-1)!.finish(),
    // In the Mac's shape: the prompt right after `-p`.
    argv: () => spawned.map((s) => s.argv.slice(1)).map((argv, i) => (spawned[i]!.prompt === undefined ? argv : argv.toSpliced(argv.indexOf('-p') + 1, 0, spawned[i]!.prompt!))),
    thread: () => (existsSync(recordPath(m)) ? record(m) : ({ queue: [], messages: [], status: 'idle' } as unknown as Thread)),
  };
}

/** A turn with a tool call big enough that a few of them pass the compaction size. */
const bigTurn = (n: number) => [
  line({ type: 'system', subtype: 'init', session_id: 'sess-1' }),
  claudeAssistant(`m${n}a`, { type: 'tool_use', id: `t${n}`, name: 'Write', input: { file_path: `f${n}.txt`, content: `input-${n} ${'x'.repeat(60_000)}` } }),
  claudeResult(`t${n}`, `result-${n};`),
  claudeAssistant(`m${n}b`, { type: 'text', text: `reply-${n};` }),
  line({ type: 'result', subtype: 'success', result: `reply-${n};`, session_id: 'sess-1' }),
];

const answered = (chat: Chat, n: number) => () => chat.thread().messages.filter((x) => x.role === 'agent').length === n && chat.thread().status !== 'running';

/** Two turns, the second resuming the first's session. */
async function twoTurns(chat: Chat) {
  await chat.send('fix it');
  await until(answered(chat, 1), 15_000, 'first reply');
  await chat.send('and again');
  await until(answered(chat, 2), 15_000, 'second reply');
  return { messages: comparable(chat.thread().messages), sessionId: chat.thread().sessionId, argv: chat.argv() };
}

describe('a cloud chat on the core thread runner', { timeout: 60_000 }, () => {
  it.each(['claude', 'codex'] as const)('%s: stores the same messages, tool calls, results and diffs as a Mac chat given the same output', async (agent) => {
    const onMac = await twoTurns(macChat(agent));
    const { chat, machine } = await cloudChat(agent);
    const inCloud = await twoTurns(chat);

    expect(inCloud.messages).toEqual(onMac.messages);
    expect(inCloud.sessionId).toBe(OUTPUT[agent].session);
    expect(onMac.sessionId).toBe(OUTPUT[agent].session);
    // Not vacuous: the reply carries its tool calls, their results, the failure and the edit.
    const reply = chat.thread().messages[1]!;
    const tools = (reply.parts ?? []).flatMap((p) => (p.type === 'tool' ? [p] : []));
    expect(tools.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(tools)).toContain('a.txt');
    expect(tools.some((t) => t.status === 'error')).toBe(true);
    expect(reply.text).toContain('Done.');
    // The second turn resumes the first's session, on both.
    for (const run of [onMac, inCloud]) expect(run.argv[1]).toContain(OUTPUT[agent].session);

    // Also after the host starts again (a sleep): the record and the session are on the volume.
    await machine.stop();
    machine.start();
    await until(() => machine.host.connected, 5000, 'connected again');
    await chat.send('once more');
    await until(answered(chat, 3), 15_000, 'third reply');
    expect(chat.argv()[2]).toContain(OUTPUT[agent].session);

    // What a client reads is the Mac's message shape.
    const page = machine.host.store.transcript('c');
    expect(comparable(page)).toEqual(comparable(chat.thread().messages));
  });

  it.each(['claude', 'codex'] as const)('%s: Stop keeps the queue and the next message waits behind it, as on the Mac', async (agent) => {
    const scenario = async (chat: Chat) => {
      const seen: ReturnType<typeof snapshot>[] = [];
      const note = async (label: string, ready: () => boolean) => {
        await until(ready, 15_000, label);
        seen.push(snapshot(chat, agent));
      };
      const started = (n: number) => () => chat.argv().length === n && chat.argv().at(-1)!.length > 0;
      await chat.send('one');
      await note('one is running', started(1));
      await chat.send('two');
      await chat.send('three');
      await note('two and three wait', () => chat.thread().queue.length === 2);
      await chat.stop();
      await note('stopped', () => chat.thread().status === 'stopped');
      // Nothing starts by itself after a Stop.
      await new Promise((r) => setTimeout(r, 500));
      seen.push(snapshot(chat, agent));
      await chat.send('four');
      await note('the older message runs first', started(2));
      chat.finish();
      await note('then the next', started(3));
      chat.finish();
      await note('then the last', started(4));
      chat.finish();
      await note('idle', () => chat.thread().status !== 'running' && chat.thread().queue.length === 0);
      return seen;
    };
    const onMac = await scenario(macChat(agent, 'default', true));
    const { chat } = await cloudChat(agent, 'default', true);
    const inCloud = await scenario(chat);
    expect(inCloud).toEqual(onMac);
    expect(inCloud[3]).toEqual({ started: ['one'], queue: ['two', 'three'], status: 'stopped' });
    expect(inCloud.at(-1)!.started).toEqual(['one', 'two', 'three', 'four']);
  });

  it('leaves a message queued behind a turn the machine stopped mid-way, until the next send', async () => {
    const { chat, machine } = await cloudChat('claude', 'default', true);
    await chat.send('one');
    await until(() => chat.argv().length === 1, 15_000, 'one is running');
    await chat.send('two');
    await until(() => chat.thread().queue.length === 1, 15_000, 'two waits');

    await machine.stop();
    machine.start();
    await until(() => machine.host.connected && chat.thread().status === 'stopped', 15_000, 'recovered');
    await new Promise((r) => setTimeout(r, 500));
    expect(snapshot(chat, 'claude')).toEqual({ started: ['one'], queue: ['two'], status: 'stopped' });
    // It had printed nothing yet, so there is no reply to keep.
    expect(chat.thread().messages.map((m) => m.role)).toEqual(['user']);

    await chat.send('three');
    await until(() => chat.argv().length === 2, 15_000, 'the queue runs');
    expect(snapshot(chat, 'claude')).toEqual({ started: ['one', 'two'], queue: ['three'], status: 'running' });
  });

  it('keeps the reply so far in the transcript when the machine stops mid-turn', async () => {
    const { chat, machine, spawned } = await cloudChat('claude', 'default', true);
    await chat.send('fix it');
    await until(() => spawned.length === 1, 15_000, 'running');
    // The text, a finished command, and an edit still running.
    spawned[0]!.say(5);
    await until(() => JSON.stringify(machine.host.store.transcript('c')).includes('old_string'), 15_000, 'partial reply');
    const live = machine.host.store.transcript('c')[1]!;
    // On the volume while the turn still runs, which is all a crash leaves.
    const log = join(machine.dir, 'store', 'app', 'replies', 'c.jsonl');
    expect(readFileSync(log, 'utf8')).toContain('old_string');
    expect(chat.thread().messages).toHaveLength(1);

    await machine.stop();
    // A crash can tear the line being written.
    appendFileSync(log, '{"type":"stdout","da');
    machine.start();
    await until(() => machine.host.connected && chat.thread().status === 'stopped', 15_000, 'recovered');

    const messages = machine.host.store.transcript('c');
    expect(messages.map((m) => m.role)).toEqual(['user', 'agent']);
    expect(messages[1]!.text).toBe(live.text);
    expect(messages[1]!.text).toContain('Looking.');
    expect(messages[1]!.parts?.flatMap((p) => (p.type === 'tool' ? [[p.name, p.status, p.result]] : []))).toEqual([
      ['Bash', 'done', 'a.txt'],
      // As a stop on the Mac leaves a tool that never finished.
      ['Edit', 'done', undefined],
    ]);
    expect(existsSync(log)).toBe(false);

    // Once only, however often the machine starts.
    await machine.stop();
    machine.start();
    await until(() => machine.host.connected, 5000, 'connected again');
    expect(machine.host.store.transcript('c')).toHaveLength(2);
  });

  it('restores a long message whole, though the live view keeps only its tail', async () => {
    const long = `start-of-message ${'y'.repeat(40_000)} end-of-message`;
    const output = () => [line({ type: 'thread.started', thread_id: 'cdx-1' }), line({ type: 'turn.started' }), line({ type: 'item.completed', item: { id: 'i0', type: 'agent_message', text: long } })];
    const { chat, machine, spawned } = await cloudChat('codex', 'default', true, output);
    await chat.send('explain');
    await until(() => spawned.length === 1, 15_000, 'running');
    spawned[0]!.say(3);
    await until(() => JSON.stringify(machine.host.store.transcript('c')).includes('end-of-message'), 15_000, 'partial reply');

    await machine.stop();
    machine.start();
    await until(() => machine.host.connected && chat.thread().status === 'stopped', 15_000, 'recovered');

    const reply = chat.thread().messages[1]!;
    expect(reply.text).toHaveLength(long.length);
    expect(reply.text).toBe(long);
  });

  it('restores each step with its own start and end times', async () => {
    const { chat, machine, spawned } = await cloudChat('claude', 'default', true);
    await chat.send('fix it');
    await until(() => spawned.length === 1, 15_000, 'running');
    const seen = () => JSON.stringify(machine.host.store.transcript('c'));
    const pause = () => new Promise((r) => setTimeout(r, 200));
    /** Print up to line `some`, and say when the runner had it: after `from`, before `to`. */
    const step = async (some: number, mark: string) => {
      await pause();
      const from = Date.now();
      spawned[0]!.say(some);
      await until(() => seen().includes(mark), 15_000, mark);
      return { from, to: Date.now() };
    };
    const lsCalled = await step(3, '"command":"ls"');
    const lsDone = await step(4, 'a.txt');
    const editCalled = await step(5, 'old_string');

    await machine.stop();
    await pause();
    machine.start();
    await until(() => machine.host.connected && chat.thread().status === 'stopped', 15_000, 'recovered');

    const [ls, edit] = chat.thread().messages[1]!.parts!.filter((p) => p.type === 'tool');
    const within = (at: number | undefined, when: { from: number; to: number }) => {
      expect(at).toBeGreaterThanOrEqual(when.from);
      expect(at).toBeLessThanOrEqual(when.to);
    };
    within(ls!.startedAt, lsCalled);
    within(ls!.updatedAt, lsDone);
    within(edit!.startedAt, editCalled);
    within(edit!.updatedAt, editCalled);
    within(Date.parse(chat.thread().messages[1]!.ts), editCalled);
  });

  it('keeps every message and tool result past the compaction size, in the transcript pages and the archive copy', async () => {
    const turns = 9;
    const { chat, machine } = await cloudChat('claude', 'default', false, bigTurn);
    for (let n = 1; n <= turns; n++) {
      await chat.send(`message-${n};`);
      // Not a count of replies: a compacting runner would drop some and never reach it.
      await until(() => chat.thread().messages.at(-1)?.text === `reply-${n};` && chat.thread().status !== 'running', 15_000, `reply ${n}`);
    }
    const stored = chat.thread().messages;
    const read = async (what: 'transcript' | 'freeze' | 'archive-page', offset?: number, before?: number) => (await ws!.workspaces.read(machine.workspaceId, what, 'c', offset, before))!;

    // Page back from the newest, as a client would.
    const paged: ThreadMessage[] = [];
    let pages = 0;
    for (let before: number | undefined, more = true; more; pages++) {
      const page = (await read('transcript', undefined, before)) as unknown as TranscriptPage;
      paged.unshift(...page.messages);
      ({ more, from: before } = page);
    }

    // The copy a device keeps before archive deletes the volume.
    const frozen = (await read('freeze')) as { total: number };
    let copy = '';
    while (copy.length < frozen.total) copy += ((await read('archive-page', copy.length)) as { chunk: string }).chunk;
    const [kept] = JSON.parse(copy) as { transcript: ThreadMessage[] }[];

    for (const messages of [paged, kept!.transcript]) {
      const json = JSON.stringify(messages);
      for (let n = 1; n <= turns; n++) for (const mark of [`message-${n};`, `input-${n} `, `result-${n};`, `reply-${n};`]) expect(json, mark).toContain(mark);
      expect(messages).toEqual(stored);
    }
    // Not vacuous: past where the Mac compacts, and more than one page.
    expect(estimateThreadChars(stored)).toBeGreaterThan(CONTEXT_COMPACT_CHARS);
    expect(pages).toBeGreaterThan(1);
  });

  it.each([
    ['claude', 'default'],
    ['claude', 'full'],
    ['codex', 'default'],
    ['codex', 'full'],
  ] as const)('%s: a %s-autonomy chat starts with the Mac chat’s permission flags', async (agent, autonomy) => {
    const flags = (argv: string[]) => ({
      mode: argv.includes('--permission-mode') ? argv[argv.indexOf('--permission-mode') + 1] : null,
      skip: argv.includes('--dangerously-skip-permissions'),
      sandbox: argv.includes('--sandbox') ? argv[argv.indexOf('--sandbox') + 1] : null,
      approval: argv.filter((a) => a.startsWith('approval_policy=')),
    });
    const mac = macChat(agent, autonomy);
    await mac.send('go');
    await until(answered(mac, 1), 15_000, 'mac reply');
    const onMac = flags(mac.argv()[0]!);
    const { chat } = await cloudChat(agent, autonomy);
    await chat.send('go');
    await until(answered(chat, 1), 15_000, 'cloud reply');
    expect(flags(chat.argv()[0]!)).toEqual(onMac);
  });

  it('a stopped workspace host acts on nothing still in flight to it', async () => {
    const { machine } = await cloudChat('claude');
    const lease = join(machine.dir, 'lease.json');
    await until(() => existsSync(lease), 5000, 'first lease');
    // Sent before the host stops, so the closing socket still delivers it.
    ws!.workspaces.renewLeases();
    await machine.stop();
    // Teardown removes the machine's folder here; a late write would fail there.
    rmSync(lease);
    await new Promise((r) => setTimeout(r, 300));
    expect(existsSync(lease)).toBe(false);
  });
});
