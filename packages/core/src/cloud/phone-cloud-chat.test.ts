import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { phoneCloudAsks, phoneCloudTurn, phoneMacAsk, phoneOutgoing, phoneReplayDue, type PhoneChatRef } from '../../../../apps/mobile/phone-cloud-chat.ts';
import { createPhoneCloud, type PhoneCloud } from '../../../../apps/mobile/phone-cloud-core.ts';
import { mergePhoneList, type ListProject } from '../../../../apps/mobile/phone-one-list.ts';
import { formatPlanQuestionAnswers } from '../plan/ask-user.js';
import { dispatchPhoneCloud, setPhoneCloudEnroller } from '../remote/phone-cloud.js';
import { createEmptyThread, listThreads, readThread, updateThread, writeThread } from '../store/thread-store.js';
import type { Thread } from '../types/thread.js';
import { addClient, resumeSession } from './client/client-flows.js';
import type { CloudClient } from './client/cloud-client.js';
import { MacQueue } from './mac-queue.js';
import { openWs, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { mirrorMac } from './testing/mirror-mac.js';
import { startWorkspaces, type TestMachine } from './testing/workspace-stack.js';

/**
 * C10 (docs/system/self-hosted-cloud.md §25.7): the chat on the phone with the
 * Mac off: read, send, Stop and answer. The phone's own modules over a real
 * relay, cloud host and workspace host; the Mac's check is the real MacQueue,
 * with only the chat's turn faked. What needs a device: the screen.
 */

const memory = () => {
  const map = new Map<string, string>();
  return { getItem: async (k: string) => map.get(k) ?? null, setItem: async (k: string, v: string) => void map.set(k, v), removeItem: async (k: string) => void map.delete(k) };
};

/** `until` for a check that has to ask. */
async function eventually(check: () => Promise<boolean>, ms: number, label: string): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('C10: the chat on the phone', { timeout: 120_000 }, () => {
  let stack: CloudStack | undefined;
  const closers: (() => unknown)[] = [];
  afterEach(async () => {
    setPhoneCloudEnroller(null);
    vi.unstubAllEnvs();
    for (const close of closers.splice(0).reverse()) await close();
    await stack?.close();
    stack = undefined;
  });

  async function setup() {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const wakes: string[] = [];
    let cloud!: TestMachine;
    const ws = await startWorkspaces(stack, {
      wake: async (id) => {
        wakes.push(id);
        cloud.start();
        await until(() => cloud.host.connected, 5000, 'woken');
        return true;
      },
    });
    closers.push(() => ws.close(), () => mac.close());
    cloud = await ws.machine({ project: '/app', repo: 'owner/app' });
    cloud.start();
    await until(() => cloud.host.connected, 5000, 'connected');

    const dir = mkdtempSync(join(tmpdir(), 'phone-chat-'));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'data'));
    const thread = createEmptyThread({ title: 'Fix the login', sourceType: 'branch', sourceRef: 'login', branchName: 'thread/login', worktreePath: join(dir, 'worktrees', 'login'), repoPath: join(dir, 'repos', 'app'), agent: 'claude' });
    writeThread(thread);
    const say = (messages: Thread['messages'], fields: Partial<Thread> = {}) => updateThread(thread.id, { ...fields, messages: [...readThread(thread.id)!.messages, ...messages] } as Partial<Thread>);
    say([{ role: 'user', text: 'fix it', ts: new Date().toISOString() }]);
    const env = mirrorMac(() => mac, { stored: () => listThreads(), repoSlug: () => 'owner/app' });
    closers.push(() => env.close());
    await env.pass();

    const ran: string[] = [];
    const queue = new MacQueue({ dir: () => join(dir, 'mac-cloud'), client: () => mac, send: async (_chat, text) => void ran.push(text) });

    const app: PhoneCloud = createPhoneCloud({ storage: memory(), secure: memory(), randomBytes: (n) => new Uint8Array(randomBytes(n)), openSocket: openWs });
    closers.push(() => app.close());
    await enrol(app, mac);
    const tokens = [stack.phoneSession];
    const refresh = () => app.refresh(stack!.relayUrl, tokens);
    await refresh();
    await until(() => app.view().mirror.rows.length > 0, 10_000, 'listed');

    const ref: PhoneChatRef = { kind: 'mac', chatId: thread.id, title: thread.title };
    const cloudRef: PhoneChatRef = { kind: 'cloud', workspaceId: cloud.workspaceId, chatId: 'c', title: 'Cloud chat' };
    const page = (of: PhoneChatRef) => app.chatPage(stack!.relayUrl, tokens, of);
    const send = (of: PhoneChatRef, text: string, ask?: string) => app.sendToChat(stack!.relayUrl, tokens, of, text, ask);
    const outgoing = async (of: PhoneChatRef) => {
      const extras = await app.chatExtras(of);
      return phoneOutgoing(of, extras.state, extras.queue, (await page(of).catch(() => null))?.messages ?? []).map((o) => [o.text, o.note]);
    };
    const row = async () => (await refresh(), (await app.chatExtras(cloudRef)).row);
    /** The Mac goes away and comes back. */
    const macOff = () => mac.close();
    const macOn = async () => {
      await resumeSession(mac);
      await queue.drain();
    };
    return { mac, app, tokens, cloud, wakes, ran, env, thread, say, ref, cloudRef, page, send, outgoing, row, refresh, macOff, macOn };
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

  it('reads a Mac chat with the Mac off, and a message sent then runs once when it is back', async () => {
    const t = await setup();
    t.macOff();
    expect((await t.page(t.ref))?.messages.map((m) => m.text)).toEqual(['fix it']);
    expect(await t.send(t.ref, 'ship it')).toEqual({ view: 'sent' });
    expect(await t.outgoing(t.ref)).toEqual([['ship it', 'Waiting for your Mac.']]);
    expect(t.ran).toEqual([]);
    expect(t.wakes).toEqual([]);

    await t.macOn();
    await t.macOn();
    expect(t.ran).toEqual(['ship it']);
    expect(await t.outgoing(t.ref)).toEqual([['ship it', 'Delivered to your Mac.']]);
    // Once the chat's copy shows it, the chat itself is the record.
    t.say([{ role: 'user', text: 'Phone\n\nship it', ts: new Date().toISOString() }]);
    await t.env.pass();
    expect(await t.outgoing(t.ref)).toEqual([]);
  });

  it('keeps a message written with the cloud out of reach, and sends it once', async () => {
    const t = await setup();
    t.macOff();
    stack!.stopHost();
    await until(() => !t.app.view().connected, 10_000, 'offline');
    const asked = Date.now();
    expect(await t.send(t.ref, 'from the train')).toEqual({ view: 'queued' });
    expect(Date.now() - asked).toBeLessThan(2000); // saved and said so, not after a connection times out
    const offline = await t.app.chatExtras(t.ref);
    expect(phoneOutgoing(t.ref, offline.state, offline.queue, []).map((o) => o.note)).toEqual(['Not sent yet. It goes when your cloud is reachable.']);
    expect(phoneReplayDue(offline.state)).toBe(true);
    expect(t.app.view().pending).toBe(1);

    await stack!.startHost();
    await until(() => stack!.host.relayMerged, 10_000, 'back');
    await resumeSession(t.mac); // the host is held until the owner or a device attests
    await eventually(async () => (await t.refresh(), t.app.view().pending === 0), 30_000, 'replayed');
    await t.refresh();
    await t.macOn();
    await t.macOn();
    expect(t.ran).toEqual(['from the train']);
  });

  it('answers a Mac chat’s question, and only that one', async () => {
    const t = await setup();
    const questions = [{ question: `Which in ${t.thread.worktreePath}?`, options: [{ label: 'Four' }, { label: 'Five' }] }];
    t.say([{ role: 'agent', text: 'One question.', ts: new Date().toISOString(), parts: [{ type: 'tool', id: 'q1', name: 'ask_user', input: { questions }, status: 'done' }] } as never]);
    await t.env.pass();
    await t.refresh();
    t.macOff();
    const page = (await t.page(t.ref))!;
    const ask = phoneMacAsk(page, true, [])!;
    expect(ask.questions[0]!.question).toBe('Which in {{sideboard:worktree}}?');
    const answer = formatPlanQuestionAnswers(ask.questions, [{ questionIndex: 0, selected: ['Four'] }]);
    expect(await t.send(t.ref, answer, ask.signature)).toEqual({ view: 'sent' });
    // Answered here: the question is not offered twice while it waits.
    const extras = await t.app.chatExtras(t.ref);
    expect(phoneMacAsk(page, true, phoneOutgoing(t.ref, extras.state, extras.queue, page.messages))).toBeNull();
    await t.macOn();
    expect(t.ran).toEqual([answer]);
  });

  it('opens a cloud chat from the list without waking it, then sends, once', async () => {
    const t = await setup();
    t.macOff();
    expect(await t.send(t.cloudRef, 'first')).toEqual({ view: 'sent' });
    await until(() => t.cloud.host.store.chat('c')?.turns.at(-1)?.state === 'done', 15_000, 'turn');
    await t.refresh();
    const view = t.app.view();
    const list = mergePhoneList<ListProject>({ live: null, host: view.deviceId!, connected: view.connected, syncedAt: view.syncedAt, mirror: view.mirror, cloud: view.workspaces, places: view.places });
    const row = list.flatMap((p) => p.worktrees).find((w) => w.cloud === t.cloud.workspaceId)!;
    expect(row.chats.map((c) => c.id)).toEqual(['c']);

    await t.cloud.stop();
    await until(() => stack!.host.router.connectedMachines().length === 0, 5000, 'stopped');
    const stopped = (await t.page(t.cloudRef))!;
    expect(stopped.live).toBe(false);
    expect(stopped.messages.filter((m) => m.role === 'user').map((m) => m.text)).toEqual(['first']);
    expect(t.wakes).toEqual([]);

    expect(await t.send(t.cloudRef, 'second')).toEqual({ view: 'sent' });
    expect(t.wakes).toEqual([t.cloud.workspaceId]);
    await until(() => t.cloud.host.store.chat('c')?.turns.filter((turn) => turn.state === 'done').length === 2, 15_000, 'second turn');
    expect((await t.page(t.cloudRef))!.messages.filter((m) => m.role === 'user').map((m) => m.text)).toEqual(['first', 'second']);
  });

  it('stops a cloud turn and answers a cloud question', async () => {
    const t = await setup();
    t.macOff();
    t.cloud.host.opts.harness = (prompt) => [process.execPath, '-e', 'setTimeout(() => {}, 60000)', prompt];
    await t.send(t.cloudRef, 'long one');
    await until(() => t.cloud.host.runningTurns() === 1, 10_000, 'running');
    let turnId: string | null = null;
    await eventually(async () => Boolean((turnId = phoneCloudTurn(await t.row(), 'c'))), 10_000, 'turn listed');
    expect(await t.app.stopChat(stack!.relayUrl, t.tokens, t.cloud.workspaceId, 'c', turnId!)).toEqual({ view: 'sent' });
    await until(() => t.cloud.host.runningTurns() === 0, 10_000, 'stopped');

    const askId = t.cloud.host.raiseAsk('c', 'Ship it?', ['yes', 'no']);
    await eventually(async () => phoneCloudAsks(await t.row(), 'c').length === 1, 10_000, 'asked');
    expect(phoneCloudAsks(await t.row(), 'c')).toEqual([{ askId, header: 'Ship it?', options: ['yes', 'no'] }]);
    expect(await t.app.answerChat(stack!.relayUrl, t.tokens, t.cloud.workspaceId, 'c', askId, 'yes')).toEqual({ view: 'sent' });
    await eventually(async () => phoneCloudAsks(await t.row(), 'c').length === 0, 10_000, 'answered');
    expect(t.wakes).toEqual([]);
  });
});
