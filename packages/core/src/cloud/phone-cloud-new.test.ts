import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPhoneCloud, type PhoneCloud } from '../../../../apps/mobile/phone-cloud-core.ts';
import { dispatchPhoneCloud, setPhoneCloudEnroller } from '../remote/phone-cloud.js';
import { listProjectId } from './list-ids.js';
import { createEmptyThread, readThread, writeThread } from '../store/thread-store.js';
import type { Thread } from '../types/thread.js';
import type { CloudClient } from './client/cloud-client.js';
import { readMirrorList } from './client/mirror-client.js';
import { addClient, pushSecrets, resumeSession, workspaceOp } from './client/client-flows.js';
import { cloudLink } from './cloud-led.js';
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
