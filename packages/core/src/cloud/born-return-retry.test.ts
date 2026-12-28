import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyThread, writeThread } from '../store/thread-store.js';
import { bornReturns } from './born-return.js';
import type { CloudClient } from './client/cloud-client.js';
import { linkCloudChat } from './cloud-led.js';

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
});
