import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { phoneAnswerWaiting, phoneCloudAsks, phoneCloudTurn, phoneMacAsk, phoneMacNote, phoneOutgoing, phoneReplayDue, phoneSends, type PhoneChatRef } from '../../../../apps/mobile/phone-cloud-chat.ts';
import { createPhoneCloud, type PhoneCloud } from '../../../../apps/mobile/phone-cloud-core.ts';
import { mergePhoneList, type ListProject } from '../../../../apps/mobile/phone-one-list.ts';
import { formatPlanQuestionAnswers } from '../plan/ask-user.js';
import { dispatchPhoneCloud, setPhoneCloudEnroller } from '../remote/phone-cloud.js';
import { createEmptyThread, listThreads, readThread, updateThread, writeThread } from '../store/thread-store.js';
import type { Thread } from '../types/thread.js';
import { addClient, resumeSession } from './client/client-flows.js';
import type { CloudClient } from './client/cloud-client.js';
import { readQueue, setQueued } from './client/queue-client.js';
import { mirrorState } from './host/host-mirror-ops.js';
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

describe('an answer the workspace has not taken', () => {
  it('holds the buttons of that ask only, until it leaves the outbox', () => {
    const ops = [{ op: { kind: 'answer', target: 'workspace:w', payload: { askId: 'a' } } }] as unknown as Parameters<typeof phoneAnswerWaiting>[0];
    expect(phoneAnswerWaiting(ops, 'w', 'a')).toBe(true);
    expect(phoneAnswerWaiting(ops, 'w', 'b')).toBe(false);
    expect(phoneAnswerWaiting(ops, 'x', 'a')).toBe(false);
    expect(phoneAnswerWaiting([], 'w', 'a')).toBe(false);
  });
});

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
    /** A budget cap or a Fly error: the machine does not start. */
    const wake = { fails: false };
    let cloud!: TestMachine;
    const ws = await startWorkspaces(stack, {
      wake: async (id) => {
        wakes.push(id);
        if (wake.fails) return false;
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

    /** The phone's own network: down, nothing it opens connects. */
    const net = { down: false };
    const app: PhoneCloud = createPhoneCloud({ storage: memory(), secure: memory(), randomBytes: (n) => new Uint8Array(randomBytes(n)), openSocket: (url) => openWs(net.down ? 'ws://127.0.0.1:9' : url) });
    closers.push(() => app.close());
    await enrol(app, mac);
    const tokens = [stack.phoneSession];
    const refresh = () => app.refresh(stack!.relayUrl, tokens);
    await refresh();
    await until(() => app.view().mirror.rows.length > 0, 10_000, 'listed');

    const ref: PhoneChatRef = { kind: 'mac', chatId: thread.id, title: thread.title };
    const cloudRef: PhoneChatRef = { kind: 'cloud', workspaceId: cloud.workspaceId, chatId: 'c', title: 'Cloud chat' };
    const page = (of: PhoneChatRef) => app.chatPage(stack!.relayUrl, tokens, of);
    const send = (of: PhoneChatRef, text: string, ask?: string, planMode?: boolean) => app.sendToChat(stack!.relayUrl, tokens, of, text, ask, planMode);
    const outgoing = async (of: PhoneChatRef) => {
      const extras = await app.chatExtras(of);
      return phoneOutgoing(of, extras.state, extras.queue, (await page(of).catch(() => null))?.messages ?? [], extras.sends).map((o) => [o.text, o.note]);
    };
    const row = async () => (await refresh(), (await app.chatExtras(cloudRef)).row);
    /** The Mac goes away and comes back. */
    const macOff = () => mac.close();
    const macOn = async () => {
      await resumeSession(mac);
      await queue.drain();
    };
    return { mac, app, net, tokens, cloud, wake, wakes, ran, env, thread, say, ref, cloudRef, page, send, outgoing, row, refresh, macOff, macOn };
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
    expect(await t.send(t.ref, answer, ask.binding)).toEqual({ view: 'sent' });
    // Answered here: the question is not offered twice while it waits.
    const extras = await t.app.chatExtras(t.ref);
    expect(phoneMacAsk(page, true, phoneOutgoing(t.ref, extras.state, extras.queue, page.messages, extras.sends))).toBeNull();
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

  it('sends a cloud chat’s Plan switch with the message, and reads it back from the row', async () => {
    const t = await setup();
    const planMode = async () => (await t.row())?.chats.c?.planMode;
    expect(await t.send(t.cloudRef, 'plan this', undefined, true)).toEqual({ view: 'sent' });
    await eventually(async () => (await planMode()) === true, 10_000, 'Plan on in the row');
    // Left alone, the chat stays in Plan mode; switched off, it leaves.
    expect(await t.send(t.cloudRef, 'still planning')).toEqual({ view: 'sent' });
    expect(await planMode()).toBe(true);
    expect(await t.send(t.cloudRef, 'now do it', undefined, false)).toEqual({ view: 'sent' });
    await eventually(async () => (await planMode()) === false, 10_000, 'Plan off in the row');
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

  /** The phone loses its network and gets it back. */
  async function away(t: Awaited<ReturnType<typeof setup>>, meanwhile: () => Promise<void>) {
    t.net.down = true;
    t.app.close();
    await meanwhile();
    t.net.down = false;
    t.app.close();
  }

  const waiting = async (t: Awaited<ReturnType<typeof setup>>, text: string) =>
    eventually(async () => (await t.refresh(), (await t.outgoing(t.ref)).some(([said, note]) => said === text && note === 'Waiting for your Mac.')), 30_000, `${text} waiting`);

  it('drops a Stop the machine cannot take, and says nothing is running', async () => {
    const t = await setup();
    await t.cloud.stop();
    await until(() => stack!.host.router.connectedMachines().length === 0, 5000, 'stopped');
    expect(await t.app.stopChat(stack!.relayUrl, t.tokens, t.cloud.workspaceId, 'c', 'turn-1')).toEqual({ view: 'refused', reason: 'Nothing is running: the workspace is stopped.' });
    expect((await t.app.chatExtras(t.cloudRef)).state.ops).toEqual([]);
    expect(t.wakes).toEqual([]);

    await away(t, async () => {
      expect(await t.send(t.ref, 'after the stop')).toEqual({ view: 'queued' });
    });
    await waiting(t, 'after the stop');
  });

  it('holds back only the workspace that will not wake, not every later message', async () => {
    const t = await setup();
    await t.cloud.stop();
    await until(() => stack!.host.router.connectedMachines().length === 0, 5000, 'stopped');
    t.wake.fails = true;
    expect(await t.send(t.cloudRef, 'for the capped machine')).toEqual({ view: 'queued' });
    expect(await t.outgoing(t.cloudRef)).toEqual([['for the capped machine', 'Not sent yet: the workspace did not wake. It will be tried again.']]);

    await away(t, async () => {
      expect(await t.send(t.ref, 'for the Mac')).toEqual({ view: 'queued' });
      expect(await t.send(t.cloudRef, 'behind it')).toEqual({ view: 'queued' });
    });
    await waiting(t, 'for the Mac');
    await t.macOn();
    expect(t.ran).toEqual(['for the Mac']);
    // Its own workspace's messages wait, in order.
    expect((await t.app.chatExtras(t.cloudRef)).state.ops.map((o) => o.op.payload.text)).toEqual(['for the capped machine', 'behind it']);

    t.wake.fails = false;
    t.cloud.start();
    await until(() => t.cloud.host.connected, 5000, 'back up');
    await eventually(async () => {
      t.app.close(); // a new session replays at once
      await t.refresh();
      return (await t.app.chatExtras(t.cloudRef)).state.ops.length === 0;
    }, 30_000, 'both sent');
    await until(() => t.cloud.host.store.chat('c')?.turns.filter((turn) => turn.state === 'done').length === 2, 15_000, 'turns');
    expect((await t.page(t.cloudRef))!.messages.filter((m) => m.role === 'user').map((m) => m.text)).toEqual(['for the capped machine', 'behind it']);
    expect(await t.outgoing(t.cloudRef)).toEqual([]);
  });

  it('keeps what was sent on screen with the cloud lost, and says when it was not taken', async () => {
    const t = await setup();
    t.macOff();
    await t.send(t.ref, 'still there?');
    stack!.stopHost();
    await until(() => !t.app.view().connected, 10_000, 'offline');
    const offline = await t.app.chatExtras(t.ref);
    expect(offline.queue).toEqual([]);
    expect(phoneOutgoing(t.ref, offline.state, offline.queue, [], offline.sends).map((o) => [o.text, o.note])).toEqual([['still there?', 'Waiting for your Mac.']]);

    await stack!.startHost();
    await until(() => stack!.host.relayMerged, 10_000, 'back');
    await resumeSession(t.mac);
    // Eight days on, the Mac never came.
    (stack!.host as unknown as { now: () => number }).now = () => Date.now() + 8 * 24 * 60 * 60 * 1000;
    await eventually(async () => (await t.refresh(), t.app.view().mirror.notSent?.includes(t.thread.id) ?? false), 30_000, 'told');
    const [only] = phoneOutgoing(t.ref, offline.state, [], [], (await t.app.chatExtras(t.ref)).sends);
    expect(only).toMatchObject({ text: 'still there?', note: 'Not sent: your Mac did not take it within 7 days.', failed: true });
    // The list says so too, without the chat being opened.
    const view = t.app.view();
    const list = mergePhoneList<ListProject>({ live: null, host: view.deviceId!, connected: view.connected, syncedAt: view.syncedAt, mirror: view.mirror, cloud: view.workspaces, places: view.places });
    expect(list.flatMap((p) => p.worktrees).flatMap((w) => w.chats).find((c) => c.id === t.thread.id)!.preview).toBe('Message not sent');

    await t.app.dismissSend(only!.id, t.thread.id);
    // Put away for good, though the host still lists it.
    await t.refresh();
    const after = await t.app.chatExtras(t.ref);
    expect(after.queue).toHaveLength(1);
    expect(phoneOutgoing(t.ref, after.state, after.queue, [], after.sends)).toEqual([]);
    expect(t.app.view().mirror.notSent).toBeUndefined();
  });

  it('says it went when the Mac reports one the host had given up on', async () => {
    const t = await setup();
    t.macOff();
    await t.send(t.ref, 'slow to report');
    (stack!.host as unknown as { now: () => number }).now = () => Date.now() + 8 * 24 * 60 * 60 * 1000;
    await eventually(async () => (await t.refresh(), t.app.view().mirror.notSent?.includes(t.thread.id) ?? false), 30_000, 'told');

    await resumeSession(t.mac);
    const [item] = await readQueue(t.mac);
    await setQueued(t.mac, item!.message.id, 'delivered');
    // The list hears it without the chat being opened.
    await eventually(async () => (await t.refresh(), t.app.view().mirror.notSent === undefined), 30_000, 'heard it went');
    expect(await t.outgoing(t.ref)).toEqual([['slow to report', 'Delivered to your Mac.']]);
  });

  it('stops saying a message was not sent once the chat shows it', async () => {
    const t = await setup();
    /** Sent, run and mirrored, and then gone from the host's queue without the phone having heard. */
    const forgotten = async (text: string, opened: boolean) => {
      t.macOff();
      await t.send(t.ref, text);
      await t.macOn();
      t.say([{ role: 'user', text: `Phone\n\n${text}`, ts: new Date().toISOString() }]);
      await t.env.pass();
      if (opened) await t.page(t.ref);
      mirrorState(stack!.host).mirror.files.writeJson('queue', [], true);
      await t.app.chatExtras(t.ref);
    };

    // The phone has no copy of the chat yet: the list cannot know, until the chat is opened.
    await forgotten('first', false);
    expect(t.app.view().mirror.notSent).toEqual([t.thread.id]);
    await t.page(t.ref);
    expect(t.app.view().mirror.notSent).toBeUndefined();

    // With the chat saved here, it never says so.
    await forgotten('second', true);
    expect(t.app.view().mirror.notSent).toBeUndefined();
    expect(await t.outgoing(t.ref)).toEqual([]);
  });

  it('says a send is unconfirmed when the host no longer knows of it, and says the Mac is away only when it is', () => {
    const send = { id: 'a', chatId: 'c1', text: 'hello', at: 1000, state: 'waiting' as const };
    const ref: PhoneChatRef = { kind: 'mac', chatId: 'c1', title: 'One' };
    const none = { ops: [], opsDone: [] };
    const lost = phoneSends([send], none, []);
    expect(lost.map((s) => s.state)).toEqual(['lost']);
    expect(phoneOutgoing(ref, none, [], [], lost)[0]).toMatchObject({ failed: true, note: 'Not confirmed: your cloud no longer has it. Check the chat before sending it again.' });
    expect(phoneOutgoing(ref, none, [], [{ role: 'user', ts: new Date(2000).toISOString(), text: 'Phone\n\nhello' }], lost)).toEqual([]);
    // With the host not read, the saved state stands.
    expect(phoneSends([send], none, null)).toEqual([send]);

    expect(phoneMacNote('running', false)).toBe('Was working on your Mac. To stop it, open it with your Mac on.');
    expect(phoneMacNote('running', true)).toBeNull();
    expect(phoneMacNote('idle', false)).toBeNull();
  });
});

describe('what the phone says of a message waiting for the Mac', () => {
  it('says whether the cloud is starting on it, will, or why not', () => {
    const none = { ops: [] };
    const send = { id: 'm1', chatId: 'c1', hostId: 'h1', text: 'ship it', at: 1000, state: 'waiting' as const };
    const ref = { chatId: 'c1', hostId: 'h1' } as PhoneChatRef;
    const noted = (extra: object) => {
      const item = { message: { id: 'm1', chatId: 'c1', text: 'ship it', at: 1000 }, sig: '', state: 'waiting', changedAt: 1000, ...extra };
      const sends = phoneSends([{ ...send, soon: true as const }], none, [item as never]);
      return phoneOutgoing(ref, none, [], [], sends)[0]!.note;
    };
    expect(noted({})).toBe('Waiting for your Mac.');
    expect(noted({ soon: true })).toBe('Waiting for your Mac. Your cloud runs it if the Mac stays away.');
    expect(noted({ why: 'it is not copied to your cloud' })).toBe('Waiting for your Mac. Your cloud is not running it: it is not copied to your cloud.');
    expect(noted({ by: 'cloud' })).toBe('Your cloud is starting on it.');
    expect(noted({ by: 'cloud', state: 'delivered' })).toBe('Running in your cloud.');
  });
});
