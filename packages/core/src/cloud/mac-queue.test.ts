import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyThread, updateThread, writeThread } from '../store/thread-store.js';
import { planQuestionsSignature } from '../plan/ask-user.js';
import type { Thread } from '../types/thread.js';
import { addClient, removeClient } from './client/client-flows.js';
import { enqueue, sendOp } from './client/client-outbox.js';
import type { CloudClient } from './client/cloud-client.js';
import { queueForMac, readQueue } from './client/queue-client.js';
import { signQueuedMessage, type QueuedMessage } from './queued-wire.js';
import { MacQueue } from './mac-queue.js';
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
      return { thread, signature };
    };
    const open = asked('open');
    const moved = asked('moved');
    await t.say(open.thread.id, 'Four', open.signature);
    await t.say(moved.thread.id, 'Five', moved.signature);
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
});
