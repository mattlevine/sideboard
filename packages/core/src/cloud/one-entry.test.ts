import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatAttention } from '../board/attention.js';
import { needsYouFields } from '../remote/phone-needs-you.js';
import { createEmptyThread, deleteThreadRecord, readThread, updateThread, writeThread } from '../store/thread-store.js';
import { copyKey, isDeadCopy } from './cloud-copies.js';
import { HostWorkspaces } from './host/host-workspaces.js';
import { macCloudCopies, readMacCopies, retiredCloudCopies, writeChatCloud, type MacCopyChat } from './mac-chat-cloud.js';
import { boardRows } from './mac-rows.js';
import { startCloudStack, type CloudStack } from './testing/cloud-stack.js';
import { startWorkspaces } from './testing/workspace-stack.js';
import type { CloudRow } from './workspace-rows.js';

/** docs/system/self-hosted-cloud.md, "One entry per agent". */

const chat = (chatId: string, state = 'done') => ({ chatId, turn: { turnId: 't', state }, archived: false, owner: null, queued: 0 });

const row = (workspaceId: string, extra: Partial<CloudRow> = {}, chats: string[] = []): CloudRow => ({
  workspaceId,
  title: workspaceId,
  machine: 'stopped',
  lifecycle: 'live',
  setup: null,
  chats: Object.fromEntries(chats.map((id) => [id, chat(id)])),
  asks: {},
  sources: {},
  outOfDate: false,
  updatedAt: 1,
  ...extra,
});

const question = (chatId: string) => ({ askId: `q-${chatId}`, chatId, header: 'Ship it?', options: [], resolvedBy: null, answer: null, at: 2, resolvedAt: null });

const here = (threads: Record<string, Partial<MacCopyChat>>) => (id: string) =>
  threads[id] ? { archived: false, running: false, worktreePath: `/w/${id}`, ...threads[id] } : null;

const note = (chatId: string, noteId = `n-${chatId}`) => ({ noteId, chatId, script: 'e2e', text: 'Run it on the Mac.', branch: 'b', sha: 'abc1234', at: 3 });

const copies = (rows: CloudRow[], input: { links?: Record<string, { workspaceId: string; chatId: string }>; threads?: Record<string, Partial<MacCopyChat>>; leads?: string[] } = {}) =>
  macCloudCopies({
    rows: Object.fromEntries(rows.map((r) => [r.workspaceId, r])),
    links: input.links ?? {},
    chat: here(input.threads ?? {}),
    leads: (path) => (input.leads ?? []).includes(path),
    notes: (r) => Object.values(r.notes ?? {}),
  });

