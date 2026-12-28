import { describe, expect, it } from 'vitest';
import { phoneAwayBlocked, phoneAwayCreate, phoneCreateAway, type CreateBody, type CreateTarget } from '../../../../apps/mobile/phone-create-away.ts';
import { phoneMirrorCache } from '../../../../apps/mobile/phone-cloud-mirror.ts';
import { mergePhoneList, phoneAdd, phoneStillStarting, type ListProject } from '../../../../apps/mobile/phone-one-list.ts';
import type { PhoneNewChat } from '../../../../apps/mobile/phone-cloud-new.ts';

/**
 * New workspace and New orchestration on the phone (docs/system/self-hosted-cloud.md
 * §25.7): the person never chooses where. Which side makes it follows the Mac at
 * the moment of Start, and what the cloud cannot take is said, never dropped.
 */

const body = (extra: Partial<CreateBody> = {}): CreateBody => ({ text: 'fix it', files: [], links: [], cowboy: false, selection: { kind: 'default' }, options: { agent: 'claude' }, ...extra });
const live: ListProject = { id: 'p-app', name: 'app', path: '/Users/me/app', worktrees: [] };
const away: ListProject = { id: 'p-app', name: 'app', path: '', repo: 'owner/app', add: 'away', worktrees: [] };
const open: CreateTarget = { kind: 'project', repoPath: '/Users/me/app', projectId: 'p-app', name: 'app' };

describe('who makes it', () => {
  it('follows the Mac going off and coming back under an open sheet', () => {
    expect(phoneCreateAway(open, { projects: [live], offline: false })).toBeUndefined();
    expect(phoneCreateAway(open, { projects: [away], offline: true })).toBe('away');
    expect(phoneCreateAway({ ...open, repoPath: '' }, { projects: [live], offline: false })).toBeUndefined();
    // The project left the list with the Mac: it did not sync.
    expect(phoneCreateAway(open, { projects: [], offline: true })).toBe('needs-mac');
    expect(phoneCreateAway({ kind: 'worktree', chatId: 'c', label: 'w' }, { projects: [], offline: true })).toBe('needs-mac');
    expect(phoneCreateAway({ kind: 'orchestration' }, { projects: [], offline: true, orchestrationAway: 'away' })).toBe('away');
  });

  it('leaves it to the Mac whenever the cloud host says the Mac is on', () => {
    expect(phoneAdd(true, true, true)).toBe('mac-on');
    expect(phoneAdd(false, true, true)).toBe('needs-mac');
    expect(phoneAdd(true, true, false)).toBe('away');
    expect(phoneAdd(false, true, false)).toBe('needs-mac');
    // Out of the host's reach, what it last said of the Mac is not what is so now: saved, and sent when it answers.
    expect(phoneAdd(true, false, true)).toBe('away');
  });
});

describe('what goes to the cloud', () => {
  it('takes the project, a typed branch and an agent the cloud runs', () => {
    expect(phoneAwayCreate(open, 'away', [away], body({ selection: { kind: 'branch', ref: 'feature' }, options: { agent: 'codex' } }))).toEqual({
      input: { projectId: 'p-app', project: 'app', repo: 'owner/app', branch: 'feature', harness: 'codex', text: 'fix it' },
    });
    // A PR or Cowboy picked while the Mac was on: the sheet says it starts a new workspace from the default branch.
    for (const extra of [{ selection: { kind: 'pr', ref: '12' } }, { cowboy: true, selection: { kind: 'branch', ref: 'x' } }]) {
      expect(phoneAwayCreate(open, 'away', [away], body(extra))).toMatchObject({ input: { branch: '', harness: 'claude' } });
    }
    // An agent the cloud does not run is shown as Claude on the sheet, and runs as Claude.
    expect(phoneAwayCreate(open, 'away', [away], body({ options: { agent: 'brightsy' } }))).toMatchObject({ input: { harness: 'claude' } });
  });

  it('refuses what only the Mac can take, and drops none of it', () => {
    const refusal = (extra: Partial<CreateBody>) => {
      const made = phoneAwayCreate(open, 'away', [away], body(extra));
      return 'refuse' in made ? made.refuse : null;
    };
    expect(refusal({ files: [{}] })).toContain('Attachments');
    expect(refusal({ links: [{}] })).toContain('linked issues');
    expect(refusal({ options: { agent: 'claude', planMode: true } })).toContain('Plan mode');
    expect(refusal({ text: '  ' })).toBe('Say what to work on.');
    expect(phoneAwayBlocked(open, 'needs-mac')).toBe('This project needs your Mac.');
    expect(phoneAwayBlocked({ kind: 'orchestration' }, 'needs-mac')).toContain('update your cloud');
    expect(phoneAwayBlocked(open, 'mac-on')).toContain('Your Mac is on');
  });
});

