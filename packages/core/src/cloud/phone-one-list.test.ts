import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPhoneCloud, type PhoneCloud } from '../../../../apps/mobile/phone-cloud-core.ts';
import { isMirrorSource, listedChatIds, mergePhoneList, phoneCloudOrchestration, phoneHandsOver, phoneHostOffline, phoneLeadRef, phoneLiveFrom, phonePlan, type ListProject } from '../../../../apps/mobile/phone-one-list.ts';
import { phoneCloudPlaces, phoneCloudWorkspaces } from '../../../../apps/mobile/phone-cloud-view.ts';
import { dispatchPhoneCloud, setPhoneCloudEnroller } from '../remote/phone-cloud.js';
import { listPhoneSidebar } from '../remote/phone-chats.js';
import { generateHostSecretKey, generatePhoneToken, HostChannel, hostPublicKey, PhoneChannel } from '../remote/phone-e2ee.js';
import { createEmptyThread, listThreads, updateThread, writeThread } from '../store/thread-store.js';
import { addClient } from './client/client-flows.js';
import type { CloudClient } from './client/cloud-client.js';
import { HostWorkspaces } from './host/host-workspaces.js';
import { listMac, listProjectId, listWorkspaceId } from './list-ids.js';
import { setKeptOnThisMac } from './mac-mirror-settings.js';
import { updateMacCloudState } from './mac-state.js';
import type { MirrorRow } from './mirror-wire.js';
import type { CloudRow } from './workspace-rows.js';
import { openWs, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { mirrorMac } from './testing/mirror-mac.js';
import { startWorkspaces } from './testing/workspace-stack.js';

/**
 * C9 (docs/system/self-hosted-cloud.md §25.7): one list on the phone, the same
 * with the Mac on or off. The Mac's live list is `listPhoneSidebar` over a real
 * store, its copy goes through a real relay and host, and the phone's own
 * modules merge them. What needs a device: the screens.
 */

const memory = () => {
  const map = new Map<string, string>();
  return { map, getItem: async (k: string) => map.get(k) ?? null, setItem: async (k: string, v: string) => void map.set(k, v), removeItem: async (k: string) => void map.delete(k) };
};
const settled = () => new Promise((r) => setTimeout(r, 50));
/** Two changes in the same millisecond have no order: the phone and the host compare times. */
const later = () => new Promise((r) => setTimeout(r, 15));

/** What a person can tell apart: projects, rows and chats, in order. */
const shape = (list: ListProject[]) => list.map((p) => [p.name, p.worktrees.map((w) => [w.id, w.label, w.chats.map((c) => [c.id, c.title])])]);
const chatIds = (list: ListProject[]) => listedChatIds(list);
const rowsOf = (list: ListProject[]) => list.flatMap((p) => p.worktrees);
/** The Mac's name, as it pairs and as its copy says it. */
const macName = () => listMac().name;

describe('C9: one list, with the Mac on or off', { timeout: 120_000 }, () => {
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
    const ws = await startWorkspaces(stack);
    closers.push(() => ws.close(), () => mac.close());
    const cloudApp = await ws.machine({ project: '/app', repo: 'owner/app' });
    const cloudOther = await ws.machine({ project: '/other', repo: 'owner/other' });
    // Each has a chat: a cloud workspace with none is no agent, and is listed nowhere.
    for (const m of [cloudApp, cloudOther]) ws.workspaces.journalRow(m.workspaceId, { chatId: `chat_${m.workspaceId}`, queued: 0 });

    const dir = mkdtempSync(join(tmpdir(), 'one-list-'));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'data'));
    vi.stubEnv('SIDEBOARD_CLOUD_DIR', join(dir, 'mac-cloud'));
    updateMacCloudState((s) => ({ ...s, relay: { deviceId: stack!.deviceId, relayUrl: stack!.relayUrl, origin: stack!.origin }, ownerBound: { entryId: 'host-1', relayAckAt: 1 } }), join(dir, 'mac-cloud'));
    const repo = (name: string) => {
      const path = join(dir, 'repos', name);
      mkdirSync(path, { recursive: true });
      return path;
    };
    const paths = { app: repo('app'), site: repo('site'), secret: repo('sekrit-project') };
    const chat = (repoPath: string, title: string, worktree: string) => {
      const thread = createEmptyThread({ title, sourceType: 'branch', sourceRef: worktree, branchName: `thread/${worktree}`, worktreePath: join(dir, 'worktrees', worktree), repoPath, agent: 'claude' });
      writeThread(thread);
      return thread;
    };
    const login = chat(paths.app, 'Fix the login', 'login');
    const loginTwo = chat(paths.app, 'And the logout', 'login');
    const search = chat(paths.app, 'Search', 'search');
    const page = chat(paths.site, 'New page', 'page');
    const kept = chat(paths.secret, 'Do not copy me', 'hidden');

    const env = mirrorMac(() => mac, { stored: () => listThreads(), repoSlug: (path) => (path === paths.app ? 'owner/app' : path === paths.site ? 'owner/site' : undefined) });
    closers.push(() => env.close());
    // One settings folder in the app: the uploader and the sidebar both read it.
    for (const settings of [env.settingsDir, join(dir, 'mac-cloud')]) setKeptOnThisMac(settings, paths.secret, true);
    await env.pass();

    const storage = memory();
    const keychain = memory();
    const make = (): PhoneCloud => {
      const app = createPhoneCloud({ storage, secure: keychain, randomBytes: (n) => new Uint8Array(randomBytes(n)), openSocket: openWs });
      closers.push(() => app.close());
      return app;
    };
    const app = make();
    await enrol(app, mac);
    const tokens = [stack.phoneSession];
    const refresh = async (phone: PhoneCloud) => {
      await phone.refresh(stack!.relayUrl, tokens);
      await settled();
    };
    await refresh(app);
    await until(() => app.view().workspaces.length === 2 && app.view().mirror.rows.length > 0, 10_000, 'listed');
    return { mac, ws, env, app, make, storage, refresh, paths, chats: { login, loginTwo, search, page, kept }, cloud: { app: cloudApp.workspaceId, other: cloudOther.workspaceId } };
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

  /** The list as the app's hook builds it, with the Mac connected or not. */
  function list(phone: PhoneCloud, mac: 'on' | 'off'): ListProject[] {
    const sidebar = mac === 'on' ? listPhoneSidebar() : null;
    const live = sidebar && { projects: sidebar.projects as ListProject[], cloudHost: sidebar.cloudHost ?? null, mac: macName() };
    const host = phone.view().deviceId!;
    if (live && isMirrorSource(live, host, phone.view().mirror.rows)) {
      phone.sawLive(listedChatIds(live.projects), Date.now(), listedChatIds(live.projects.filter((p) => p.kept)));
      phone.sawProjects(live.projects);
    }
    const view = phone.view();
    return mergePhoneList<ListProject>({ live, host, connected: view.connected, syncedAt: view.syncedAt, mirror: view.mirror, cloud: view.workspaces, places: view.places });
  }

  it('shows the same rows with the Mac on and off, each saying which side leads', async () => {
    const t = await setup();
    const on = list(t.app, 'on');
    const off = list(t.app, 'off');

    expect(on.map((p) => p.name)).toEqual(['app', 'other', 'sekrit-project', 'site']);
    // The kept project is named with the Mac off, as needing it, with nothing under it; the rest is identical.
    expect(off.map((p) => p.name)).toEqual(['app', 'other', 'sekrit-project', 'site']);
    expect(off.find((p) => p.name === 'sekrit-project')).toMatchObject({ add: 'needs-mac', worktrees: [] });
    const withRows = (list: ListProject[]) => shape(list.filter((p) => p.name !== 'sekrit-project'));
    expect(withRows(off)).toEqual(withRows(on));
    // Projects that sync take a new workspace without the Mac, though the Mac was last seen on.
    expect(t.app.view().mirror.macOnline).toBe(true);
    expect(off.filter((p) => ['app', 'site'].includes(p.name)).map((p) => p.add)).toEqual(['mac-on', 'mac-on']);
    expect(on.every((p) => p.add === undefined)).toBe(true);
    for (const listed of [on, off]) {
      expect(new Set(chatIds(listed)).size).toBe(chatIds(listed).length);
      const ids = rowsOf(listed).map((w) => w.id);
      expect(new Set(ids).size).toBe(ids.length);
    }

    // The cloud workspace of the same repo sits in the Mac's project; one of another repo gets its own.
    const app = on.find((p) => p.name === 'app')!;
    expect(app.worktrees.map((w) => w.where!.split(' · ')[0])).toEqual([macName(), macName(), 'Your cloud']);
    expect(app.worktrees.at(-1)).toMatchObject({ id: t.cloud.app, readOnly: true });
    expect(on.find((p) => p.name === 'other')!.worktrees).toMatchObject([{ id: t.cloud.other }]);
    expect(rowsOf(on).filter((w) => !w.readOnly).every((w) => w.where === macName())).toBe(true);
    for (const row of rowsOf(off).filter((w) => w.where!.startsWith(macName()))) expect(row).toMatchObject({ readOnly: true, where: expect.stringContaining(`${macName()} · as of `) });

    // Of the kept project the phone saved its name, from the Mac's own list, and nothing else. None of it went to the host.
    const saved = JSON.stringify([...t.storage.map]);
    expect(t.app.view().mirror.macProjects).toContainEqual({ name: 'sekrit-project' });
    for (const word of ['Do not copy me', t.chats.kept.id, listProjectId(t.paths.secret)]) expect(saved).not.toContain(word);
    for (const word of ['sekrit-project', listProjectId(t.paths.secret)]) expect(JSON.stringify(t.env.sent)).not.toContain(word);

    // The Mac really off: marked, and how old.
    t.mac.close();
    await later();
    await t.refresh(t.app);
    await until(() => t.app.view().mirror.macOnline === false, 10_000, 'host sees the Mac off');
    expect(shape(list(t.app, 'off'))).toEqual(shape(off));
    expect(rowsOf(list(t.app, 'off'))[0]!.where).toContain(`${macName()} · offline, as of `);
    expect(list(t.app, 'off').map((p) => [p.name, p.add])).toEqual([['app', 'away'], ['other', undefined], ['sekrit-project', 'needs-mac'], ['site', 'away']]);
    // The host gone too, in a new app process: the saved copy, marked.
    t.app.close();
    stack!.stopHost();
    const again = t.make();
    await again.hydrate();
    expect(shape(list(again, 'off'))).toEqual(shape(off));
    expect(rowsOf(list(again, 'off')).map((w) => w.where)).toEqual(expect.arrayContaining([expect.stringContaining(`${macName()} · saved, as of `), expect.stringMatching(/^Your cloud · saved, as of \d/)]));
  });

  it('never shows a duplicate or a ghost row while the Mac goes on and off and chats are archived', async () => {
    const t = await setup();
    const unique = (listed: ListProject[]) => {
      expect(new Set(chatIds(listed)).size).toBe(chatIds(listed).length);
      expect(new Set(rowsOf(listed).map((w) => w.id)).size).toBe(rowsOf(listed).length);
      return listed;
    };
    const first = unique(list(t.app, 'on'));
    unique(list(t.app, 'off'));
    expect(shape(unique(list(t.app, 'on')))).toEqual(shape(first));

    // A kept project's chat archived while connected: not even its id is saved.
    expect(listPhoneSidebar().projects.filter((p) => p.kept).map((p) => p.name)).toEqual(['sekrit-project']);
    updateThread(t.chats.kept.id, { status: 'archived' });
    list(t.app, 'on');
    await settled();
    expect(JSON.stringify([...t.storage.map])).not.toContain(t.chats.kept.id);

    // Archived on the Mac, which goes off before it mirrors again: the copy still has it, the list does not.
    await later();
    updateThread(t.chats.loginTwo.id, { status: 'archived' });
    await later();
    expect(chatIds(unique(list(t.app, 'on')))).not.toContain(t.chats.loginTwo.id);
    expect(t.app.view().mirror.rows.flatMap((r) => r.chats.map((c) => c.chatId))).toContain(t.chats.loginTwo.id);
    expect(chatIds(unique(list(t.app, 'off')))).not.toContain(t.chats.loginTwo.id);
    await t.refresh(t.app);
    expect(chatIds(unique(list(t.app, 'off')))).not.toContain(t.chats.loginTwo.id);
    // Nor after the app starts again.
    t.app.close();
    const app = t.make();
    await app.hydrate();
    expect(chatIds(unique(list(app, 'off')))).not.toContain(t.chats.loginTwo.id);
    expect(chatIds(list(app, 'off'))).toContain(t.chats.login.id);

    // The Mac back on and mirroring again: still gone, and the two lists agree.
    await t.env.pass();
    await t.refresh(app);
    const synced = (mac: 'on' | 'off') => shape(unique(list(app, mac)).filter((p) => p.name !== 'sekrit-project'));
    expect(synced('off')).toEqual(synced('on'));

    // A whole workspace archived while the phone is not on the Mac: the copy drops the row.
    updateThread(t.chats.search.id, { status: 'archived' });
    await t.env.pass();
    await t.refresh(app);
    expect(rowsOf(unique(list(app, 'off'))).map((w) => w.label)).not.toContain('Search');
    expect(chatIds(list(app, 'off'))).not.toContain(t.chats.search.id);

    // Brought back on the Mac: listed once, on and off.
    await later();
    updateThread(t.chats.loginTwo.id, { status: 'idle' });
    expect(chatIds(unique(list(app, 'on')))).toContain(t.chats.loginTwo.id);
    await later();
    await t.env.pass();
    await t.refresh(app);
    expect(chatIds(unique(list(app, 'off')))).toContain(t.chats.loginTwo.id);

    // Archived on the cloud side: its row goes, Mac on or off.
    stack!.host.machines.update(t.cloud.app, { state: 'archived' });
    t.ws.workspaces.journalRow(t.cloud.app, { final: true }, 'archived');
    await t.refresh(app);
    expect(app.view().workspaces.map((w) => w.id)).toEqual([t.cloud.other]);
    for (const mac of ['on', 'off'] as const) expect(rowsOf(unique(list(app, mac))).map((w) => w.id)).not.toContain(t.cloud.app);
  });
});

