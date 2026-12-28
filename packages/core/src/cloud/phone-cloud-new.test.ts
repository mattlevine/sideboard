import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPhoneCloud, type PhoneCloud } from '../../../../apps/mobile/phone-cloud-core.ts';
import { dispatchPhoneCloud, setPhoneCloudEnroller } from '../remote/phone-cloud.js';
import { listProjectId } from './list-ids.js';
import { createEmptyThread, readThread, writeThread } from '../store/thread-store.js';
import type { Thread } from '../types/thread.js';
import { MemoryClientStore } from './client/client-state.js';
import { CLIENT_CAPS, type CloudClient } from './client/cloud-client.js';
import { cloudUnsent } from './client/unsent.js';
import { readMirrorList } from './client/mirror-client.js';
import { addClient, archiveCloudWorkspace, lockCloud, pushSecrets, resumeSession, workspaceOp } from './client/client-flows.js';
import { PhoneAskFeed } from '../../../../apps/mobile/phone-cloud-asks.ts';
import { driveNewChats, NO_CLOUD_ORCHESTRATION, type PhoneNewChat } from '../../../../apps/mobile/phone-cloud-new.ts';
import { phoneMirrorCache } from '../../../../apps/mobile/phone-cloud-mirror.ts';
import { phoneAwayCreate, type CreateBody } from '../../../../apps/mobile/phone-create-away.ts';
import { mergePhoneList, phoneCloudOrchestration } from '../../../../apps/mobile/phone-one-list.ts';
import { openCloudChat } from './cloud-led-worktree.js';
import { cloudLink, discardCloudSend } from './cloud-led.js';
import { sweepFirstMessages } from './host/first-message.js';
import { mirrorState } from './host/host-mirror-ops.js';
import type { AdoptDeps } from './cloud-led-adopt.js';
import { macCloudLed } from './cloud-led-mac.js';
import { SHIPPED_HARNESSES, type CloudHarnessId } from './harnesses.js';
import { setKeptOnThisMac } from './mac-mirror-settings.js';
import { openWs, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { mirrorMac } from './testing/mirror-mac.js';
import { startPool } from './testing/pool-stack.js';

/**
 * C11 (docs/system/self-hosted-cloud.md §25.7): a new chat from the phone with
 * the Mac off. The phone's own modules, a real relay, cloud host and pool on a
 * fake Fly whose machines are real workspace hosts; the Mac's mirror and its
 * half on return are the real ones, with only the worktree faked. What needs a
 * device: the sheet, and a real model's turn.
 */

const memory = () => {
  const map = new Map<string, string>();
  return { getItem: async (k: string) => map.get(k) ?? null, setItem: async (k: string, v: string) => void map.set(k, v), removeItem: async (k: string) => void map.delete(k) };
};

async function eventually(check: () => Promise<boolean> | boolean, label: string, ms = 20_000): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * The words to look for are past the first line, which the phone makes the
 * chat's and the workspace's title (kept as every title is), and within the
 * first 60 characters, which a chat sent to with no title takes as its auto
 * title (kept sealed, §26.1).
 */
const SECRET = 'Look at this\nCanary-first-message-9a4';
const TITLE = 'Look at this';

/** Every file under `dir` that holds the canary as written. */
function holding(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return holding(path);
    return /canary-/i.test(readFileSync(path, 'latin1')) ? [path] : [];
  });
}

const body = (text: string, extra: Partial<CreateBody> = {}): CreateBody => ({ text, files: [], links: [], cowboy: false, selection: { kind: 'default' }, options: { agent: 'claude' }, ...extra });

