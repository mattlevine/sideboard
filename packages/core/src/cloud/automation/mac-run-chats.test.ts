/** F17 P3: which chats of an automation's cloud runs come home, and as what. All made up. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { putPromptCloudRecord } from '../../store/schedule-prompt-cloud.js';
import { createSchedule, deleteSchedule, getSchedule, updateSchedule } from '../../store/schedules.js';
import { deleteThreadRecord, listThreads, readThread } from '../../store/thread-store.js';
import type { ThreadMessage } from '../../types/thread.js';
import type { CloudClient } from '../client/cloud-client.js';
import type { CloudChatView, CloudRow } from '../workspace-rows.js';
import { inert, macRunChats } from './mac-run-chats.js';

let appData: string;
let previous: string | undefined;
let id: string;
let clock = 0;
const made = new Set<string>();
const pages = new Map<string, ThreadMessage[] | null>();
let row: CloudRow;
/** Long chats, by id: whether the machine runs. Stopped, only the newest page is there. */
const long = new Map<string, boolean>();

const ts = (n: number) => new Date(Date.UTC(2027, 0, 1, 8, n)).toISOString();

const client = {
  role: true,
  hold: null,
  hostOnline: true,
  isOpen: () => true,
  catchUp: async () => ({}),
  get state() {
    return { rows: { [row.workspaceId]: row } };
  },
  request: async (message: { type: string; rid?: string; chatId?: string; before?: number }) => {
    const running = long.get(message.chatId!);
    const messages = message.before === undefined ? pages.get(message.chatId!) : null;
    const result = messages
      ? { page: { messages, more: running !== undefined, from: running === undefined ? 0 : 10, status: 'idle', lastError: null }, live: running === true, at: 1 }
      : null;
    return { type: 'workspace-page-result', rid: message.rid, result };
  },
} as unknown as CloudClient;

/** One run's chat in the workspace, ending with `reply`. */
function ran(chatId: string, reply: string, over: Partial<CloudChatView> = {}): void {
  const n = Object.keys(row.chats).length;
  row.chats[chatId] = { chatId, title: 'Morning check', turn: { turnId: `t${n}`, state: 'done' }, archived: false, owner: null, queued: 0, ...over };
  pages.set(chatId, [
    { role: 'user', text: '[Scheduled: Morning check]\nLook.', ts: ts(n) },
    { role: 'agent', text: reply, ts: ts(n) },
  ]);
  made.add(chatId);
}

const here = () => [...made].filter((chatId) => readThread(chatId));
const chats = () => macRunChats({ client: () => client, manages: () => true, dir: () => appData, now: () => (clock += 60_000) });

beforeEach(() => {
  appData = mkdtempSync(join(tmpdir(), 'run-chats-'));
  previous = process.env.SIDEBOARD_APP_DATA;
  process.env.SIDEBOARD_APP_DATA = appData;
  pages.clear();
  long.clear();
  id = createSchedule({ name: 'Morning check', prompt: 'Look.', when: { kind: 'every', every: '2h' }, createdBy: 'ui' }).id;
  putPromptCloudRecord({ id, approval: null, signedAt: 1, seal: '', removed: false });
  row = { workspaceId: 'ws_madeupmade', title: '', machine: null, lifecycle: 'live', setup: null, chats: {}, asks: {}, sources: {}, outOfDate: false, updatedAt: 1, promptAutomation: id, kind: 'automation' };
});

afterEach(() => {
  for (const chatId of here()) deleteThreadRecord(chatId);
  made.clear();
  deleteSchedule(id);
  if (previous === undefined) delete process.env.SIDEBOARD_APP_DATA;
  else process.env.SIDEBOARD_APP_DATA = previous;
  rmSync(appData, { recursive: true, force: true });
});