describe('C9: merging the sources', () => {
  const chat = (id: string) => ({ id, title: id, status: 'idle', preview: '', updatedAt: '' });
  const mirrorRow = (id: string, chats: string[], extra: Partial<MirrorRow> = {}): MirrorRow => ({
    id, project: 'app', projectId: 'p-app', repo: 'owner/app', title: id, branch: 'b', leader: 'mac', macOnline: true, syncedAt: 100,
    chats: chats.map((chatId) => ({ chatId, title: chatId, agent: 'claude', status: 'running', waits: false, updatedAt: 1 })),
    ...extra,
  });
  const base = { host: 'h', connected: true, syncedAt: 1, cloud: [], places: {}, now: 200 };
  const live = (cloudHost: string | null, ...ids: string[]) => ({ cloudHost, mac: 'Studio', projects: [{ id: 'p-live', name: 'app', path: '/b/app', repo: 'owner/app', worktrees: [{ id: 'w-live', label: 'live', chats: ids.map(chat) }] }] });

  it('adds nothing of the copy to the list of the Mac it came from, and all of it to another Mac’s', () => {
    const rows = [mirrorRow('w1', ['a'])];
    // The Mac the copy came from, by the host it says it leads, or for an older Mac by a shared chat.
    expect(chatIds(mergePhoneList({ ...base, live: live('h', 'z'), mirror: { rows } }))).toEqual(['z']);
    expect(chatIds(mergePhoneList({ ...base, live: live(null, 'a'), mirror: { rows } }))).toEqual(['a']);
    // Another Mac: its live rows, and the copy of the one that is away.
    expect(chatIds(mergePhoneList({ ...base, live: live('other', 'z'), mirror: { rows } })).sort()).toEqual(['a', 'z']);
  });

  it('says what a chat was doing, not that it is doing it, once the Mac is off', () => {
    const [on] = mergePhoneList({ ...base, live: null, mirror: { rows: [mirrorRow('w1', ['a'])] } });
    expect(on!.worktrees[0]!.chats[0]).toMatchObject({ status: 'running', preview: 'Working' });
    const [off] = mergePhoneList({ ...base, live: null, mirror: { rows: [mirrorRow('w1', ['a'], { macOnline: false })] } });
    expect(off!.worktrees[0]!.chats[0]).toMatchObject({ status: 'idle', preview: 'Was working' });
  });

  it('does not name the Mac on a workspace the cloud leads', () => {
    const wheres = (rows: MirrorRow[], connected = true) => mergePhoneList({ ...base, connected, live: null, mirror: { rows } })[0]!.worktrees.map((w) => w.where!.split(' · ').slice(0, 2).join(' · '));
    expect(wheres([mirrorRow('w1', ['a'], { leader: 'cloud', mac: 'Laptop' })])[0]).toMatch(/^Your cloud · as of /);
    expect(wheres([mirrorRow('w1', ['a'], { leader: 'cloud', mac: 'Laptop' })], false)[0]).toMatch(/^Your cloud · saved, as of /);
  });

  const placeChat = (id: string, preview = 'Tap to open', running = false) => ({ id, title: id, preview, running, updatedAt: 1 });
  const chatsOf = (list: ListProject[]) => rowsOf(list).flatMap((w) => w.chats);

  it('keeps the Mac’s row for a chat the cloud took over, and says Cloud only while it works or waits, live or saved', () => {
    const cloud = [{ id: 'ws1', title: 'Cloud', meta: '' }];
    const rows = [mirrorRow('w1', ['a'], { leader: 'cloud', target: 'ws1' })];
    const merged = (macList: ReturnType<typeof live> | null, preview: string, running: boolean) =>
      mergePhoneList({ ...base, live: macList, mirror: { rows }, cloud, places: { ws1: { repo: 'owner/app', chatIds: ['a'], chats: [placeChat('a', preview, running)] } } });
    for (const macList of [null, live('h', 'a')]) {
      const working = merged(macList, 'Working', true);
      expect(rowsOf(working).map((w) => w.id)).toEqual([macList ? 'w-live' : 'w1']);
      expect(chatsOf(working)).toMatchObject([{ id: 'a', cloud: 'ws1', preview: 'Cloud · Working', status: 'running' }]);
      expect(chatsOf(merged(macList, 'Waiting on you', false))).toMatchObject([{ id: 'a', cloud: 'ws1', preview: 'Cloud · Waiting on you' }]);
      // Idle: still read and written where it leads, with no word about the cloud on it.
      const idle = chatsOf(merged(macList, 'Tap to open', false));
      expect(idle).toMatchObject([{ id: 'a', cloud: 'ws1' }]);
      expect(idle[0]!.preview).not.toContain('Cloud');
    }
  });

  it('lists nothing for a copy the Mac has retired, or for a workspace with no chat', () => {
    const cloud = [{ id: 'ws1', title: 'Old task', meta: '' }, { id: 'ws2', title: 'Throwaway', meta: '' }];
    const places = { ws1: { repo: 'owner/app', chatIds: ['gone'], chats: [placeChat('gone')] }, ws2: { repo: 'owner/app', chatIds: [], chats: [] } };
    const merged = mergePhoneList({ ...base, live: live('h', 'z'), mirror: { rows: [], cloudRetired: ['ws1/gone'] }, cloud, places });
    expect(rowsOf(merged).map((w) => w.id)).toEqual(['w-live']);
  });

  it('shows a copy the Mac retired once the cloud is doing something with it again: returned, then taken over again', () => {
    const cloud = [{ id: 'ws1', title: 'Cloud', meta: '' }];
    const shown = (rows: MirrorRow[], preview: string, running: boolean) =>
      chatsOf(mergePhoneList({ ...base, live: null, mirror: { rows, cloudRetired: ['ws1/a'] }, cloud, places: { ws1: { repo: 'owner/app', chatIds: ['a'], chats: [placeChat('a', preview, running)] } } }));
    const rows = [mirrorRow('w1', ['a'])];
    expect(shown(rows, 'Waiting on you', false)).toMatchObject([{ id: 'a', preview: 'Cloud · Waiting on you' }]);
    expect(shown(rows, 'Working', true)).toMatchObject([{ id: 'a', preview: 'Cloud · Working' }]);
    // The Mac's row says the cloud leads it again: read and written there, idle or not.
    expect(shown([mirrorRow('w1', ['a'], { leader: 'cloud', target: 'ws1' })], 'Tap to open', false)).toMatchObject([{ id: 'a', cloud: 'ws1' }]);
    expect(shown(rows, 'Tap to open', false)[0]).not.toHaveProperty('cloud');
  });

  it('opens a kept copy from the Mac’s one row, whether or not the Mac listed it as retired', () => {
    const cloud = [{ id: 'ws1', title: 'Cloud', meta: '' }];
    const places = { ws1: { repo: 'owner/app', chatIds: ['a'], chats: [placeChat('a')], kept: true } };
    for (const macList of [null, live('h', 'a')]) {
      const listed = chatsOf(mergePhoneList({ ...base, live: macList, mirror: { rows: [mirrorRow('w1', ['a'])], cloudRetired: ['ws1/a'] }, cloud, places }));
      expect(listed).toMatchObject([{ id: 'a', keptCopy: 'ws1' }]);
      // The row itself stays the Mac's.
      expect(listed[0]).not.toHaveProperty('cloud');
    }
  });

  it('lists no entry of its own for a kept copy of a chat archived on the Mac', () => {
    const cloud = [{ id: 'ws1', title: 'Cloud', meta: '' }];
    const places = { ws1: { repo: 'owner/app', chatIds: ['a'], chats: [placeChat('a')], kept: true } };
    for (const macList of [null, live('h', 'z')]) {
      const merged = mergePhoneList({ ...base, live: macList, mirror: { rows: [], cloudRetired: ['ws1/a'] }, cloud, places });
      expect(chatIds(merged)).not.toContain('a');
      expect(rowsOf(merged).map((w) => w.id)).not.toContain('ws1');
    }
  });

  it('lists cloud-only work with a chat once', () => {
    const cloud = [{ id: 'ws1', title: 'Cloud only', meta: 'Working' }];
    const places = { ws1: { repo: 'owner/app', chatIds: ['only'], chats: [placeChat('only', 'Working', true)] } };
    const merged = mergePhoneList({ ...base, live: live('h', 'z'), mirror: { rows: [] }, cloud, places });
    expect(rowsOf(merged).map((w) => [w.id, w.chats.map((c) => c.id)])).toEqual([['w-live', ['z']], ['ws1', ['only']]]);
  });

  it('hides a chat found gone only in copies made before that', () => {
    const merged = (syncedAt: number) => chatIds(mergePhoneList({ ...base, live: null, mirror: { rows: [mirrorRow('w1', ['a'], { syncedAt })], gone: { a: 150 } } }));
    expect(merged(100)).toEqual([]);
    expect(merged(151)).toEqual(['a']);
  });

  it('leaves out a cloud workspace whose chats are already listed', () => {
    const cloud = [{ id: 'ws1', title: 'Cloud', meta: 'Running' }];
    const places = { ws1: { repo: 'owner/app', chatIds: ['a'] } };
    const rows = [mirrorRow('w1', ['a'])];
    expect(rowsOf(mergePhoneList({ ...base, live: null, mirror: { rows }, cloud, places })).map((w) => w.id)).toEqual(['w1']);
  });

  it('adds no row for a cloud copy kept to finish what stopped there: the Mac’s chat opens it while it waits (F11)', () => {
    const cloud = [{ id: 'ws1', title: 'Cloud', meta: 'Waiting on you' }];
    const places = { ws1: { repo: 'owner/app', chatIds: ['a'], chats: [placeChat('a', 'Waiting on you')], kept: true } };
    const rows = [mirrorRow('w1', ['a'])];
    const listed = rowsOf(mergePhoneList({ ...base, live: null, mirror: { rows }, cloud, places }));
    expect(listed.map((w) => w.id)).toEqual(['w1']);
    expect(listed[0]!.chats).toMatchObject([{ id: 'a', cloud: 'ws1', preview: 'Cloud · Waiting on you' }]);
  });

  it('gives two Macs with the same path rows of their own, each with its Mac’s name', () => {
    expect(listWorkspaceId('mac-a', '/Users/sam/app', '/Users/sam/app')).not.toBe(listWorkspaceId('mac-b', '/Users/sam/app', '/Users/sam/app'));
    const merged = mergePhoneList({ ...base, live: live('other', 'z'), mirror: { rows: [mirrorRow('w1', ['a'], { mac: 'Laptop' })] } });
    expect(rowsOf(merged).map((w) => w.where)).toEqual(['Studio', expect.stringContaining('Laptop · as of ')]);
  });

  it('marks the live rows once the link to the Mac is lost', () => {
    const merged = mergePhoneList({ ...base, live: { ...live('h', 'z'), staleSince: 100 }, mirror: { rows: [] } });
    expect(rowsOf(merged)[0]!.where).toContain('Studio · not connected, as of ');
  });

  it('takes a time out of range from the host without failing', () => {
    const row = mirrorRow('w1', ['a'], { syncedAt: 1e20 });
    row.chats[0]!.updatedAt = 1e20;
    const [project] = mergePhoneList({ ...base, syncedAt: 1e20, connected: false, live: null, mirror: { rows: [row] } });
    expect(project!.worktrees[0]!.chats[0]).toMatchObject({ updatedAt: new Date(0).toISOString() });
  });

  it('puts a cloud workspace under its owner/repo, not under a project that only shares the name', () => {
    const cloud = [{ id: 'mine', title: 'Mine', meta: 'Running' }, { id: 'theirs', title: 'Theirs', meta: 'Running' }];
    const places = { mine: { repo: 'Owner/App', chatIds: [] }, theirs: { repo: 'someoneelse/app', chatIds: [] } };
    const merged = mergePhoneList({ ...base, live: live('h', 'z'), mirror: { rows: [] }, cloud, places });
    expect(merged.map((p) => [p.name, p.worktrees.map((w) => w.id)])).toEqual([
      ['app', ['w-live', 'mine']],
      ['someoneelse/app', ['theirs']],
    ]);
  });
});

