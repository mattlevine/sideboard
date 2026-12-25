import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyThread, readThread, updateThread, writeThread } from '../store/thread-store.js';
import { planQuestionsSignature } from '../plan/ask-user.js';
import type { Thread } from '../types/thread.js';
import { addClient, removeClient } from './client/client-flows.js';
import { enqueue, sendOp } from './client/client-outbox.js';
import type { CloudClient } from './client/cloud-client.js';
import { queueForMac, readQueue, setQueued } from './client/queue-client.js';
import { mirrorState } from './host/host-mirror-ops.js';
import { setKeptOnThisMac } from './mac-mirror-settings.js';
import { MacQueue } from './mac-queue.js';
import { questionBinding, signQueuedMessage, type QueuedMessage } from './queued-wire.js';
import { startCloudStack, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';

/**
 * C10 (docs/system/self-hosted-cloud.md §25.3, T15a): a message written while
 * the Mac is away waits on the cloud host, and the Mac checks it and runs it
 * once. A real relay, host and both devices; only the chat's turn is faked.
 */
describe('C10: messages that wait for the Mac', { timeout: 60_000 }, () => {
  let stack: CloudStack | undefined;
  const closers: (() => unknown)[] = [];
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const close of closers.splice(0).reverse()) await close();
    await stack?.close();
    stack = undefined;
  });

  async function setup() {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const phone = await addPhone(stack, mac);
    const dir = mkdtempSync(join(tmpdir(), 'mac-queue-'));
    closers.push(() => rmSync(dir, { recursive: true, force: true }), () => mac.close(), () => phone.close());
    vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'data'));
    const chat = (title: string): Thread => {
      const thread = createEmptyThread({ title, sourceType: 'branch', sourceRef: title, branchName: `thread/${title}`, worktreePath: join(dir, title), repoPath: join(dir, 'repo'), agent: 'claude' });
      writeThread(thread);
      return thread;
    };
    const ran: { chat: string; text: string }[] = [];
    let fail = 0;
    let clock = 0;
    const changes = vi.fn();
    /** A Mac as it is after a restart: the same folder, nothing in memory. */
    const queue = (client: CloudClient = mac) =>
      new MacQueue({
        dir: () => join(dir, 'cloud'),
        client: () => client,
        send: async (thread, text) => {
          if (fail-- > 0) throw new Error('could not keep it');
          ran.push({ chat: thread.id, text });
        },
        changed: changes,
        now: () => Date.now() + clock,
      });
    const states = async (client: CloudClient = phone) => Object.fromEntries((await readQueue(client)).map((i) => [i.message.text, [i.state, i.reason]]));
    const say = (chatId: string, text: string, ask?: string) => queueForMac(phone, { chatId, text, ...(ask ? { ask } : {}) });
    return {
      mac,
      phone,
      dir,
      chat,
      ran,
      changes,
      queue,
      states,
      say,
      failNext: () => (fail = 1),
      wait: (ms: number) => (clock += ms),
    };
  }

  it('holds what the phone sends while the Mac is away, and runs it once', async () => {
    const t = await setup();
    const one = t.chat('one');
    expect((await t.say(one.id, 'ship it')).view).toBe('sent');
    expect((await t.say(one.id, 'and then rest')).view).toBe('sent');
    expect(await t.states()).toEqual({ 'ship it': ['waiting', undefined], 'and then rest': ['waiting', undefined] });
    expect(t.ran).toEqual([]);

    const first = t.queue();
    await Promise.all([first.drain(), first.drain()]);
    await t.queue().drain();
    expect(t.ran).toEqual([
      { chat: one.id, text: 'ship it' },
      { chat: one.id, text: 'and then rest' },
    ]);
    expect(await t.states()).toEqual({ 'ship it': ['delivered', undefined], 'and then rest': ['delivered', undefined] });
  });

  it('keeps it waiting when the chat could not take it, and tries again', async () => {
    const t = await setup();
    const one = t.chat('one');
    await t.say(one.id, 'ship it');
    t.failNext();
    await expect(t.queue().drain()).rejects.toThrow('could not keep it');
    expect(await t.states()).toEqual({ 'ship it': ['waiting', undefined] });
    await t.queue().drain();
    expect(t.ran).toHaveLength(1);
  });

  it('refuses what no device signed, and what a removed device left', async () => {
    const t = await setup();
    const one = t.chat('one');
    const forged: QueuedMessage = { v: 1, id: randomBytes(16).toString('base64url'), host: t.phone.state.pinnedHostKey!, device: t.phone.device.publicKey, chatId: one.id, text: 'forged', at: Date.now() };
    // Signed by a key that is not the named device's: the host takes it on the phone's session, the Mac does not.
    const signed = signQueuedMessage(t.mac.state.device.secretKey, forged);
    expect((await sendOp(t.phone, enqueue(t.phone, 'mac-message', signed, { opId: forged.id }))).view).toBe('applied');
    await t.queue().drain();
    expect(await t.states()).toEqual({ forged: ['refused', 'not signed by your device'] });

    await t.say(one.id, 'from a lost phone');
    await removeClient(t.mac, t.phone.device.publicKey);
    await t.queue().drain();
    expect(t.ran).toEqual([]);
    // Settled on the host (the Mac is asked only about what is open), and remembered here with why.
    expect(await readQueue(t.mac)).toEqual([]);
    expect(readFileSync(join(t.dir, 'cloud', 'queued.json'), 'utf8')).toContain('that device was removed');
  });

  it('asks again after a day, and sends only on a yes', async () => {
    const t = await setup();
    const one = t.chat('one');
    await t.say(one.id, 'old one');
    await t.say(one.id, 'another');
    t.wait(25 * 60 * 60 * 1000);
    const mac = t.queue();
    await mac.drain();
    expect(t.ran).toEqual([]);
    expect(mac.held().map((h) => [h.title, h.text, h.why])).toEqual([
      ['one', 'old one', 'old'],
      ['one', 'another', 'old'],
    ]);
    expect(t.changes).toHaveBeenCalled();
    expect((await t.states())['old one']).toEqual(['held', undefined]);

    const [first, second] = mac.held();
    expect(await mac.decide(first!.id, true)).toEqual({ ok: true, message: 'Sent.' });
    expect(await mac.decide(second!.id, false)).toEqual({ ok: true, message: 'Discarded.' });
    expect((await mac.decide(first!.id, true)).ok).toBe(false);
    await mac.drain();
    expect(t.ran).toEqual([{ chat: one.id, text: 'old one' }]);
    expect(mac.held()).toEqual([]);
    expect(await t.states()).toEqual({ 'old one': ['delivered', undefined], another: ['refused', 'discarded on your Mac'] });
  });

  it('never runs one twice, whatever the device’s clock said', async () => {
    const t = await setup();
    const one = t.chat('one');
    const day = 24 * 60 * 60 * 1000;
    const at = (text: string, offset: number) => {
      const message: QueuedMessage = { v: 1, id: randomBytes(16).toString('base64url'), host: t.phone.state.pinnedHostKey!, device: t.phone.device.publicKey, chatId: one.id, text, at: Date.now() + offset };
      return sendOp(t.phone, enqueue(t.phone, 'mac-message', signQueuedMessage(t.phone.state.device!.secretKey, message), { opId: message.id }));
    };
    await at('far ahead', 8 * day);
    await at('a little ahead', day / 2);
    await t.queue().drain();
    expect(t.ran.map((r) => r.text)).toEqual(['a little ahead']);
    // Still remembered when a host could offer it again as if new.
    const ledger = JSON.parse(readFileSync(join(t.dir, 'cloud', 'queued.json'), 'utf8')) as Record<string, { at: number }>;
    expect(Object.values(ledger).every((e) => e.at >= Date.now() + day / 2 - 60_000)).toBe(true);
    expect((await t.states())['far ahead']).toEqual(['refused', 'the clock on that device is wrong']);
  });

  it('asks rather than sends twice when it stopped in the middle', async () => {
    const t = await setup();
    const one = t.chat('one');
    await t.say(one.id, 'half sent');
    const [item] = await readQueue(t.mac);
    // As a Mac that stopped between taking it and hearing the chat had it.
    mkdirSync(join(t.dir, 'cloud'), { recursive: true });
    writeFileSync(join(t.dir, 'cloud', 'queued.json'), JSON.stringify({ [item!.message.id]: { state: 'taken', at: Date.now(), signed: { message: item!.message, sig: item!.sig } } }));
    const mac = t.queue();
    await mac.drain();
    expect(t.ran).toEqual([]);
    expect(mac.held().map((h) => h.why)).toEqual(['unsure']);
  });

  it('answers only the question that is still waiting', async () => {
    const t = await setup();
    const asked = (title: string) => {
      const thread = t.chat(title);
      const questions = [{ question: `Which in ${thread.worktreePath}?`, options: [{ label: 'Four' }, { label: 'Five' }] }];
      updateThread(thread.id, { messages: [{ role: 'agent', text: '', ts: new Date().toISOString(), parts: [{ type: 'tool', id: 'q1', name: 'ask_user', input: { questions }, status: 'done' }] }] } as Partial<Thread>);
      // What the phone computes from the mirrored chat, where the Mac's paths are placeholders.
      const signature = planQuestionsSignature([{ question: 'Which in {{sideboard:worktree}}?', options: [{ label: 'Four' }, { label: 'Five' }] }] as never);
      return { thread, binding: questionBinding(readThread(thread.id)!.messages.at(-1)!.ts, 'q1', signature) };
    };
    const open = asked('open');
    const moved = asked('moved');
    await t.say(open.thread.id, 'Four', open.binding);
    await t.say(moved.thread.id, 'Five', moved.binding);
    updateThread(moved.thread.id, { messages: [{ role: 'user', text: 'never mind', ts: new Date().toISOString() }] } as Partial<Thread>);
    await t.queue().drain();
    expect(t.ran).toEqual([{ chat: open.thread.id, text: 'Four' }]);
    expect(await t.states()).toEqual({ Four: ['delivered', undefined], Five: ['refused', 'that question is no longer waiting'] });
  });

  it('keeps one device from reading or settling another’s', async () => {
    const t = await setup();
    const one = t.chat('one');
    await t.say(one.id, 'mine');
    const tablet = await addPhone(stack!, t.mac, 'Tablet');
    closers.push(() => tablet.close());
    expect(await readQueue(tablet)).toEqual([]);
    const [item] = await readQueue(t.mac);
    await expect(tablet.request({ type: 'mirror-queue-set', id: item!.message.id, state: 'delivered' }, ['mirror-queue-ok'])).rejects.toThrow('only the owner Mac');
    await t.queue().drain();
    expect(t.ran).toHaveLength(1);
  });

  it('does not give an old answer to the same question asked again', async () => {
    const t = await setup();
    const one = t.chat('one');
    const questions = [{ question: 'Delete the branch?', options: [{ label: 'Yes' }, { label: 'No' }] }];
    const ask = (ts: string, call: string) => ({ role: 'agent', text: '', ts, parts: [{ type: 'tool', id: call, name: 'ask_user', input: { questions }, status: 'done' }] });
    const messages = (...next: unknown[]) => updateThread(one.id, { messages: next } as Partial<Thread>);
    const signature = planQuestionsSignature(questions as never);
    const first = ask('2026-12-25T10:00:00.000Z', 'q1');
    messages(first);
    await t.say(one.id, 'Yes', questionBinding(first.ts, 'q1', signature));
    // Answered at the Mac, and then asked again, word for word (a harness may reuse the call id).
    messages(first, { role: 'user', text: 'no', ts: '2026-12-25T10:01:00.000Z' }, ask('2026-12-25T10:02:00.000Z', 'q1'));
    await t.queue().drain();
    expect(t.ran).toEqual([]);
    expect(await t.states()).toEqual({ Yes: ['refused', 'that question is no longer waiting'] });
  });

  it('runs nothing in a project kept on this Mac, however the device came to list it', async () => {
    const t = await setup();
    const one = t.chat('one');
    await t.say(one.id, 'ship it');
    setKeptOnThisMac(join(t.dir, 'cloud'), one.repoPath, true);
    await t.queue().drain();
    expect(t.ran).toEqual([]);
    expect(await t.states()).toEqual({ 'ship it': ['refused', 'that project is kept on your Mac'] });
  });

  it('keeps the card when a yes did not go through, and never sends it without another', async () => {
    const t = await setup();
    const one = t.chat('one');
    await t.say(one.id, 'maybe sent');
    const [item] = await readQueue(t.mac);
    // Stopped mid-send a moment ago: young enough to have run unasked if it were forgotten.
    mkdirSync(join(t.dir, 'cloud'), { recursive: true });
    writeFileSync(join(t.dir, 'cloud', 'queued.json'), JSON.stringify({ [item!.message.id]: { state: 'taken', at: Date.now(), signed: { message: item!.message, sig: item!.sig } } }));
    const mac = t.queue();
    await mac.drain();
    t.failNext();
    expect(await mac.decide(item!.message.id, true)).toEqual({ ok: false, message: 'Not sent: could not keep it. It is still here.' });
    expect(mac.held().map((h) => [h.text, h.why])).toEqual([['maybe sent', 'unsure']]);
    await mac.drain();
    await t.queue().drain();
    expect(t.ran).toEqual([]);
    expect(await mac.decide(item!.message.id, true)).toEqual({ ok: true, message: 'Sent.' });
    expect(t.ran).toHaveLength(1);
  });

  it('asks about one the host has as held when this Mac has forgotten why', async () => {
    const t = await setup();
    const one = t.chat('one');
    await t.say(one.id, 'once asked about');
    const [item] = await readQueue(t.mac);
    await setQueued(t.mac, item!.message.id, 'held');
    const mac = t.queue();
    await mac.drain();
    expect(t.ran).toEqual([]);
    expect(mac.held().map((h) => h.why)).toEqual(['unsure']);
  });

  it('lets other chats go on when one cannot take its message', async () => {
    const t = await setup();
    const one = t.chat('one');
    const two = t.chat('two');
    await t.say(one.id, 'first');
    await t.say(one.id, 'behind it');
    await t.say(two.id, 'elsewhere');
    t.failNext();
    await expect(t.queue().drain()).rejects.toThrow('could not keep it');
    expect(t.ran.map((r) => r.text)).toEqual(['elsewhere']);
    await t.queue().drain();
    expect(t.ran.map((r) => r.text)).toEqual(['elsewhere', 'first', 'behind it']);
  });

  it('tells both sides when one waited past 7 days, and sends it to nobody', async () => {
    const t = await setup();
    const one = t.chat('one');
    await t.say(one.id, 'too late');
    // The host's clock, and the Mac's, a week and a day on.
    const later = 8 * 24 * 60 * 60 * 1000;
    (stack!.host as unknown as { now: () => number }).now = () => Date.now() + later;
    expect(await t.states()).toEqual({ 'too late': ['dropped', 'your Mac did not take it within 7 days'] });
    t.wait(later);
    const mac = t.queue();
    await mac.drain();
    expect(t.ran).toEqual([]);
    expect(mac.held().map((h) => [h.text, h.why])).toEqual([['too late', 'dropped']]);
    expect(t.changes).toHaveBeenCalled();
    expect(await t.states()).toEqual({ 'too late': ['refused', 'your Mac did not take it within 7 days'] });
    const [dropped] = mac.held();
    expect((await mac.decide(dropped!.id, true)).ok).toBe(false);
    expect(await mac.decide(dropped!.id, false)).toEqual({ ok: true, message: 'Dismissed.' });
    expect(mac.held()).toEqual([]);
    await mac.drain();
    expect(t.ran).toEqual([]);
  });

  it('says it went when the Mac could not report it and was away past 7 days', async () => {
    const t = await setup();
    const one = t.chat('one');
    const two = t.chat('two');
    await t.say(two.id, 'never taken');
    await t.say(one.id, 'ran');
    await t.say(one.id, 'half sent');
    const half = (await readQueue(t.mac)).find((i) => i.message.text === 'half sent')!;
    const mac = t.queue();
    const real = t.mac.request.bind(t.mac);
    const offline = vi.spyOn(t.mac, 'request').mockImplementation((message, types) => (message.type === 'mirror-queue-set' ? Promise.reject(new Error('offline')) : real(message, types)));
    // Chat two cannot take its own yet; chat one's runs, and the host never hears.
    t.failNext();
    mkdirSync(join(t.dir, 'cloud'), { recursive: true });
    writeFileSync(join(t.dir, 'cloud', 'queued.json'), JSON.stringify({ [half.message.id]: { state: 'taken', at: Date.now(), signed: { message: half.message, sig: half.sig } } }));
    await expect(mac.drain()).rejects.toThrow();
    expect(t.ran.map((r) => r.text)).toEqual(['ran']);
    offline.mockRestore();

    const later = 9 * 24 * 60 * 60 * 1000;
    (stack!.host as unknown as { now: () => number }).now = () => Date.now() + later;
    t.wait(later);
    await t.queue().drain();
    expect(t.ran.map((r) => r.text)).toEqual(['ran']);
    expect(await t.states()).toEqual({
      'never taken': ['refused', 'your Mac did not take it within 7 days'],
      ran: ['delivered', undefined],
      'half sent': ['held', undefined],
    });
    expect((await t.queue().decide(half.message.id, true)).ok).toBe(true);
    expect((await t.states())['half sent']).toEqual(['delivered', undefined]);
  });

  it('deletes what has expired from the host’s file when the queue is read', async () => {
    const t = await setup();
    const one = t.chat('one');
    await t.say(one.id, 'kept a month');
    await t.queue().drain();
    const stored = () => mirrorState(stack!.host).mirror.files.json<unknown[]>('queue');
    expect(stored()).toHaveLength(1);
    (stack!.host as unknown as { now: () => number }).now = () => Date.now() + 31 * 24 * 60 * 60 * 1000;
    expect(await readQueue(t.phone)).toEqual([]);
    expect(stored()).toEqual([]);
  });
});
