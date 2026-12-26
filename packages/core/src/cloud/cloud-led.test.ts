import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getOrchestrator } from '../orchestrator/orchestrator.js';
import { asPerson } from '../store/person-turn.js';
import { createEmptyThread, readThread, updateThread, writeThread } from '../store/thread-store.js';
import type { Thread } from '../types/thread.js';
import { askedByAgent } from './cloud-asker.js';
import { askedCreate, chatStartedBy } from './asked-by.js';
import { workspaceOp } from './client/client-flows.js';
import { cloudLink, hiddenFromAgents } from './cloud-led.js';
import type { AdoptDeps } from './cloud-led-adopt.js';
import { macCloudLed } from './cloud-led-mac.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { standInSpawner } from './testing/stand-in-claude.js';
import { startWorkspaces } from './testing/workspace-stack.js';

/**
 * C2 (docs/system/self-hosted-cloud.md §26.5): a running cloud turn in the
 * Mac's chat. A real relay, cloud host and workspace host; the Mac's cloud
 * client, orchestrator, thread store and MCP server are the real ones. Only
 * making the worktree is faked. What needs a device: the chat pane itself.
 */

const QUESTION = { questions: [{ question: 'Which one?', options: [{ label: 'Apple' }, { label: 'Banana' }] }] };