describe('F11: an open chat follows the lead', () => {
  const view = (leader: 'mac' | 'cloud', listed: string[]) => ({
    mirror: { rows: [{ leader, ...(leader === 'cloud' ? { target: 'ws_1' } : {}), chats: [{ chatId: 'c1' }] } as unknown as MirrorRow] },
    workspaces: [{ id: 'ws_1' }] as never,
    places: { ws_1: { chatIds: listed } } as never,
  });
  const mac = { kind: 'mac', chatId: 'c1', title: 'One' } as const;
  const cloud = { kind: 'cloud', workspaceId: 'ws_1', chatId: 'c1', title: 'One' } as const;

  it('to the cloud’s workspace once it lists the chat, and back to the Mac', () => {
    expect(phoneLeadRef(mac, view('cloud', ['c1']))).toEqual(cloud);
    expect(phoneLeadRef(cloud, view('mac', ['c1']))).toEqual(mac);
    expect(phoneLeadRef(mac, view('mac', ['c1']))).toBe(mac);
    expect(phoneLeadRef(cloud, view('cloud', ['c1']))).toBe(cloud);
  });

  it('goes only to the workspace that leads it, never an older copy with the chat, and leaves a kept copy alone', () => {
    const two = (target: string, kept = false) => ({
      mirror: { rows: [{ leader: 'cloud', target, chats: [{ chatId: 'c1' }] } as unknown as MirrorRow] },
      workspaces: [{ id: 'ws_old' }, { id: 'ws_new' }] as never,
      places: { ws_old: { chatIds: ['c1'], ...(kept ? { kept: true } : {}) }, ws_new: { chatIds: ['c1'] } } as never,
    });
    const at = (workspaceId: string) => ({ kind: 'cloud', workspaceId, chatId: 'c1', title: 'One' }) as const;
    expect(phoneLeadRef(mac, two('ws_new'))).toEqual(at('ws_new'));
    expect(phoneLeadRef(at('ws_old'), two('ws_new'))).toEqual(at('ws_new'));
    // Not listed by the one that leads yet: it waits for the Mac, not for the old copy.
    expect(phoneLeadRef(at('ws_old'), two('ws_gone'))).toEqual(mac);
    expect(phoneLeadRef(at('ws_old'), two('ws_new', true))).toEqual(at('ws_old'));
  });

  it('stays for a chat the cloud does not list yet, and one that was never the Mac’s', () => {
    expect(phoneLeadRef(mac, view('cloud', []))).toBe(mac);
    expect(phoneLeadRef(cloud, { mirror: { rows: [] }, workspaces: [], places: {} })).toBe(cloud);
  });

  it('lists no copy whose work went back to the Mac, and moves a chat open on one over to the Mac', () => {
    const row = (workspaceId: string, chatId: string, extra: Partial<CloudRow> = {}) =>
      ({ workspaceId, machineId: 'm', title: chatId, repo: 'owner/app', lifecycle: 'live', machine: 'stopped', updatedAt: 1, asks: {}, chats: { [chatId]: { chatId, title: chatId, turn: null, archived: false, owner: null, queued: 0 } }, ...extra }) as CloudRow;
    // An orchestration chat the host holds no copy of, and a workspace not copied yet.
    const rows = { ws_1: row('ws_1', 'c1', { kind: 'orchestration', returned: true }), ws_2: row('ws_2', 'c2', { returned: true }), ws_3: row('ws_3', 'c3') };
    const [workspaces, places] = [phoneCloudWorkspaces(rows), phoneCloudPlaces(rows)];
    expect(workspaces.map((w) => w.id)).toEqual(['ws_3']);
    expect(phoneCloudOrchestration({ connected: true, cloud: workspaces, places })).toEqual([]);
    const merged = mergePhoneList({ live: null, host: 'h', connected: true, syncedAt: 1, mirror: { rows: [] }, cloud: workspaces, places });
    expect(merged.flatMap((p) => p.worktrees.map((w) => w.id))).toEqual(['ws_3']);
    const open = { kind: 'cloud', workspaceId: 'ws_1', chatId: 'c1', title: 'One' } as const;
    expect(phoneLeadRef(open, { mirror: { rows: [] }, workspaces, places })).toEqual({ kind: 'mac', chatId: 'c1', title: 'One', moved: true });
  });
});

