import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyThread, writeThread } from '../store/thread-store.js';
import { bornReturns } from './born-return.js';
import type { CloudClient } from './client/cloud-client.js';
import { linkCloudChat } from './cloud-led.js';
import { MacHandback, type HandbackIO } from './lead/mac-handback.js';

// Orchestration rows have no checkout, so only the test of a checkout's row reaches this.
vi.mock('./cloud-led-worktree.js', () => ({ buildCloudWorktree: vi.fn(async () => { throw new Error('fatal: no space left on device\nand more'); }) }));

describe('a return from the cloud that keeps failing', () => {
  let root = '';
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'born-retry-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', join(root, 'data'));
    vi.stubEnv('SIDEBOARD_CLOUD_DIR', join(root, 'cloud'));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('says why when the worktree for it cannot be made', async () => {
    const worktreePath = join(root, 'worktrees', 'made-there');
    const thread = createEmptyThread({ title: 'Build it', sourceType: 'branch', sourceRef: 'main', branchName: 'made-there', worktreePath, repoPath: join(root, 'repo'), agent: 'claude' });
    writeThread({ ...thread, id: 'chat-2' });
    linkCloudChat('chat-2', { workspaceId: 'w2', chatId: 'chat-2' });
    const row = { workspaceId: 'w2', forMac: true, lifecycle: 'live', startedBy: 'person', chats: { 'chat-2': { chatId: 'chat-2', turn: { turnId: 't1', state: 'done' }, startedBy: 'person' } } };
    const client = { role: 'owner', hold: null, isOpen: () => true, hostOnline: true, state: { rows: { w2: row } } } as unknown as CloudClient;
    const back = new MacHandback({ dir: () => join(root, 'settings'), changed: () => undefined } as unknown as HandbackIO);
    const offer = vi.fn(async () => undefined);
    let at = 0;
    const pass = bornReturns({ offer, failed: (job, why) => back.failed(job, why), returnAfterMs: 0, now: () => at });

    await pass(client);
    // Once may pass by itself.
    expect(back.unfinished()).toEqual([]);
    at = 60_000;
    await pass(client);
    expect(back.unfinished()).toEqual([expect.objectContaining({ path: worktreePath, why: 'this Mac could not make its worktree: fatal: no space left on device' })]);
    expect(offer).not.toHaveBeenCalled();
  });

  it('is tried after twice as long each time, so it does not wake the machine every minute', async () => {
    const thread = createEmptyThread({ title: 'Plan it', sourceType: 'orchestration', sourceRef: '', branchName: '', worktreePath: root, repoPath: root, agent: 'claude' });
    writeThread({ ...thread, id: 'chat-1' });
    linkCloudChat('chat-1', { workspaceId: 'w1', chatId: 'chat-1' });
    const chat = { chatId: 'chat-1', turn: { turnId: 't1', state: 'done' }, startedBy: 'person' };
    const row = { workspaceId: 'w1', forMac: true, kind: 'orchestration', lifecycle: 'live', startedBy: 'person', chats: { 'chat-1': chat } };
    const client = { role: 'owner', hold: null, isOpen: () => true, hostOnline: true, state: { rows: { w1: row } } } as unknown as CloudClient;
    let at = 0;
    const tries: number[] = [];
    const pass = bornReturns({ offer: async () => void tries.push(at), returnAfterMs: 0, now: () => at });
    for (at = 0; at <= 3 * 60 * 60_000; at += 60_000) await pass(client);
    expect(tries.map((t) => t / 60_000)).toEqual([0, 1, 3, 7, 15, 31, 63, 123]);

    // A turn run there may be what ends the failure.
    chat.turn = { turnId: 't2', state: 'done' };
    await pass(client);
    expect(tries.at(-1)).toBe(at);
  });

  it('waits from the end of a slow try, not through it', async () => {
    const thread = createEmptyThread({ title: 'Plan it', sourceType: 'orchestration', sourceRef: '', branchName: '', worktreePath: root, repoPath: root, agent: 'claude' });
    writeThread({ ...thread, id: 'chat-3' });
    linkCloudChat('chat-3', { workspaceId: 'w3', chatId: 'chat-3' });
    const row = { workspaceId: 'w3', forMac: true, kind: 'orchestration', lifecycle: 'live', startedBy: 'person', chats: { 'chat-3': { chatId: 'chat-3', turn: { turnId: 't1', state: 'done' }, startedBy: 'person' } } };
    const client = { role: 'owner', hold: null, isOpen: () => true, hostOnline: true, state: { rows: { w3: row } } } as unknown as CloudClient;
    let at = 0;
    const tries: number[] = [];
    let end = () => {};
    const offer = () => {
      tries.push(at);
      return new Promise<void>((resolve) => void (end = resolve));
    };
    const pass = bornReturns({ offer, returnAfterMs: 0, now: () => at });
    for (at = 0; at <= 10 * 60_000; at += 60_000) await pass(client);
    expect(tries).toEqual([0]);
    at = 11 * 60_000;
    end();
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (; at <= 12 * 60_000; at += 30_000) await pass(client);
    expect(tries.map((t) => t / 60_000)).toEqual([0, 12]);
  });
});