describe('what a cloud copy is on this Mac', () => {
  it('lists none of the six stopped or handed-back copies the owner saw, and none of them asks', () => {
    // Three takeover copies whose setup failed before they had a chat, one handed back with its turn done,
    // one made from the old Where: Cloud and linked to an archived chat, and a test's with no chat at all.
    const rows = [
      row('lid1', { setup: 'failed' }),
      row('lid2', { setup: 'failed' }),
      row('lid-archived-chat', { setup: 'failed' }),
      row('lid3', {}, ['live-chat']),
      row('bark', {}, ['main']),
      row('throwaway'),
    ];
    const got = copies(rows, { links: { old: { workspaceId: 'bark', chatId: 'main' } }, threads: { old: { archived: true }, 'live-chat': {} } });
    expect([...got.alone]).toEqual([]);
    expect([...got.own].filter(([, own]) => own.cloud)).toEqual([]);
    expect([...got.retired].sort()).toEqual([copyKey('bark', 'main'), copyKey('lid3', 'live-chat')]);
    for (const r of rows.filter((r) => !Object.keys(r.chats).length)) expect(isDeadCopy(r)).toBe(true);
  });

  it('puts what the cloud is doing on the chat: working, then a question, and nothing once it stops', () => {
    const at = (r: CloudRow) => copies([r], { threads: { c: {} }, leads: ['/w/c'] }).own.get('c')?.cloud ?? null;
    expect(at(row('ws', { machine: 'started', chats: { c: chat('c', 'running') } }))).toMatchObject({ workspaceId: 'ws', chatId: 'c', working: true });
    expect(at(row('ws', { machine: 'started', asks: { q: question('c') } }, ['c']))).toMatchObject({ waits: 'question', reason: 'Ship it?' });
    // A machine that is down runs nothing, whatever its last turn said.
    expect(at(row('ws', { machine: 'stopped', chats: { c: chat('c', 'running') } }))).toBeNull();
    expect(at(row('ws', {}, ['c']))).toBeNull();
  });

  it('never asks from a copy handed back, even with a question still open on it', () => {
    const got = copies([row('ws', { returned: true, asks: { q: question('c') } }, ['c'])], { threads: { c: {} }, leads: ['/w/c'] });
    expect([...got.own]).toEqual([]);
    expect([...got.retired]).toEqual([copyKey('ws', 'c')]);
  });

  it('keeps a kept copy’s question on the Mac’s chat', () => {
    const got = copies([row('ws', { returned: true, kept: true, asks: { q: question('c') } }, ['c'])], { threads: { c: {} } });
    expect(got.own.get('c')?.cloud).toMatchObject({ waits: 'question' });
  });

  it('keeps a script request on the Mac’s chat when its copy is handed back, idle or kept, without asking from the copy', () => {
    const notes = { 'n-c': note('c') };
    const rows: [CloudRow, string[]][] = [
      [row('returned', { returned: true, upgrade: true, asks: { q: question('c') }, notes }, ['c']), []],
      [row('idle', { notes }, ['c']), []],
      [row('kept', { returned: true, kept: true, notes }, ['c']), []],
    ];
    for (const [r] of rows) {
      const got = copies([r], { threads: { c: {} } });
      expect(got.left).toEqual([{ threadId: 'c', workspaceId: r.workspaceId, chatId: 'c', noteId: 'n-c', reason: 'Asks to run e2e on this Mac', at: 3 }]);
      const [listed] = boardRows({ [r.workspaceId]: r }, {}, 'me', '/nowhere', got);
      // The note and nothing else of the copy: no question, no setup or upgrade line.
      expect(listed).toMatchObject({ own: { c: 'c' }, asks: {}, waitingNotes: [{ noteId: 'n-c' }], alone: [] });
      expect(listed!.upgrade).toBeFalsy();
    }
  });

  it('shows the card for a request whose own chat was archived in the cloud', () => {
    const r = row('ws', { machine: 'started', chats: { c: chat('c'), old: { ...chat('old'), archived: true } }, notes: { n: note('old', 'n') } });
    const got = copies([r], { threads: { c: {} }, leads: ['/w/c'] });
    expect(got.own.get('c')?.cloud).toMatchObject({ waits: 'script' });
    expect(boardRows({ ws: r }, {}, 'me', '/nowhere', got)[0]?.waitingNotes).toMatchObject([{ noteId: 'n' }]);
  });

  it('drops a script request only with no chat here to keep it, and keeps it once when the copy still shows it', () => {
    const r = row('ws', { returned: true, notes: { 'n-c': note('c') } }, ['c']);
    expect(copies([r], { threads: { c: { archived: true } } }).left).toEqual([]);
    expect(copies([r]).left).toEqual([]);
    expect(copies([row('ws', { notes: { 'n-c': note('c') } }, ['c'])], { threads: { c: {} }, leads: ['/w/c'] }).left).toEqual([]);
  });

  it('names a plan approval and a permission prompt as what they are', () => {
    const asks = (content: object) => ({ q: { ...question('c'), content } as never });
    const waits = (content: object) => copies([row('ws', { asks: asks(content) }, ['c'])], { threads: { c: {} }, leads: ['/w/c'] }).own.get('c')?.cloud?.waits;
    expect(waits({ kind: 'plan', plan: 'Do it' })).toBe('plan');
    expect(waits({ kind: 'permission', title: 'Run rm?' })).toBe('permission');
  });

  it('says on the chat why work started in the cloud has not come back, after anything it can answer', () => {
    const why = 'This was started in your cloud and has not come back to this Mac yet: your cloud host needs an update';
    const state = (r: CloudRow) =>
      macCloudCopies({ rows: { ws: r }, links: { t1: { workspaceId: 'ws', chatId: 'a' }, t2: { workspaceId: 'ws', chatId: 'b' } }, chat: here({ t1: {}, t2: {} }), leads: () => false, notes: () => [], failing: () => why });
    const got = state(row('ws', {}, ['a', 'b']));
    expect(got.own.get('t1')?.cloud).toMatchObject({ waits: 'return', reason: why });
    expect(got.own.get('t2')?.cloud).toBeNull();
    expect(state(row('ws', { asks: { q: question('a') } }, ['a'])).own.get('t1')?.cloud).toMatchObject({ waits: 'question' });
  });

  it('lists no trial run, however many approvals an automation had', () => {
    const trials = ['auto_trial-0a1b', 'auto_trial-2c3d'];
    const only = row('tried', {}, trials);
    expect([...copies([only]).alone]).toEqual([]);
    expect(isDeadCopy(only)).toBe(true);
    // A run of the automation beside them is still listed.
    const ran = row('ran', {}, [...trials, 'auto_4e5f']);
    expect(boardRows({ tried: only, ran }, {}, 'me', '/nowhere', copies([only, ran])).map((r) => [r.workspaceId, r.alone])).toEqual([['ran', ['auto_4e5f']]]);
  });

  it('leaves work only the cloud has as its own entry', () => {
    expect([...copies([row('ws', {}, ['only'])]).alone]).toEqual([copyKey('ws', 'only')]);
  });

  it('lists only that work for the panel, without the chats this Mac has or the retired ones', () => {
    const rows = { mine: row('mine', { asks: { q: question('c') } }, ['c']), alone: row('alone', {}, ['only']), gone: row('gone') };
    const got = copies(Object.values(rows), { threads: { c: {} }, leads: ['/w/c'] });
    const listed = boardRows(rows, {}, 'me', '/nowhere', got);
    expect(listed.map((r) => [r.workspaceId, r.alone])).toEqual(expect.arrayContaining([['alone', ['only']], ['mine', []]]));
    expect(listed.map((r) => r.workspaceId)).not.toContain('gone');
  });
});