describe('a chat open on a cloud copy moves to its Mac', () => {
  const moved = { kind: 'mac', chatId: 'c1', title: 'One', moved: true } as const;
  const live = (cloudHost: string | null, chatId = 'other') => ({ cloudHost, mac: 'Studio', projects: [{ name: 'app', path: '/app', worktrees: [{ label: 'main', chats: [{ id: chatId, title: 'x', status: 'idle', preview: '', updatedAt: '' }] }] }] });
  const nothing = { draft: '  ', busy: false, plan: false };

  it('to the live chat of the Mac this cloud host copies, not of another the phone is on', () => {
    expect(phoneHandsOver(moved, live('h'), 'h', [], nothing)).toBe(true);
    // An older Mac does not name its cloud host: it is the one whose chats the copy has.
    expect(phoneHandsOver(moved, live(null, 'c9'), 'h', [{ chats: [{ chatId: 'c9' }] } as unknown as MirrorRow], nothing)).toBe(true);
    expect(phoneHandsOver(moved, live('another'), 'h', [], nothing)).toBe(false);
    expect(phoneHandsOver(moved, null, 'h', [], nothing)).toBe(false);
    expect(phoneHandsOver({ kind: 'mac', chatId: 'c1', title: 'One' }, live('h'), 'h', [], nothing)).toBe(false);
  });

  it('only once nothing typed there is left unsent or on its way', () => {
    expect(phoneHandsOver(moved, live('h'), 'h', [], { ...nothing, draft: 'half a sentence' })).toBe(false);
    expect(phoneHandsOver(moved, live('h'), 'h', [], { ...nothing, busy: true })).toBe(false);
  });

  it('holds what is typed with Plan on, which a message to the Mac cannot carry, until the person turns it off', () => {
    // Set for the next message, or what the cloud chat last said: either way it is still on once the chat moved.
    for (const [pick, was] of [[true, false], [null, true]] as const) {
      expect(phonePlan('cloud', pick, was, was)).toEqual({ on: true, held: false });
      expect(phonePlan('mac', pick, undefined, was)).toEqual({ on: true, held: true });
    }
    expect(phonePlan('mac', false, undefined, true)).toEqual({ on: false, held: false });
    expect(phonePlan('mac', null, undefined, false)).toEqual({ on: false, held: false });
    // Nor does the sheet give way to the Mac's live view, whose composer knows nothing of the switch.
    expect(phoneHandsOver(moved, live('h'), 'h', [], { ...nothing, plan: true })).toBe(false);
  });
});

