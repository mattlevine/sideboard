import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatAttention } from '../board/attention.js';
import { needsYouFields } from '../remote/phone-needs-you.js';
import { createEmptyThread, readThread, updateThread, writeThread } from '../store/thread-store.js';
import { copyKey, isDeadCopy } from './cloud-copies.js';
import { HostWorkspaces } from './host/host-workspaces.js';
import { macCloudCopies, retiredCloudCopies, writeChatCloud, type MacCopyChat } from './mac-chat-cloud.js';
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

const copies = (rows: CloudRow[], input: { links?: Record<string, { workspaceId: string; chatId: string }>; threads?: Record<string, Partial<MacCopyChat>>; leads?: string[] } = {}) =>
  macCloudCopies({
    rows: Object.fromEntries(rows.map((r) => [r.workspaceId, r])),
    links: input.links ?? {},
    chat: here(input.threads ?? {}),
    leads: (path) => (input.leads ?? []).includes(path),
    notes: () => [],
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