describe('the list', () => {
  const merge = (mirror: Parameters<typeof mergePhoneList>[0]['mirror'], places: Parameters<typeof mergePhoneList>[0]['places'] = {}) =>
    mergePhoneList({ live: null, host: 'h', connected: true, syncedAt: 1, mirror, cloud: [], places });
  const entry: PhoneNewChat = { chatId: 'c1', createOpId: 'o1', sendOpId: 'o2', projectId: 'p-gone', project: 'gone', repo: 'owner/gone', branch: '', harness: 'claude', text: 'hello', at: 1 };

  it('lists a project for what is still starting in it, so its row never disappears', () => {
    expect(merge({ rows: [], starting: [entry] })).toMatchObject([{ id: 'p-gone', name: 'gone', starting: [entry] }]);
  });

  it('drops a starting row once the chat is listed, and keeps a failed one', () => {
    const places = { w: { chatIds: ['c1'] } };
    expect(phoneStillStarting([entry], places)).toEqual([]);
    expect(phoneStillStarting([{ ...entry, failed: 'no' }], places)).toHaveLength(1);
  });

  it('keys two kept projects of one name apart', () => {
    const list = merge({ rows: [], macProjects: [{ name: 'app' }, { name: 'app' }] });
    expect(new Set(list.map((p) => p.id)).size).toBe(2);
    expect(list.map((p) => p.add)).toEqual(['needs-mac', 'needs-mac']);
  });

  it('takes a project turned to Keep on this Mac out of the saved copy of the host’s list', async () => {
    const map = new Map<string, string>();
    const storage = { getItem: async (k: string) => map.get(k) ?? null, setItem: async (k: string, v: string) => void map.set(k, v), removeItem: async (k: string) => void map.delete(k) };
    const cache = phoneMirrorCache(storage, () => undefined);
    await cache.load();
    await cache.sync({ request: async (m) => ({ type: 'mirror-list-page', rid: m.rid, rows: [], macOnline: true, orchestration: true, projects: [{ id: 'p-app', name: 'app', repo: 'o/app' }] }) } as Parameters<typeof cache.sync>[0]);
    cache.sawProjects([{ id: 'p-app', name: 'app', kept: true }]);
    expect(cache.view()).toMatchObject({ macProjects: [{ name: 'app' }], orchestration: true });
    expect(cache.view().projects).toBeUndefined();
    await cache.settled();
    expect(JSON.stringify([...map])).not.toContain('p-app');
  });

  it('keeps it out when the Mac goes off before the host drops it, and lists it once', async () => {
    const map = new Map<string, string>();
    const storage = { getItem: async (k: string) => map.get(k) ?? null, setItem: async (k: string, v: string) => void map.set(k, v), removeItem: async (k: string) => void map.delete(k) };
    const cache = phoneMirrorCache(storage, () => undefined);
    await cache.load();
    // The host's list is from before: it still has both projects called "app", and a chat of the kept one.
    const row = { id: 'w1', projectId: 'p-app', project: 'app', title: 'w', leader: 'mac', macOnline: false, syncedAt: 1, chats: [{ chatId: 'kept-chat', title: 't', status: 'idle', updatedAt: 1 }] };
    const projects = [{ id: 'p-app', name: 'app', repo: 'o/app' }, { id: 'p-other', name: 'app', repo: 'o/other' }];
    const host = { request: async (m: Record<string, unknown>) => ({ type: 'mirror-list-page', rid: m.rid, rows: [row], macOnline: false, projects }) } as unknown as Parameters<typeof cache.sync>[0];
    cache.sawProjects([{ id: 'p-app', name: 'app', kept: true }, { id: 'p-other', name: 'app' }]);
    await cache.sync(host);
    expect(cache.view().projects?.map((p) => p.id)).toEqual(['p-other']);
    expect(cache.view().rows).toEqual([]);
    await cache.settled();
    expect(JSON.stringify([...map])).not.toMatch(/p-app|kept-chat/);
    const list = merge(cache.view());
    expect(list.map((p) => p.add).sort()).toEqual(['away', 'needs-mac']);
  });
});