describe('C9: what the app takes from the Mac, and from the relay', () => {
  const PREFIX = '\u0000sb.phone\n';

  /** The sealed channel after its handshake. The relay can write to the phone too, but cannot seal. */
  function channel() {
    const secret = generateHostSecretKey();
    const token = generatePhoneToken();
    const phone = new PhoneChannel(() => ({ hostPublicKey: hostPublicKey(secret), phoneToken: token }));
    const mac = new HostChannel(secret, (got) => got === token);
    const hello = phone.onRelayMessage(JSON.stringify({ type: 'paired', deviceId: 'mac-a' })).send[0] as { clientPublicKey: string; clientNonce: string };
    const ready = mac.readyFor({ v: 1, clientPublicKey: hello.clientPublicKey, clientNonce: hello.clientNonce })!;
    const auth = phone.onRelayMessage(JSON.stringify({ type: 'e2ee_ready', ...ready })).send[0] as { frame: string };
    phone.onRelayMessage(JSON.stringify({ type: 'e2ee', frame: mac.openFrame(auth.frame)!.okFrame! }));
    const sidebar = (cloudHost: string) => ({ type: 'assistant', text: PREFIX + JSON.stringify({ op: 'sidebar', cloudHost, projects: [] }) });
    /** As the app: the control in the message, and whether it may be applied. */
    const deliver = (raw: string) => {
      const step = phone.onRelayMessage(raw);
      if (!step.forward) return null;
      const control = JSON.parse((JSON.parse(step.forward) as { text: string }).text.slice(PREFIX.length)) as { cloudHost?: string };
      return phoneLiveFrom(control, step.sealed === true, 'mac-a', 5);
    };
    return { sidebar, deliver, sealed: (message: object) => JSON.stringify({ type: 'e2ee', frame: mac.sealApp(message as never)! }) };
  }

  it('applies a sidebar only when it came sealed', () => {
    const c = channel();
    expect(c.deliver(JSON.stringify(c.sidebar('h')))).toBeNull();
    expect(c.deliver(c.sealed(c.sidebar('h')))).toEqual({ deviceId: 'mac-a', cloudHost: 'h', at: 5 });
  });

  it('takes no cloudHost from the relay, which could hide saved chats with it', () => {
    const c = channel();
    expect(c.deliver(JSON.stringify({ ...c.sidebar('forged-host'), sealed: true }))).toBeNull();
    expect(phoneLiveFrom({ cloudHost: 'forged-host' }, false, 'mac-a', 5)).toBeNull();
  });

  const desktops = [{ deviceId: 'mac-a', sessionToken: 'token-a' }];
  const offline = (extra: Partial<Parameters<typeof phoneHostOffline>[0]>) => phoneHostOffline({ screen: 'desktops', token: null, checkingHosts: false, desktops, enrolled: true, ...extra });

  it('opens the list only for a Mac the person chose, never for one the relay still had them on', () => {
    expect(offline({ token: 'token-a' })).toEqual({ list: 'mac-a' });
    // Back on Choose a desktop when that Mac's lid closes: stay, or nothing would ever reconnect.
    expect(offline({})).toBeNull();
    expect(offline({ token: 'token-a', screen: 'agents' })).toBeNull();
    expect(offline({ token: 'token-a', enrolled: false })).toBeNull();
  });

  it('opens it for a tapped notification while the desktops are still being listed', () => {
    expect(offline({ token: 'token-a', checkingHosts: true })).toEqual({ list: 'mac-a' });
    expect(offline({ checkingHosts: true })).toBe('ignore');
    expect(offline({ token: 'token-a', checkingHosts: true, enrolled: false })).toBe('ignore');
  });
});

