import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createPhoneCloud, type PhoneCloud } from '../../../../apps/mobile/phone-cloud-core.ts';
import { CACHED_CHATS, mirrorChatKey, phoneMirrorCache, withNewestPage, withOlderPage, type ShownChat } from '../../../../apps/mobile/phone-cloud-mirror.ts';
import { mergePhoneList } from '../../../../apps/mobile/phone-one-list.ts';
import { dispatchPhoneCloud, setPhoneCloudEnroller } from '../remote/phone-cloud.js';
import { listMac } from './list-ids.js';
import { addClient, lockCloud, removeClient } from './client/client-flows.js';
import type { CloudClient } from './client/cloud-client.js';
import type { MirrorRow } from './mirror-wire.js';
import { canary, openWs, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { agentMessage, mirrorMac, userMessage } from './testing/mirror-mac.js';
import { transcriptPage } from './workspace/transcript-page.js';

/**
 * F12 on the phone (docs/system/self-hosted-cloud.md §25.7): the phone's own
 * cloud module against a real relay and host, with maps standing in for
 * AsyncStorage and the keychain. What needs a device: the two stores, the
 * screens, and Android's storage limits.
 */

const memory = () => {
  const map = new Map<string, string>();
  return { map, getItem: async (k: string) => map.get(k) ?? null, setItem: async (k: string, v: string) => void map.set(k, v), removeItem: async (k: string) => void map.delete(k) };
};
const settled = () => new Promise((r) => setTimeout(r, 50));

describe('F12: the phone reads the mirror', { timeout: 60_000 }, () => {
  let stack: CloudStack | undefined;
  const closers: (() => void)[] = [];
  afterEach(async () => {
    setPhoneCloudEnroller(null);
    for (const close of closers.splice(0)) close();
    await stack?.close();
    stack = undefined;
  });

  async function setup() {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const env = mirrorMac(() => mac);
    const storage = memory();
    const keychain = memory();
    const make = (): PhoneCloud => {
      const app = createPhoneCloud({ storage, secure: keychain, randomBytes: (n) => new Uint8Array(randomBytes(n)), openSocket: openWs });
      closers.push(() => app.close());
      return app;
    };
    closers.push(() => env.close(), () => mac.close());
    const said = canary();
    const chat = env.chat(env.project('app'), { title: 'Fix the login' });
    env.say(chat, userMessage(said), agentMessage('Fixed.'));
    await env.pass();
    const app = make();
    await enrol(app, mac);
    const tokens = [stack.phoneSession];
    await app.refresh(stack.relayUrl, tokens);
    return { mac, env, chat, said, app, make, storage, tokens, relayUrl: stack.relayUrl };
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
    await settled();
  }

  /** The one list as the phone builds it with the Mac off (C9). */
  const listed = (app: PhoneCloud) => {
    const view = app.view();
    return mergePhoneList({ live: null, host: view.deviceId!, connected: view.connected, syncedAt: view.syncedAt, mirror: view.mirror, cloud: view.workspaces, places: view.places });
  };

  const chatKeys = (map: Map<string, string>) => [...map.keys()].filter((k) => k.startsWith('sideboard.cloud-chat.') || k === 'sideboard.cloud-mirror');

  it('lists under projects and reads with the Mac off, and keeps a copy outside the one saved value', async () => {
    const t = await setup();
    t.mac.close();
    await t.app.refresh(t.relayUrl, t.tokens);
    const [project] = listed(t.app);
    expect(project).toMatchObject({ name: 'app', worktrees: [{ where: expect.stringContaining(`${listMac().name} · offline, as of `), chats: [{ id: t.chat.id, title: 'Fix the login' }] }] });

    expect(await t.app.savedChat(t.chat.id)).toBeNull();
    const page = await t.app.readChat(t.relayUrl, t.tokens, t.chat.id);
    expect(page!.messages.map((m) => m.text)).toEqual([t.said, 'Fixed.']);
    await settled();
    expect(t.storage.map.get(mirrorChatKey(t.chat.id))).toContain(t.said);
    expect(t.storage.map.get('sideboard.cloud-client')).not.toContain(t.said);
    expect(t.storage.map.get('sideboard.cloud-client')).not.toContain('Fix the login');

    // A new app process, and the host gone: the list and the chat it opened are still there, marked saved.
    t.app.close();
    stack!.stopHost();
    const again = t.make();
    await again.hydrate();
    expect(listed(again)[0]!.worktrees[0]!.where).toContain(`${listMac().name} · saved, as of `);
    expect((await again.savedChat(t.chat.id))!.messages.map((m) => m.text)).toEqual([t.said, 'Fixed.']);
  });

  it('deletes cached chats with the list when the phone is removed', async () => {
    const t = await setup();
    await t.app.readChat(t.relayUrl, t.tokens, t.chat.id);
    await settled();
    expect(chatKeys(t.storage.map)).toHaveLength(2);
    await removeClient(t.mac, JSON.parse(t.storage.map.get('sideboard.cloud-client')!).state.device.publicKey);
    await until(() => chatKeys(t.storage.map).length === 0, 5000, 'cache deleted');
    expect(t.app.view().mirror.rows).toEqual([]);
    expect(await t.app.savedChat(t.chat.id)).toBeNull();
  });

  it('deletes cached chats on a Lock from the Mac', async () => {
    const t = await setup();
    await t.app.readChat(t.relayUrl, t.tokens, t.chat.id);
    await settled();
    await lockCloud(t.mac);
    await t.app.refresh(t.relayUrl, t.tokens);
    await until(() => chatKeys(t.storage.map).length === 0, 5000, 'cache deleted');
    expect(t.app.view().mirror.rows).toEqual([]);
  });

  it('deletes a cached chat that left the list', async () => {
    const t = await setup();
    await t.app.readChat(t.relayUrl, t.tokens, t.chat.id);
    await settled();
    t.chat.status = 'archived';
    await t.env.pass();
    await t.app.refresh(t.relayUrl, t.tokens);
    await until(() => !t.storage.map.has(mirrorChatKey(t.chat.id)), 5000, 'cache deleted');
    expect(await t.app.savedChat(t.chat.id)).toBeNull();
    expect(await t.app.readChat(t.relayUrl, t.tokens, t.chat.id)).toBeNull();
  });
});

describe('F12: the phone’s cache bounds', () => {
  const row = (chatIds: string[]): MirrorRow => ({
    id: 'w', project: 'app', projectId: 'p', title: 't', branch: 'b', leader: 'mac', macOnline: true, syncedAt: 1,
    chats: chatIds.map((chatId) => ({ chatId, title: chatId, agent: 'claude', status: 'idle', waits: false, updatedAt: 1 })),
  });

  it(`keeps the newest page of ${CACHED_CHATS} chats at most, and keeps nothing read across a clear`, async () => {
    const storage = memory();
    const ids = Array.from({ length: CACHED_CHATS + 3 }, (_, i) => `c${i}`);
    let release = () => {};
    let held: Promise<void> | null = null;
    const client = {
      async request(message: Record<string, unknown>) {
        await held;
        const type = message.type === 'mirror-list' ? 'mirror-list-page' : 'mirror-chat-page';
        return message.type === 'mirror-list'
          ? { type, rid: message.rid, rows: [row(ids)], next: null, macOnline: true }
          : { type, rid: message.rid, page: { chatId: message.chatId, title: '', messages: [], more: false, from: 0, status: 'idle' } };
      },
    };
    const cache = phoneMirrorCache(storage, () => {});
    await cache.sync(client);
    for (const id of ids) await cache.read(client, id);
    await cache.settled();
    const kept = [...storage.map.keys()].filter((k) => k.startsWith('sideboard.cloud-chat.'));
    expect(kept.sort()).toEqual(ids.slice(3).map(mirrorChatKey).sort());

    held = new Promise<void>((r) => (release = r));
    const late = cache.read(client, ids[0]!);
    const sync = cache.sync(client);
    await cache.clear();
    release();
    await Promise.all([late, sync]);
    await cache.settled();
    expect([...storage.map.keys()]).toEqual([]);
    expect(cache.view().rows).toEqual([]);
  });
});

describe('F12: a chat that moves on while it is open', () => {
  const all = (count: number) => Array.from({ length: count }, (_, i) => agentMessage(`${i} ${'x'.repeat(10_000)}`));
  const page = (count: number, before?: number): ShownChat => transcriptPage(all(count), { status: 'idle', lastError: null }, before);
  /** The index each shown message says it has, against where the screen puts it. */
  const whole = (shown: ShownChat, count: number) => {
    expect(shown.messages.map((m) => Number(m.text.split(' ')[0]))).toEqual(Array.from({ length: count - shown.from }, (_, i) => shown.from + i));
  };

  it('keeps the older messages while the new page meets them', () => {
    const first = page(42);
    let shown = withNewestPage(null, first);
    shown = withOlderPage(shown, page(42, shown.from));
    const from = shown.from;
    shown = withNewestPage(shown, page(47));
    expect(shown.from).toBe(from);
    whole(shown, 47);
  });

  it('starts again from the new page when messages would be missing between', () => {
    let shown = withNewestPage(null, page(42));
    shown = withOlderPage(shown, page(42, shown.from));
    const next = page(80);
    expect(next.from).toBeGreaterThan(42);
    shown = withNewestPage(shown, next);
    expect(shown.from).toBe(next.from);
    whole(shown, 80);
    // An older page asked for before that no longer meets what is shown.
    expect(withOlderPage(shown, page(42, 24))).toBe(shown);
    const older = withOlderPage(shown, page(80, shown.from));
    expect(older.from).toBeLessThan(shown.from);
    whole(older, 80);
  });
});

describe('F12: the phone’s saved state', () => {
  it('writes nothing over it while it is still being read', async () => {
    const storage = memory();
    const saved = JSON.stringify({ deviceId: 'd1', offerDismissed: 'kept' });
    storage.map.set('sideboard.cloud-client', saved);
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    const slow = { ...storage, getItem: async (k: string) => (k === 'sideboard.cloud-mirror' ? (await held, null) : storage.getItem(k)) };
    const app = createPhoneCloud({ storage: slow, secure: memory(), randomBytes: (n) => new Uint8Array(randomBytes(n)), openSocket: openWs });
    const loading = app.hydrate();
    await settled();
    app.dismissOffer('another');
    await settled();
    expect(storage.map.get('sideboard.cloud-client')).toBe(saved);
    release();
    await loading;
    app.close();
  });

  it('removes an evicted page before the index stops naming it', async () => {
    const storage = memory();
    const ops: string[] = [];
    const logged = {
      getItem: storage.getItem,
      setItem: async (k: string, v: string) => (ops.push(k === 'sideboard.cloud-mirror' ? `index ${(JSON.parse(v) as { chats: string[] }).chats.includes('c0')}` : 'page'), storage.setItem(k, v)),
      removeItem: async (k: string) => (ops.push(`remove ${k}`), storage.removeItem(k)),
    };
    const client = {
      async request(message: Record<string, unknown>) {
        return { type: 'mirror-chat-page', rid: message.rid, page: { chatId: message.chatId, title: '', messages: [], more: false, from: 0, status: 'idle' } };
      },
    };
    const cache = phoneMirrorCache(logged, () => {});
    for (let i = 0; i <= CACHED_CHATS; i++) await cache.read(client, `c${i}`);
    await cache.settled();
    const removed = ops.indexOf(`remove ${mirrorChatKey('c0')}`);
    expect(removed).toBeGreaterThan(-1);
    expect(removed).toBeLessThan(ops.indexOf('index false'));
  });
});