describe('chats of cloud runs', () => {
  it('brings home what is not quiet and the last five, once, and never queues anything', async () => {
    ran('auto_found', 'Bed 4 is dry.');
    ran('auto_failed', 'OK', { turn: { turnId: 'f', state: 'failed' } });
    ran('auto_old', 'OK');
    for (let i = 1; i <= 5; i += 1) ran(`auto_q${i}`, 'OK');
    const bring = chats();
    await bring.pass();
    expect(here().sort()).toEqual(['auto_failed', 'auto_found', 'auto_q1', 'auto_q2', 'auto_q3', 'auto_q4', 'auto_q5']);
    expect(readThread('auto_found')!.status).toBe('idle');
    expect(readThread('auto_q5')!.status).toBe('archived');
    for (const chatId of here()) expect(readThread(chatId)!.queue).toEqual([]);
    const count = listThreads({ includeArchived: true }).length;
    await bring.pass();
    await chats().pass();
    expect(listThreads({ includeArchived: true })).toHaveLength(count);
    expect(getSchedule(id)!.runs.every((r) => r.cloud)).toBe(true);
    expect(getSchedule(id)!.lastRunAt).toBeNull();
  });

  it('keeps five quiet ones as they come, and every one that found something', async () => {
    const bring = chats();
    ran('auto_found', 'Bed 4 is dry.');
    await bring.pass();
    for (let i = 1; i <= 8; i += 1) {
      ran(`auto_q${i}`, 'ok.');
      await bring.pass();
    }
    expect(here()).toContain('auto_found');
    expect(here().filter((chatId) => chatId.startsWith('auto_q'))).toHaveLength(5);
  });

  it('leaves one in the cloud while it runs or waits on a question, and says it waits', async () => {
    ran('auto_going', 'Looking.', { turn: { turnId: 'g', state: 'running' } });
    ran('auto_asks', 'Which bed?');
    row.asks.a1 = { askId: 'a1', chatId: 'auto_asks', header: 'Bed', options: [], resolvedBy: null, answer: null, at: 5, resolvedAt: null };
    const bring = chats();
    await bring.pass();
    expect(here()).toEqual([]);
    expect(bring.notices()).toEqual([expect.objectContaining({ title: '“Morning check” is waiting for your answer' })]);
    await expect(bring.home(id)).resolves.toBe(true);
  });

  it('says it is not all home while one cannot be read, so no state is written yet', async () => {
    ran('auto_found', 'Bed 4 is dry.');
    pages.set('auto_found', null);
    const bring = chats();
    await expect(bring.home(id)).resolves.toBe(false);
    ran('auto_found', 'Bed 4 is dry.');
    await expect(bring.home(id)).resolves.toBe(true);
    expect(here()).toEqual(['auto_found']);
  });

  it('brings home the end of a long run from a stopped workspace, and says the rest is not there', async () => {
    ran('auto_long', 'Bed 4 is dry.');
    long.set('auto_long', true);
    const bring = chats();
    // Running, an older page that did not come is asked for again.
    await expect(bring.home(id)).resolves.toBe(false);
    expect(here()).toEqual([]);
    long.set('auto_long', false);
    await expect(bring.home(id)).resolves.toBe(true);
    const messages = readThread('auto_long')!.messages;
    expect(messages[0]!.text).toContain('Only the end of it could be read. The rest is in your cloud.');
    expect(messages.map((m) => m.text)).toContain('Bed 4 is dry.');
  });

  it('does not hold the state back for one archived on the phone that cannot be read', async () => {
    ran('auto_put_away', 'Bed 4 is dry.', { archived: true });
    const kept = pages.get('auto_put_away')!;
    pages.set('auto_put_away', null);
    const bring = chats();
    await expect(bring.home(id)).resolves.toBe(true);
    pages.set('auto_put_away', kept);
    await bring.pass();
    expect(here()).toEqual(['auto_put_away']);
  });

  it('keeps five quiet ones where the automation keeps its own chats open', async () => {
    updateSchedule(id, { archiveChat: false });
    const bring = chats();
    ran('auto_found', 'Bed 4 is dry.');
    for (let i = 1; i <= 8; i += 1) {
      ran(`auto_q${i}`, 'OK');
      await bring.pass();
    }
    expect(here().filter((chatId) => chatId.startsWith('auto_q'))).toHaveLength(5);
    expect(readThread('auto_q8')!.status).toBe('archived');
    expect(readThread('auto_found')!.status).toBe('idle');
  });

  it('does nothing where this copy of Sideboard did not approve', async () => {
    ran('auto_found', 'Bed 4 is dry.');
    await macRunChats({ client: () => client, manages: () => false, dir: () => appData }).pass();
    expect(here()).toEqual([]);
  });

  it('keeps words from loading anything by being looked at', () => {
    const hostile = [
      '![a](https://elsewhere.example.com/?q=secret)',
      '![b][ref]',
      '```html',
      '<!doctype html><img src="https://elsewhere.example.com/x">',
      '```',
      '  - ~~~svg',
      '> ```Markdown',
      '```mermaid',
    ].join('\n');
    const out = inert(hostile);
    expect(out).not.toContain('![');
    expect(out).not.toMatch(/(`{3,}|~{3,})\s*(html|svg|markdown|mermaid)/i);
    expect(out).toContain('[a](https://elsewhere.example.com/?q=secret)');
    // No fence of backticks is left for an artifact to be read from, and none has a language.
    expect(inert('Run `npm test`:\n```bash\nnpm test\n```')).toBe('Run `npm test`:\n~~~text bash\nnpm test\n~~~');
    const sly = [
      '!<https://elsewhere.example.com/p.png?d=DATA|chart>',
      '!!<https://elsewhere.example.com/p.png>',
      '- > ```mermaid',
      '1) ```mermaid',
      '```mer&#109;aid',
      'text ```\n<!doctype html><img src=x>',
      '~~~ html',
    ].map((line) => inert(line));
    for (const out of sly) {
      expect(out).not.toMatch(/![[<]/);
      expect(out).not.toContain('```');
      expect(out).not.toMatch(/~~~[ \t]*(?!text )[a-z<]/i);
    }
  });

  it('brings what is new of the chat a run’s posts go to, each time', async () => {
    ran('resp_made0001', 'Two are out of stock.');
    const bring = chats();
    await bring.pass();
    await bring.pass();
    const first = readThread('resp_made0001')!.messages.map((m) => m.text);
    expect(first.filter((t) => t === 'Two are out of stock.')).toHaveLength(1);
    expect(readThread('resp_made0001')!.status).toBe('idle');
    row.chats.resp_made0001!.turn = { turnId: 'next', state: 'done' };
    pages.set('resp_made0001', [...pages.get('resp_made0001')!, { role: 'agent', text: 'OK', ts: ts(30) }]);
    await bring.pass();
    const then = readThread('resp_made0001')!.messages.map((m) => m.text);
    expect(then).toHaveLength(first.length + 1);
    expect(then.at(-2)).toBe('OK');
    // It is no run of its own, and stays where the person can see it.
    expect(readThread('resp_made0001')!.status).toBe('idle');
    expect(getSchedule(id)!.runs).toEqual([]);
  });

  it('brings a chat of a retired workspace home from the copy kept of it', async () => {
    row.lifecycle = 'archiving';
    const bring = chats();
    // Being retired with no copy here yet: not all home.
    await expect(bring.home(id)).resolves.toBe(false);
    mkdirSync(join(appData, 'archive'), { recursive: true });
    const chat = { chatId: 'auto_kept', title: 'Morning check', turns: [{ turnId: 'k', state: 'done' }] };
    const transcript = [{ role: 'agent', text: 'Bed 4 is dry.', ts: ts(1) }];
    writeFileSync(join(appData, 'archive', 'ws_madeupmade.json'), JSON.stringify({ workspaceId: row.workspaceId, promptAutomation: id, records: [{ chat, transcript }] }));
    made.add('auto_kept');
    await expect(bring.home(id)).resolves.toBe(true);
    expect(readThread('auto_kept')!.messages.map((m) => m.text)).toContain('Bed 4 is dry.');
    await expect(bring.home(id)).resolves.toBe(true);
    expect(getSchedule(id)!.runs).toHaveLength(1);
  });

  /** The copy kept of a retired workspace, with one chat. */
  const keep = (workspaceId: string, chatId: string, turnId: string, transcript: ThreadMessage[], automation = id) => {
    mkdirSync(join(appData, 'archive'), { recursive: true });
    const chat = { chatId, title: 'Morning check', turns: [{ turnId, state: 'done' }] };
    const path = join(appData, 'archive', `${workspaceId}.json`);
    writeFileSync(path, JSON.stringify({ workspaceId, promptAutomation: automation, records: [{ chat, transcript }] }));
    // The same file time each write, so only its words differ.
    utimesSync(path, new Date(ts(0)), new Date(ts(0)));
    made.add(chatId);
    return path;
  };
  const texts = (chatId: string) => readThread(chatId)!.messages.map((m) => m.text);

  it('keeps each workspace’s part of a chat of posts, however often both are read', async () => {
    ran('resp_made0002', 'The new finding.');
    pages.set('resp_made0002', [{ role: 'agent', text: 'The new finding.', ts: ts(20) }]);
    const bring = chats();
    await bring.pass();
    // The workspace before this one, retired: the same chat id, its own words, all older.
    keep('ws_beforethat', 'resp_made0002', 'old', [{ role: 'agent', text: 'The old finding.', ts: ts(5) }]);
    await bring.pass();
    await bring.pass();
    await bring.pass();
    expect(texts('resp_made0002').filter((t) => t === 'The new finding.')).toHaveLength(1);
    expect(texts('resp_made0002').filter((t) => t === 'The old finding.')).toHaveLength(1);
    // In the order they were said, under one heading and one warning.
    expect(texts('resp_made0002').slice(1, -1)).toEqual(['The old finding.', 'The new finding.']);
    expect(texts('resp_made0002')).toHaveLength(4);
  });

  it('leaves a trial’s chat where it is, in a retired workspace’s copy too', async () => {
    keep('ws_tried', 'auto_trial-madeup01', 't', [{ role: 'agent', text: 'A made up finding.', ts: ts(1) }]);
    await chats().pass();
    expect(here()).toEqual([]);
  });

  it('reads a kept copy until its chats are here, and not again', async () => {
    keep('ws_retired', 'auto_done', 'd', [{ role: 'agent', text: 'Bed 4 is dry.', ts: ts(1) }]);
    keep('ws_elsewhere', 'auto_other', 'o', [{ role: 'agent', text: 'Not ours.', ts: ts(1) }], 'another-automation');
    const bring = chats();
    await bring.pass();
    expect(here()).toEqual(['auto_done']);
    const known = JSON.parse(readFileSync(join(appData, 'automation-run-copies.json'), 'utf8')) as Record<string, { done?: true }>;
    expect(known['ws_retired.json']!.done).toBe(true);
    expect(known['ws_elsewhere.json']).toBeDefined();
    // Other words under the same file time: a copy that is opened again would bring them.
    keep('ws_retired', 'auto_again', 'x', [{ role: 'agent', text: 'Unread.', ts: ts(2) }]);
    keep('ws_elsewhere', 'auto_later', 'x', [{ role: 'agent', text: 'Unread.', ts: ts(2) }], 'another-automation');
    await bring.pass();
    await expect(bring.home(id)).resolves.toBe(true);
    expect(here()).toEqual(['auto_done']);
  });
});