describe('C9: rows from before they carried their repo', { timeout: 60_000 }, () => {
  it('sends the repo of every one when the host is redeployed, to a phone that has caught up', async () => {
    const stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const ws = await startWorkspaces(stack);
    const storage = memory();
    const app = createPhoneCloud({ storage, secure: memory(), randomBytes: (n) => new Uint8Array(randomBytes(n)), openSocket: openWs });
    let redeployed: HostWorkspaces | undefined;
    try {
      const { workspaceId } = await ws.machine({ project: '/app', repo: '' });
      setPhoneCloudEnroller(async (publicKey, label) => {
        await addClient(mac, publicKey, label);
        return { deviceId: stack.deviceId, hostKey: mac.hostKey!, bootstrapKey: mac.state.bootstrapKey!, label };
      });
      await app.hydrate();
      app.requestEnroll();
      const command = (await app.pendingEnrollCommand())!;
      app.applyReply(JSON.parse(JSON.stringify(await new Promise<object>((resolve) => dispatchPhoneCloud(command.text, resolve)))) as Record<string, unknown>, true);
      const refresh = async () => {
        await app.refresh(stack.relayUrl, [stack.phoneSession]);
        await settled();
      };
      await refresh();
      // Known to the machine registry, and never said in the journal the phone follows.
      stack.host.machines.update(workspaceId, { repo: 'owner/app' });
      await refresh();
      expect(app.view().places[workspaceId]?.repo).toBeUndefined();

      const before = stack.host.workspace!.rows().find((r) => r.workspaceId === workspaceId)!.updatedAt;
      ws.workspaces.close();
      redeployed = new HostWorkspaces(stack.host);
      await refresh();
      expect(app.view().places[workspaceId]?.repo).toBe('owner/app');
      // Saying it again is not activity.
      expect(stack.host.workspace!.rows().find((r) => r.workspaceId === workspaceId)!.updatedAt).toBe(before);
    } finally {
      setPhoneCloudEnroller(null);
      app.close();
      redeployed?.close();
      await ws.close();
      mac.close();
      await stack.close();
    }
  });
});

describe('F11: why a Mac’s workspace is not covered by the cloud, on its row', () => {
  const where = (more: Partial<MirrorRow>) => {
    const row = { id: 'w1', projectId: 'p1', project: 'app', title: 'main', mac: 'Laptop', macOnline: true, syncedAt: 0, leader: 'mac', chats: [{ chatId: 'c1', title: 'Fix it', agent: 'claude', status: 'running', updatedAt: 0 }], ...more } as unknown as MirrorRow;
    const list = mergePhoneList({ live: null, host: 'h', connected: true, mirror: { rows: [row], notSent: [] } as never, cloud: [], places: {}, syncedAt: 0, now: 0 });
    return rowsOf(list)[0]!.where;
  };

  it('says queued when the cloud is only full, and why it cannot continue otherwise', () => {
    const full = '3 cloud workspaces are already running';
    expect(where({ why: full, queued: true })).toContain(`· queued for your cloud: ${full}`);
    const hourly = '6 cloud workspaces were created in the last hour';
    expect(where({ why: hourly, queued: true })).toContain(`· queued for your cloud: ${hourly}`);
    expect(where({ why: 'it has no GitHub repository' })).toContain('· your cloud can’t continue it: it has no GitHub repository');
  });
});