describe('the state on the chat’s record', () => {
  const closers: (() => unknown)[] = [];
  let stack: CloudStack | undefined;
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const close of closers.splice(0).reverse()) await close();
    await stack?.close();
    stack = undefined;
  });

  it('is written once, read as the chat’s attention, and taken off when the cloud is done', () => {
    const dir = mkdtempSync(join(tmpdir(), 'one-entry-'));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'data'));
    const thread = createEmptyThread({ title: 'Fix it', sourceType: 'branch', sourceRef: 'x', branchName: 'thread/x', worktreePath: join(dir, 'w'), repoPath: join(dir, 'repo'), agent: 'claude' });
    writeThread(thread);
    const cloud = join(dir, 'cloud');
    const state = (r: CloudRow) => copies([r], { threads: { [thread.id]: {} }, leads: [`/w/${thread.id}`] });

    const asking = state(row('ws', { machine: 'started', asks: { q: question(thread.id) } }, [thread.id]));
    expect(writeChatCloud(cloud, asking)).toBe(true);
    expect(writeChatCloud(cloud, asking)).toBe(false);
    expect(chatAttention(readThread(thread.id)!)).toMatchObject({ attention: 'needs_input', cause: 'cloud', cloud: true, reason: 'Ship it?' });
    // The phone lists the question from the cloud itself, so the Mac's row does not ask it twice.
    expect(needsYouFields(readThread(thread.id)!, true)).toEqual({ attention: 'needs_input' });
    updateThread(thread.id, { cloud: { workspaceId: 'ws', chatId: thread.id, waits: 'script', reason: 'Asks to run e2e on this Mac', at: new Date(0).toISOString() } });
    expect(needsYouFields(readThread(thread.id)!, true)).toMatchObject({ needsYou: true, blockedReason: 'Asks to run e2e on your Mac' });

    expect(writeChatCloud(cloud, state(row('ws', { returned: true }, [thread.id])))).toBe(true);
    expect(readThread(thread.id)!.cloud).toBeNull();
    expect(chatAttention(readThread(thread.id)!).cloud).toBeUndefined();
    expect(retiredCloudCopies(cloud)).toEqual([copyKey('ws', thread.id)]);
  });

  it('does not take a copy for cloud-only work once its chat is deleted or aged out of History', () => {
    const dir = mkdtempSync(join(tmpdir(), 'one-entry-'));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'data'));
    const thread = createEmptyThread({ title: 'Lid test 3', sourceType: 'branch', sourceRef: 'x', branchName: 'thread/x', worktreePath: join(dir, 'w'), repoPath: join(dir, 'repo'), agent: 'claude' });
    writeThread(thread);
    const cloud = join(dir, 'cloud');
    // Taken over, never marked handed back, its machine stopped.
    const rows = { ws: row('ws', {}, [thread.id]) };
    const pass = (seen: Record<string, CloudRow> | null = rows) => {
      const got = readMacCopies(cloud, seen, []);
      writeChatCloud(cloud, got);
      return got;
    };
    expect([...pass().alone]).toEqual([]);
    deleteThreadRecord(thread.id);
    // A pass before the rows are read forgets nothing.
    pass(null);
    expect([...pass().alone]).toEqual([]);
    expect(retiredCloudCopies(cloud)).toEqual([copyKey('ws', thread.id)]);
  });

  it('keeps a handed-back script request as the chat’s own, with no Cloud mark', () => {
    const dir = mkdtempSync(join(tmpdir(), 'one-entry-'));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'data'));
    const thread = createEmptyThread({ title: 'Fix it', sourceType: 'branch', sourceRef: 'x', branchName: 'thread/x', worktreePath: join(dir, 'w'), repoPath: join(dir, 'repo'), agent: 'claude' });
    writeThread(thread);
    const cloud = join(dir, 'cloud');
    const state = (extra: Partial<CloudRow>) => copies([row('ws', { machine: 'started', ...extra }, [thread.id])], { threads: { [thread.id]: {} }, leads: [`/w/${thread.id}`] });
    const notes = { n: note(thread.id, 'n') };

    writeChatCloud(cloud, state({ notes }));
    expect(chatAttention(readThread(thread.id)!)).toMatchObject({ attention: 'needs_input', cause: 'cloud', cloud: true });
    expect(writeChatCloud(cloud, state({ notes, returned: true }))).toBe(true);
    const after = chatAttention(readThread(thread.id)!);
    expect(after).toMatchObject({ attention: 'needs_input', cause: 'cloud', reason: 'Asks to run e2e on this Mac' });
    expect(after.cloud).toBeUndefined();
    // Run or dismissed: the note is no longer open, and nothing is left.
    expect(writeChatCloud(cloud, state({ returned: true }))).toBe(true);
    expect(readThread(thread.id)!.cloud).toBeNull();
  });

  it('is told by the host for copies handed back before its journal said so', async () => {
    stack = await startCloudStack();
    const ws = await startWorkspaces(stack);
    closers.push(() => ws.close());
    const m = await ws.machine({ project: '/app' });
    stack.host.machines.update(m.workspaceId, { returned: 1 });
    expect(ws.workspaces.rows[m.workspaceId]?.returned).toBeUndefined();
    const again = new HostWorkspaces(stack.host, {});
    closers.push(() => again.close());
    expect(again.rows[m.workspaceId]?.returned).toBe(true);
  });
});