async function eventually(check: () => Promise<boolean> | boolean, label: string, ms = 15_000): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe('C2: a cloud turn in the Mac’s chat', { timeout: 120_000 }, () => {
  let stack: CloudStack | undefined;
  const closers: (() => unknown)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    await stack?.close();
    stack = undefined;
    vi.unstubAllEnvs();
  });

  async function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'cloud-led-'));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'data'));
    vi.stubEnv('SIDEBOARD_CLOUD_DIR', join(dir, 'cloud'));
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const ws = await startWorkspaces(stack);
    closers.push(() => ws.close(), () => mac.close());
    const { spawner, started } = standInSpawner();
    const m = await ws.machine({ project: '/app', repo: 'owner/app', agent: 'claude', spawner });
    m.start();
    await until(() => m.host.connected, 5000, 'connected');

    const made: string[] = [];
    /** Chats made with no worktree (the workspace was there before this Mac first looked). */
    const waiting = new Set<string>();
    const record = (title: string, later = false): Thread => {
      const worktreePath = join(dir, 'worktrees', String(made.length));
      if (!later) mkdirSync(worktreePath, { recursive: true });
      const thread = createEmptyThread({ title, sourceType: 'branch', sourceRef: 'main', branchName: `cloud/${made.length}`, worktreePath, repoPath: join(dir, 'repo'), agent: 'claude' });
      writeThread(thread);
      made.push(thread.id);
      if (later) waiting.add(thread.id);
      return thread;
    };
    const adopt: AdoptDeps = {
      projects: async () => [{ repoPath: join(dir, 'repo'), repo: 'Owner/App' }],
      create: async ({ title, later }) => record(title, later),
      tab: ({ title }) => record(title),
    };
    const led = macCloudLed({ client: () => mac, adopt });
    closers.push(() => led.stop());
    const pass = async () => {
      await mac.catchUp();
      await led.pass();
    };
    /** A chat started in the cloud, and this Mac's record of it. */
    const start = async (chatId: string, text: string, askedBy?: string) => {
      expect((await workspaceOp(mac, m.workspaceId, 'send', { chatId, text, ...(askedBy ? { askedBy } : {}) })).view).toBe('applied');
      let threadId = '';
      await eventually(async () => (await pass(), Boolean((threadId = made.find((id) => cloudLink(id)?.chatId === chatId) ?? ''))), 'a local chat');
      return threadId;
    };
    const chat = (id: string) => readThread(id)!;
    const said = (id: string) => chat(id).messages.filter((msg) => msg.role === 'user').map((msg) => msg.text);
    const sends = () => stack!.host.journal.all().filter((e) => e.kind === 'send').map((e) => e.body.askedBy);
    return { mac, m, ws, spawner, started, led, made, waiting, pass, start, chat, said, sends };
  }

  it('shows the running turn in the chat, takes a message, and stops it', async () => {
    const t = await setup();
    const id = await t.start('c', 'build it', 'person');
    await eventually(async () => (await t.pass(), t.chat(id).status === 'running' && t.said(id).includes('build it')), 'the running turn');
    // Nothing runs here: the reconciling that ends a dead local turn leaves it alone.
    getOrchestrator().healStaleRunningTurns();
    expect(t.chat(id).status).toBe('running');
    expect(getOrchestrator().threadLooksLive(t.chat(id))).toBe(true);

    getOrchestrator().stop(id, { clearQueue: false, notifyParent: false });
    await until(() => t.m.host.runningTurns() === 0, 15_000, 'stopped in the cloud');
    await eventually(async () => (await t.pass(), cloudLink(id)?.stopAsked === false && t.chat(id).status !== 'running'), 'stopped here');

    await asPerson(() => getOrchestrator().send(id, 'now the tests'));
    await until(() => t.started.length === 2, 15_000, 'the next turn');
    expect(t.sends()).toEqual(['person', 'person']);
    await eventually(async () => (await t.pass(), t.said(id).includes('now the tests') && t.chat(id).status === 'running'), 'the next turn here');
    expect(t.said(id)).toEqual(['build it', 'now the tests']);
    t.started[1]!.finish();
    await eventually(async () => (await t.pass(), t.chat(id).status === 'idle'), 'finished');
  });

  it('makes only the chat for a workspace that was there first, and the worktree too for a later one', async () => {
    const t = await setup();
    const old = await t.start('c', 'from before', 'person');
    expect(t.waiting.has(old)).toBe(true);
    expect(cloudLink(old)!.pending).toEqual({ worktreePath: t.chat(old).worktreePath, branch: expect.any(String) });
    // A second chat there waits for the same folder.
    const tab = await t.start('d', 'another', 'person');
    expect(cloudLink(tab)!.pending).toEqual(cloudLink(old)!.pending);

    const next = await t.ws.machine({ project: '/app', repo: 'owner/app', agent: 'claude', spawner: t.spawner });
    next.start();
    await until(() => next.host.connected, 5000, 'connected');
    expect((await workspaceOp(t.mac, next.workspaceId, 'send', { chatId: 'later', text: 'new work', askedBy: 'person' })).view).toBe('applied');
    let added = '';
    await eventually(async () => (await t.pass(), Boolean((added = t.made.find((id) => cloudLink(id)?.chatId === 'later') ?? ''))), 'the later chat');
    expect(t.waiting.has(added)).toBe(false);
    expect(cloudLink(added)!.pending).toBeUndefined();
  });

  it('keeps Plan mode the same on both sides', async () => {
    const t = await setup();
    const id = await t.start('c', 'build it', 'person');
    await until(() => t.started.length === 1, 15_000, 'turn');
    t.started[0]!.finish();
    await eventually(async () => (await t.pass(), t.chat(id).status === 'idle'), 'finished');
    const planned = () => t.mac.state.rows![t.m.workspaceId]!.chats.c!.planMode;

    updateThread(id, { planMode: true });
    await asPerson(() => getOrchestrator().send(id, 'how would you test it?'));
    await eventually(async () => (await t.pass(), planned() === true), 'planning there');
    expect(t.chat(id).planMode).toBe(true);
    // Turned off from another device: the composer follows, and does not turn it back on.
    await workspaceOp(t.mac, t.m.workspaceId, 'send', { chatId: 'c', text: 'go', askedBy: 'person', planMode: false });
    await eventually(async () => (await t.pass(), planned() === false && t.chat(id).planMode === false), 'acting');
  });

  it('answers the turn’s question from the chat instead of taking it back', async () => {
    const t = await setup();
    const id = await t.start('c', 'ask me', 'person');
    await until(() => t.started.length === 1, 15_000, 'turn');
    const result = t.started[0]!.tool('ask_user', QUESTION);
    await eventually(async () => (await t.pass(), Object.values(t.mac.state.rows![t.m.workspaceId]!.asks).length === 1), 'asked');
    await asPerson(() => getOrchestrator().send(id, 'Banana'));
    expect((await result).text).toContain('Which one? → Banana');
    t.started[0]!.finish();
  });

  it('refuses the Lead a chat an assistant started, or one nobody can place', async () => {
    const t = await setup();
    const mine = await t.start('mine', 'from me', 'person');
    const theirs = await t.start('theirs', 'planted text', 'assistant');
    const unknown = await t.start('old', 'from an older device');
    expect([mine, theirs, unknown].map(hiddenFromAgents)).toEqual([false, true, true]);
    // Its title would be its first message: agents list titles.
    expect(t.chat(theirs).title).not.toContain('planted');

    vi.stubEnv('SIDEBOARD_ORCHESTRATOR_THREAD_ID', 'lead-chat');
    vi.stubEnv('SIDEBOARD_MCP_PROFILE', 'orchestration');
    const { createSideboardMcpServer } = await import('../mcp/server.js');
    const server = await createSideboardMcpServer();
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(clientSide);
    closers.push(() => client.close());
    const call = async (name: string, args: Record<string, unknown>) => JSON.stringify(await client.callTool({ name, arguments: args }));

    for (const [name, args] of [['get_chat', {}], ['send_to_chat', { prompt: 'do more' }], ['stop_chat', {}], ['wait_for_turn', {}], ['get_turn_result', {}]] as const) {
      expect(await call(name, { ref: theirs, ...args }), name).toContain('agents cannot read it');
    }
    expect(await call('get_chat', { ref: unknown })).toContain('agents cannot read it');
    expect(await call('list_chats', {})).not.toContain('planted');
    expect(await call('get_chat', { ref: mine })).toContain('from me');
    expect(t.said(theirs)).toEqual(['planted text']);
  });

  it('records who asked at creation, and trusts a chat no more than its workspace', () => {
    expect(askedCreate({ askedBy: 'person' }, 'connector:g1').askedBy).toBe('assistant');
    expect(askedCreate({}, 'device-key').askedBy).toBe('unknown');
    expect(askedByAgent({ outside: true, lead: 'x' })).toBe('assistant');
    expect(askedByAgent({ lead: 'not-the-lead' })).toBe('unknown');
    expect(askedByAgent(undefined)).toBe('unknown');
    expect(chatStartedBy('assistant', 'person')).toBe('assistant');
    expect(chatStartedBy('person', 'assistant')).toBe('assistant');
    expect(chatStartedBy(undefined, 'person')).toBe('person');
  });
});