describe('C11: a new chat from the phone', { timeout: 120_000 }, () => {
  let stack: CloudStack | undefined;
  const closers: (() => unknown)[] = [];
  afterEach(async () => {
    setPhoneCloudEnroller(null);
    for (const close of closers.splice(0).reverse()) await close();
    await stack?.close();
    stack = undefined;
    vi.unstubAllEnvs();
  });

  const released = () => stack!.host.store.audit().filter((e) => e.event === 'launch-released').map((e) => e.data.names as string[]);

  async function setup(opts: { key?: boolean } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'phone-new-'));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'data'));
    vi.stubEnv('SIDEBOARD_CLOUD_DIR', join(dir, 'cloud'));
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    // Each harness's own output for one finished reply, whichever the launch is for.
    const lines = [
      { type: 'system', subtype: 'init', session_id: 'sess-1' },
      { type: 'result', subtype: 'success', result: 'Done.', session_id: 'sess-1' },
      { type: 'thread.started', thread_id: 'cdx-1' },
      { type: 'item.completed', item: { id: 'i0', type: 'agent_message', text: 'Done.' } },
      { type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } },
    ];
    const pool = await startPool(stack, { harness: () => [process.execPath, '-e', `for (const l of ${JSON.stringify(lines)}) console.log(JSON.stringify(l))`] });
    closers.push(() => pool.close(), () => mac.close());

    // The Mac: two projects with no open chat, one of them kept on it.
    const repo = join(dir, 'repos', 'app');
    const kept = join(dir, 'repos', 'secret');
    if (opts.key) await pushSecrets(mac, [{ id: 'env:app:APP_KEY', project: repo, name: 'APP_KEY', kind: 'env', version: 1, value: 'not-a-real-key', cloudOnly: true, cloudOnlyConfirmed: true }]);
    const env = mirrorMac(() => mac, { projects: () => [repo, kept], repoSlug: (path) => (path === repo ? 'owner/app' : 'owner/secret') });
    closers.push(() => env.close());
    setKeptOnThisMac(env.settingsDir, kept, true);
    await env.pass();

    /** The phone's own network, and its storage, which outlives the app. */
    const net = { down: false };
    const storage = memory();
    const secure = memory();
    const launch = () => {
      const app = createPhoneCloud({ storage, secure, randomBytes: (n) => new Uint8Array(randomBytes(n)), openSocket: (url) => openWs(net.down ? 'ws://127.0.0.1:9' : url) });
      closers.push(() => app.close());
      return app;
    };
    const app = launch();
    await enrol(app, mac);
    const tokens = [stack.phoneSession];
    const refresh = (of: PhoneCloud = app) => of.refresh(stack!.relayUrl, tokens);
    await eventually(async () => (await refresh(), Boolean(app.view().mirror.projects?.length)), 'the projects');
    mac.close(); // the lid is shut from here

    const start = (of: PhoneCloud, harness: CloudHarnessId, text: string) => {
      const project = of.view().mirror.projects![0]!;
      return of.startChat(stack!.relayUrl, tokens, { projectId: project.id, project: project.name, repo: project.repo, branch: '', harness, text });
    };
    const started = async (of: PhoneCloud) => eventually(async () => (await refresh(of), !of.view().mirror.starting), 'started');
    /** What the workspace of a chat got. */
    const got = (chatId: string) => {
      const found = [...stack!.host.machines.all()].flatMap((row) => {
        const chat = pool.hostFor(row.workspaceId)?.store.chat(chatId);
        return chat ? [{ row, turns: chat.turns.length, state: chat.turns.at(-1)?.state }] : [];
      });
      return found;
    };
    return { dir, mac, app, net, launch, refresh, start, started, got, repo, pool, sent: env.sent };
  }

  async function enrol(app: PhoneCloud, mac: CloudClient) {
    setPhoneCloudEnroller(async (publicKey, label) => {
      await addClient(mac, publicKey, label);
      return { deviceId: stack!.deviceId, hostKey: mac.hostKey!, bootstrapKey: mac.state.bootstrapKey!, label };
    });
    await app.hydrate();
    app.requestEnroll();
    const command = (await app.pendingEnrollCommand())!;
    const reply = await new Promise<object>((resolve) => dispatchPhoneCloud(command.text, resolve));
    app.applyReply(JSON.parse(JSON.stringify(reply)) as Record<string, unknown>, true);
  }

  it('starts each shipped harness with the Mac off, and each gets its first message once', async () => {
    const t = await setup();
    expect(t.app.view().mirror.projects).toEqual([{ id: listProjectId(t.repo), name: expect.any(String), repo: 'owner/app' }]);
    for (const harness of SHIPPED_HARNESSES) {
      const { chatId } = await t.start(t.app, harness, `build it with ${harness}\nsecond line`);
      await t.started(t.app);
      await eventually(() => t.got(chatId)[0]?.state === 'done', 'its turn');
      expect(t.got(chatId)[0]!.turns).toBe(1);
      const [made, ...rest] = t.got(chatId);
      expect(rest).toEqual([]);
      expect(made!.row).toMatchObject({ harness, project: listProjectId(t.repo), repo: 'owner/app', askedBy: 'person', title: `build it with ${harness}` });
    }
    expect(stack!.host.machines.all()).toHaveLength([...SHIPPED_HARNESSES].length);
    expect(stack!.host.journal.all().filter((e) => e.kind === 'send')).toHaveLength([...SHIPPED_HARNESSES].length);
    // The Mac's folders never left it.
    expect(JSON.stringify([stack!.host.machines.all(), t.sent])).not.toContain(t.repo);
  });

  it('gives a project its keys by folder, whether the cloud had them before the chat or gets them after', async () => {
    const early = await setup({ key: true });
    await early.start(early.app, 'claude', 'with the key');
    await early.started(early.app);
    // The host already held the folder with the key, so the workspace has it from the create.
    expect(stack!.host.machines.all()[0]!.project).toBe(early.repo);
    await eventually(() => released().at(-1)?.includes('APP_KEY') === true, 'the key');

    const late = stack!.host.machines.all()[0]!;
    stack!.host.machines.update(late.workspaceId, { project: listProjectId(early.repo) }); // as one made before the key arrived
    await resumeSession(early.mac);
    await workspaceOp(early.mac, late.workspaceId, 'send', { chatId: 'second', text: 'again', askedBy: 'person' });
    await eventually(() => released().length === 2, 'the next launch');
    expect(released().at(-1)).toContain('APP_KEY');
    expect(stack!.host.machines.all()[0]!.project).toBe(early.repo);
  });

  it('has the host send the first message when the app is closed before the create returns', async () => {
    const t = await setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const make = t.pool.fly.createWorkspaceMachine.bind(t.pool.fly);
    t.pool.fly.createWorkspaceMachine = async (app, spec) => (await held, make(app, spec));

    const { chatId } = await t.start(t.app, 'claude', 'sent from my pocket');
    await eventually(() => stack!.host.machines.all().length === 1, 'the create admitted');
    t.app.close(); // the phone has had no answer, and never sends the message itself
    release();
    await eventually(() => t.got(chatId)[0]?.state === 'done', 'its turn');

    // Opened again: it asks under the same ids, and nothing runs twice.
    const again = t.launch();
    await t.started(again);
    expect(t.got(chatId).map((g) => g.turns)).toEqual([1]);
    expect(stack!.host.journal.all().filter((e) => e.kind === 'send')).toHaveLength(1);
  });

  /** A workspace that does not take sends, so the host is left holding the first message. */
  function deaf(t: Awaited<ReturnType<typeof setup>>) {
    const net = { deaf: true, tried: 0, lost: false };
    const forward = t.pool.workspaces.forward.bind(t.pool.workspaces);
    t.pool.workspaces.forward = async (id, op, opts) => {
      if (op.kind !== 'send') return forward(id, op, opts);
      net.tried += 1;
      if (net.lost) return (await forward(id, op, opts), { state: 'unknown' });
      return net.deaf ? { state: 'owner-offline' } : forward(id, op, opts);
    };
    return net;
  }

  /** The host's timer, eight days on. */
  function eightDaysLater(t: Awaited<ReturnType<typeof setup>>) {
    const host = stack!.host as unknown as { now: () => number };
    const now = host.now;
    host.now = () => now() + 8 * 24 * 60 * 60 * 1000;
    sweepFirstMessages(stack!.host, (id, body) => t.pool.workspaces.journalRow(id, body));
    host.now = now;
  }

  const expired = () => stack!.host.store.audit().filter((e) => e.event === 'first-message-expired').length;

  /** A chat started, its app closed with the message still only on the host, and the host giving up. */
  async function givenUp(t: Awaited<ReturnType<typeof setup>>, net: ReturnType<typeof deaf>, text: string) {
    const before = net.tried;
    t.app.close();
    const app = t.launch();
    await t.refresh(app);
    const { chatId } = await t.start(app, 'claude', text);
    await eventually(() => net.tried > before, 'the host holding it');
    app.close();
    eightDaysLater(t);
    return chatId;
  }

  /** The phone opened again, with its Needs you. */
  async function phone(t: Awaited<ReturnType<typeof setup>>) {
    const app = t.launch();
    await t.refresh(app);
    const feed = new PhoneAskFeed(() => app.openSession(stack!.relayUrl, [stack!.phoneSession]), 100);
    closers.push(() => feed.stop());
    await feed.start();
    const see = async () => (await t.refresh(app), await feed.refreshNow(), feed.unsent());
    return { app, feed, see };
  }

  /** The Mac, back: its pass and the chats it made. */
  async function macBack(t: Awaited<ReturnType<typeof setup>>) {
    await resumeSession(t.mac);
    const made: { id: string; later: boolean }[] = [];
    const record = (title: string, later: boolean) => {
      const worktreePath = join(t.dir, 'worktrees', String(made.length));
      mkdirSync(worktreePath, { recursive: true });
      const thread = createEmptyThread({ title, sourceType: 'branch', sourceRef: 'main', branchName: `cloud/${made.length}`, worktreePath, repoPath: t.repo, agent: 'claude' });
      writeThread(thread);
      made.push({ id: thread.id, later });
      return thread;
    };
    const led = macCloudLed({ client: () => t.mac, adopt: { projects: async () => [{ repoPath: t.repo, repo: 'owner/app' }], create: async ({ title, later }) => record(title, later), tab: ({ title }) => record(title, false) } });
    closers.push(() => led.stop());
    const pass = async () => (await t.mac.catchUp(), await led.pass());
    return { made, pass };
  }

  const userText = (threadId: string) => readThread(threadId)!.messages.filter((m) => m.role === 'user').map((m) => m.text);

  it('tells of a first message it gave up on, in the chat and Needs you, until it is sent again', async () => {
    const t = await setup();
    const home = await macBack(t);
    await home.pass(); // the Mac has looked before, with nothing there
    const net = deaf(t);
    const chatId = await givenUp(t, net, 'never got there');
    expect(expired()).toBe(1);
    eightDaysLater(t);
    expect(expired()).toBe(1); // said once

    const p = await phone(t);
    const workspaceId = stack!.host.machines.all()[0]!.workspaceId;
    expect(await p.see()).toMatchObject([{ workspaceId, chatId, text: 'never got there', title: 'never got there', waiting: false }]);
    expect(p.app.view().places[workspaceId]?.chats).toMatchObject([{ id: chatId, preview: 'Not sent' }]);
    // The notice replaces the phone's own "Starting…".
    await eventually(async () => (await t.refresh(p.app), !p.app.view().mirror.starting), 'no longer starting');
    // A fresh read of the host's rows has it too, whatever the journal still holds.
    expect(stack!.host.workspace!.rows().find((r) => r.workspaceId === workspaceId)?.unsent?.[chatId]?.text).toBe('never got there');

    await home.pass();
    expect(home.made.map((m) => m.later)).toEqual([true]); // the chat only: nothing has run there
    const mine = home.made[0]!.id;
    expect(userText(mine)).toEqual(['never got there']);
    expect(readThread(mine)).toMatchObject({ status: 'error', lastError: expect.stringContaining('was not sent') });
    expect(openCloudChat(mine)?.pending).toMatchObject([{ text: 'never got there', state: 'failed' }]);

    net.deaf = false;
    expect((await p.app.sendToChat(stack!.relayUrl, [stack!.phoneSession], { kind: 'cloud', workspaceId, chatId, title: 'never got there' }, 'never got there')).view).not.toBe('refused');
    await eventually(() => t.got(chatId)[0]?.state === 'done', 'its turn');
    await eventually(async () => (await p.see()).length === 0, 'cleared on the phone');
    await eventually(async () => (await home.pass(), readThread(mine)!.status === 'idle' && openCloudChat(mine)?.pending === undefined), 'cleared on the Mac');
    expect(userText(mine)).toEqual(['never got there']);
    expect(t.got(chatId).map((g) => g.turns)).toEqual([1]);
  });

  it('clears it everywhere once one device dismisses it', async () => {
    const t = await setup();
    const home = await macBack(t);
    await home.pass();
    const net = deaf(t);
    await givenUp(t, net, 'read on the Mac');
    const p = await phone(t);
    expect(await p.see()).toHaveLength(1);
    await home.pass();
    const mine = home.made[0]!.id;
    discardCloudSend(mine, cloudLink(mine)!.outgoing![0]!.opId);
    await eventually(async () => (await p.see()).length === 0, 'gone from the phone');
    expect(userText(mine)).toEqual([]);

    await givenUp(t, net, 'read on the phone');
    await eventually(async () => (await p.see()).length === 1, 'the second');
    await home.pass();
    const other = home.made[1]!.id;
    await p.app.dismissUnsent(stack!.relayUrl, [stack!.phoneSession], p.feed.unsent()[0]!.workspaceId);
    await eventually(async () => (await p.see()).length === 0, 'dismissed');
    await eventually(async () => (await home.pass(), readThread(other)!.status === 'idle'), 'not waiting on the Mac');
    expect(stack!.host.workspace!.rows().flatMap((r) => Object.keys(r.unsent ?? {}))).toEqual([]);
  });

  /** The workspaces whose first message the cloud host still keeps, sealed. */
  const held = () => Object.keys(mirrorState(stack!.host).mirror.files.json<Record<string, unknown>>('first-messages') ?? {});
  const journalled = () => stack!.host.journal.all().flatMap((e) => (e.body.unsent ? [e.body.unsent] : []));
  const noticed = () => stack!.host.workspace!.rows().flatMap((r) => Object.values(r.unsent ?? {}).map((u) => u.text));

  it('keeps an undelivered first message off the host’s disk, and deletes it once delivered', async () => {
    const t = await setup();
    const net = deaf(t);
    const chatId = await givenUp(t, net, SECRET);
    const workspaceId = stack!.host.machines.all()[0]!.workspaceId;
    expect(holding(stack!.dataDir)).toEqual([]);
    expect(journalled()).toEqual([{ chatId, opId: expect.any(String), startedBy: 'person', at: expect.any(Number) }]);
    expect(held()).toEqual([workspaceId]);
    expect(noticed()).toEqual([SECRET]);

    const p = await phone(t);
    expect(await p.see()).toMatchObject([{ chatId, text: SECRET, title: TITLE }]);

    net.deaf = false;
    await p.app.sendToChat(stack!.relayUrl, [stack!.phoneSession], { kind: 'cloud', workspaceId, chatId, title: TITLE }, SECRET);
    await eventually(() => t.got(chatId)[0]?.state === 'done', 'its turn');
    await eventually(async () => (await p.see()).length === 0, 'cleared');
    expect(held()).toEqual([]);
    // Sent again with no title, so the chat took the message's opening as its title.
    expect(stack!.host.workspace!.rows().find((r) => r.workspaceId === workspaceId)?.chats[chatId]?.title).toBe(SECRET);
    expect(holding(stack!.dataDir)).toEqual([]);
  });

  it('deletes it when the notice is dismissed, and when its chat or workspace is archived', async () => {
    const t = await setup();
    const net = deaf(t);
    await givenUp(t, net, SECRET);
    const p = await phone(t);
    expect(await p.see()).toHaveLength(1);
    await p.app.dismissUnsent(stack!.relayUrl, [stack!.phoneSession], p.feed.unsent()[0]!.workspaceId);
    await eventually(() => held().length === 0, 'dismissed');

    const chatId = await givenUp(t, net, SECRET);
    // What a workspace says when a chat is archived.
    t.pool.workspaces.journalRow(held()[0]!, { chatId }, 'archived');
    expect(held()).toEqual([]);
    expect(noticed()).toEqual([]);
    expect(await p.see()).toEqual([]);

    // One still waiting to be delivered goes with its workspace too.
    const app = t.launch();
    await t.refresh(app);
    const tried = net.tried;
    await t.start(app, 'claude', SECRET);
    await eventually(() => net.tried > tried, 'the host holding it');
    app.close();
    expect(held()).toHaveLength(1);
    await resumeSession(t.mac);
    expect((await archiveCloudWorkspace(t.mac, held()[0]!)).view).toBe('applied');
    expect(held()).toEqual([]);
    expect(holding(stack!.dataDir)).toEqual([]);
  });

  it('keeps nothing of it after Lock', async () => {
    const t = await setup();
    await givenUp(t, deaf(t), SECRET);
    expect(noticed()).toEqual([SECRET]);
    await resumeSession(t.mac);
    await lockCloud(t.mac);
    expect(noticed()).toEqual([]);
    expect(existsSync(join(stack!.dataDir, 'mirror'))).toBe(false);
    expect(holding(stack!.dataDir)).toEqual([]);
  });

  it('gives its words to an app from before this in a snapshot, and shows no blank notice while they are fetched', async () => {
    const t = await setup();
    await resumeSession(t.mac);
    const device = async (label: string, journal: number) => {
      const store = new MemoryClientStore({ pinnedHostKey: stack!.execKey(), bootstrapKey: t.mac.state.bootstrapKey });
      const made = stack!.client({ store, credentials: { sessionTokens: [stack!.phoneSession] }, caps: { ...CLIENT_CAPS, journal } });
      await addClient(t.mac, made.device.publicKey, label);
      await made.connect();
      await made.openSession();
      await made.catchUp();
      return made;
    };
    const old = await device('Old phone', 3);
    const current = await device('New phone', CLIENT_CAPS.journal);
    t.mac.close();
    const chatId = await givenUp(t, deaf(t), SECRET);

    expect(await old.catchUp()).toMatchObject({ path: 'snapshot', snapshotReason: 'asks-in-rows' });
    expect(cloudUnsent(old)).toMatchObject([{ chatId, text: SECRET }]);

    const real = current.request.bind(current);
    let fail = true;
    current.request = (message, types, timeoutMs) => (message.type === 'workspace-row' && fail ? Promise.reject(new Error('cloud host busy')) : real(message, types, timeoutMs));
    expect(await current.catchUp()).toMatchObject({ path: 'pages' });
    expect(cloudUnsent(current)).toEqual([]);
    fail = false;
    await current.catchUp();
    expect(cloudUnsent(current)).toMatchObject([{ chatId, text: SECRET }]);
  });

  it('says nothing of one the workspace took without the host hearing back', async () => {
    const t = await setup();
    const net = deaf(t);
    net.lost = true;
    const { chatId } = await t.start(t.app, 'claude', 'it did arrive');
    await eventually(() => t.got(chatId)[0]?.state === 'done', 'its turn');
    t.app.close();
    eightDaysLater(t);
    expect(expired()).toBe(0);
  });

  it('gives up with the host on a chat left unsent for 7 days, and leaves a noticed one to the notice', async () => {
    const at = Date.now() - 8 * 24 * 60 * 60 * 1000;
    const entry: PhoneNewChat = { chatId: 'c', createOpId: 'op-create', sendOpId: 'op-send', projectId: 'p', project: 'app', repo: 'owner/app', branch: '', harness: 'claude', text: 'old', at };
    let saved = [entry];
    const mirror = { starting: () => saved, updateStarting: async (change: (now: PhoneNewChat[]) => PhoneNewChat[]) => void (saved = change(saved)) };
    const state = { ops: [] as unknown[], opsDone: [], rows: {} as Record<string, unknown> };
    const client = { state, save: () => undefined } as unknown as CloudClient;
    await driveNewChats(client, mirror as never);
    expect(saved).toMatchObject([{ failed: 'it waited more than 7 days' }]);
    expect(state.ops).toEqual([]);

    saved = [{ ...entry, at: Date.now() }];
    state.rows = { w: { unsent: { c: { chatId: 'c' } } } };
    await driveNewChats(client, mirror as never);
    expect(saved).toEqual([]);
    expect(state.ops).toEqual([]);
  });

  it('starts an orchestration chat with the Mac off, listed under Orchestration and in no project', async () => {
    const t = await setup();
    expect(t.app.view().mirror.orchestration).toBe(true);
    const made = phoneAwayCreate({ kind: 'orchestration' }, 'away', [], body('Plan the launch', { options: { agent: 'codex' } }));
    if (!('input' in made)) throw new Error(made.refuse);
    const { chatId } = await t.app.startChat(stack!.relayUrl, [stack!.phoneSession], made.input);
    await t.started(t.app);
    await eventually(() => t.got(chatId)[0]?.state === 'done', 'its turn');
    expect(t.got(chatId).map((g) => [g.turns, g.row.kind, g.row.harness])).toEqual([[1, 'orchestration', 'claude']]);

    await eventually(async () => (await t.refresh(), Object.values(t.app.view().places).some((p) => p.orchestration)), 'its row');
    const view = t.app.view();
    const cloud = { cloud: view.workspaces, places: view.places };
    expect(phoneCloudOrchestration({ connected: view.connected, ...cloud })).toMatchObject([{ id: chatId, title: 'Plan the launch', cloud: view.workspaces[0]!.id }]);
    // Not under a project called "Cloud", or any other.
    const list = mergePhoneList({ live: null, host: view.deviceId!, connected: view.connected, syncedAt: view.syncedAt, mirror: view.mirror, ...cloud });
    expect(list.map((p) => [p.name, p.worktrees.length, p.add])).toEqual([['app', 0, 'away']]);
  });

  it('refuses an orchestration chat for a host that cannot make one, and says to update it', async () => {
    const t = await setup();
    // An older host answers the list without the flag, and the create with only "malformed create".
    const bare = phoneMirrorCache(memory(), () => undefined);
    await bare.load();
    await bare.updateStarting(() => [{ chatId: 'c', createOpId: 'o1', sendOpId: 'o2', kind: 'orchestration', projectId: '', project: '', repo: '', branch: '', harness: 'claude', text: 'plan', at: Date.now() }]);
    const client = (await t.app.openSession(stack!.relayUrl, [stack!.phoneSession]))!;
    await driveNewChats(client, bare);
    expect(bare.starting()[0]!.failed).toBe(NO_CLOUD_ORCHESTRATION);
    expect(stack!.host.machines.all()).toEqual([]);
  });

  it('tells a host that lists no projects from one that has none', async () => {
    const reply = (projects?: unknown[]) => ({ request: async (m: Record<string, unknown>) => ({ type: 'mirror-list-page', rid: m.rid, rows: [], macOnline: false, ...(projects ? { projects } : {}) }) });
    expect((await readMirrorList(reply([]))).oldHost).toBeUndefined();
    expect((await readMirrorList(reply())).oldHost).toBe(true);
  });

  it('keeps what was asked for with no network, through a restart of the app, and does it once', async () => {
    const t = await setup();
    t.net.down = true;
    t.app.close();
    const { chatId } = await t.start(t.app, 'claude', 'from the train');
    expect(t.app.view().mirror.starting?.map((c) => [c.chatId, c.text, c.failed])).toEqual([[chatId, 'from the train', undefined]]);
    expect(stack!.host.machines.all()).toEqual([]);

    // The app is closed and opened again with the network back.
    t.app.close();
    t.net.down = false;
    const again = t.launch();
    await t.started(again);
    await eventually(() => t.got(chatId)[0]?.turns === 1, 'its turn');
    await t.refresh(again);
    await t.refresh(again);
    expect(stack!.host.machines.all()).toHaveLength(1);
    expect(t.got(chatId).map((g) => g.turns)).toEqual([1]);
  });

  it('says why one did not start, until dismissed, and starts nothing for a project the cloud does not have', async () => {
    const t = await setup();
    const { chatId } = await t.app.startChat(stack!.relayUrl, [stack!.phoneSession], { projectId: 'unknown', project: 'other', repo: 'owner/other', branch: '', harness: 'claude', text: 'hello' });
    await eventually(async () => (await t.refresh(), Boolean(t.app.view().mirror.starting?.[0]?.failed)), 'refused');
    expect(t.app.view().mirror.starting?.[0]?.failed).toContain('does not have this project');
    expect(stack!.host.machines.all()).toEqual([]);
    await t.app.dismissNewChat(chatId);
    expect(t.app.view().mirror.starting).toBeUndefined();
  });

  it('gets its worktree and its spend limit when the Mac is back', async () => {
    const t = await setup();
    await resumeSession(t.mac);
    const made: { thread: Thread; branch: string; later: boolean }[] = [];

    const adopt: AdoptDeps = {
      projects: async () => [{ repoPath: t.repo, repo: 'owner/app' }],
      create: async ({ title, branch, later }) => {
        const worktreePath = join(t.dir, 'worktrees', String(made.length));
        mkdirSync(worktreePath, { recursive: true });
        const thread = createEmptyThread({ title, sourceType: 'branch', sourceRef: 'main', branchName: 'cloud/new', worktreePath, repoPath: t.repo, agent: 'claude' });
        writeThread(thread);
        made.push({ thread, branch, later });
        return thread;
      },
      tab: () => {
        throw new Error('one chat');
      },
    };
    const limited: { workspaceId: string; machineId?: string | undefined }[][] = [];
    const led = macCloudLed({ client: () => t.mac, adopt, limit: async (seen) => (limited.push(seen), {}) });
    closers.push(() => led.stop());
    // The Mac looked before it was closed: what the phone starts after that is new to it.
    await t.mac.catchUp();
    await led.pass();
    t.mac.close();

    const { chatId } = await t.start(t.app, 'claude', 'build it');
    await t.started(t.app);
    await resumeSession(t.mac);
    await eventually(async () => {
      await t.mac.catchUp();
      await led.pass();
      return made.length > 0 && readThread(made[0]!.thread.id)!.messages.length > 0;
    }, 'the chat here');
    expect(made).toHaveLength(1);
    expect(made[0]!.branch).toBe('');
    expect(made[0]!.later).toBe(false); // its worktree, not only the chat
    expect(cloudLink(made[0]!.thread.id)).toMatchObject({ chatId, startedBy: 'person' });
    expect(readThread(made[0]!.thread.id)!.messages.filter((m) => m.role === 'user').map((m) => m.text)).toEqual(['build it']);
    const [machine] = stack!.host.machines.all();
    expect(limited[0]).toMatchObject([{ workspaceId: machine!.workspaceId, machineId: machine!.machineId }]);
  });

});
