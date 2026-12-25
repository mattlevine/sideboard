import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPhoneCloud, type PhoneCloud } from '../../../../apps/mobile/phone-cloud-core.ts';
import { isMirrorSource, listedChatIds, mergePhoneList, type ListProject } from '../../../../apps/mobile/phone-one-list.ts';
import { dispatchPhoneCloud, setPhoneCloudEnroller } from '../remote/phone-cloud.js';
import { listPhoneSidebar } from '../remote/phone-chats.js';
import { createEmptyThread, listThreads, updateThread, writeThread } from '../store/thread-store.js';
import { addClient } from './client/client-flows.js';
import type { CloudClient } from './client/cloud-client.js';
import { setKeptOnThisMac } from './mac-mirror-settings.js';
import { updateMacCloudState } from './mac-state.js';
import type { MirrorRow } from './mirror-wire.js';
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
    setKeptOnThisMac(env.settingsDir, paths.secret, true);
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
    const live = sidebar && { projects: sidebar.projects as ListProject[], cloudHost: sidebar.cloudHost ?? null };
    const host = phone.view().deviceId!;
    if (live && isMirrorSource(live, host, phone.view().mirror.rows)) phone.sawLive(listedChatIds(live.projects), Date.now());
    const view = phone.view();
    return mergePhoneList<ListProject>({ live, host, connected: view.connected, syncedAt: view.syncedAt, mirror: view.mirror, cloud: view.workspaces, places: view.places });
  }

  it('shows the same rows with the Mac on and off, each saying which side leads', async () => {
    const t = await setup();
    const on = list(t.app, 'on');
    const off = list(t.app, 'off');

    expect(on.map((p) => p.name)).toEqual(['app', 'other', 'sekrit-project', 'site']);
    // The kept project is there with the Mac on only; the rest is identical.
    expect(off.map((p) => p.name)).toEqual(['app', 'other', 'site']);
    expect(shape(off)).toEqual(shape(on.filter((p) => p.name !== 'sekrit-project')));
    for (const listed of [on, off]) {
      expect(new Set(chatIds(listed)).size).toBe(chatIds(listed).length);
      const ids = rowsOf(listed).map((w) => w.id);
      expect(new Set(ids).size).toBe(ids.length);
    }

    // The cloud workspace of the same repo sits in the Mac's project; one of another repo gets its own.
    const app = on.find((p) => p.name === 'app')!;
    expect(app.worktrees.map((w) => w.where!.split(' · ')[0])).toEqual(['Your Mac', 'Your Mac', 'Your cloud']);
    expect(app.worktrees.at(-1)).toMatchObject({ id: t.cloud.app, readOnly: true });
    expect(on.find((p) => p.name === 'other')!.worktrees).toMatchObject([{ id: t.cloud.other }]);
    expect(rowsOf(on).filter((w) => !w.readOnly).every((w) => w.where === 'Your Mac')).toBe(true);
    for (const row of rowsOf(off).filter((w) => w.where!.startsWith('Your Mac'))) expect(row).toMatchObject({ readOnly: true, where: expect.stringMatching(/^Your Mac · as of \d/) });

    // Nothing of the kept project reached the phone's storage.
    const saved = JSON.stringify([...t.storage.map]);
    for (const word of ['sekrit-project', 'Do not copy me', t.chats.kept.id]) expect(saved).not.toContain(word);

    // The Mac really off: marked, and how old.
    t.mac.close();
    await later();
    await t.refresh(t.app);
    await until(() => t.app.view().mirror.macOnline === false, 10_000, 'host sees the Mac off');
    expect(shape(list(t.app, 'off'))).toEqual(shape(off));
    expect(rowsOf(list(t.app, 'off'))[0]!.where).toMatch(/^Your Mac · offline, as of \d/);
    // The host gone too, in a new app process: the saved copy, marked.
    t.app.close();
    stack!.stopHost();
    const again = t.make();
    await again.hydrate();
    expect(shape(list(again, 'off'))).toEqual(shape(off));
    expect(rowsOf(list(again, 'off')).map((w) => w.where)).toEqual(expect.arrayContaining([expect.stringMatching(/^Your Mac · saved, as of \d/), expect.stringMatching(/^Your cloud · .+ · saved, as of \d/)]));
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
    expect(shape(unique(list(app, 'off')))).toEqual(shape(unique(list(app, 'on')).filter((p) => p.name !== 'sekrit-project')));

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
  const live = (cloudHost: string | null, ...ids: string[]) => ({ cloudHost, projects: [{ id: 'p-live', name: 'app', path: '/b/app', worktrees: [{ id: 'w-live', label: 'live', chats: ids.map(chat) }] }] });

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
});
