import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyThread, listThreads, writeThread } from '../store/thread-store.js';
import type { CloudClient } from './client/cloud-client.js';
import { adoptCloudWorkspaces, type AdoptDeps } from './cloud-led-adopt.js';
import { cloudLinks } from './cloud-led.js';
import type { CloudRow } from './workspace-rows.js';

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const row = (workspaceId: string, chatIds: string[]): CloudRow => ({
  workspaceId, title: workspaceId, repo: 'o/r', branch: 'feature', harness: 'claude', machine: null, lifecycle: 'live', setup: null,
  chats: Object.fromEntries(chatIds.map((chatId) => [chatId, { chatId, turn: null, archived: false, owner: null, queued: 0 }])),
  asks: {}, sources: {}, outOfDate: false, updatedAt: 0,
});

describe('F11: chats for cloud workspaces (C2)', () => {
  it('makes none for a workspace the cloud took over from this Mac: its chats are here', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adopt-taken-'));
    dirs.push(dir);
    vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'app'));
    vi.stubEnv('SIDEBOARD_CLOUD_DIR', join(dir, 'cloud'));
    const make = (title: string) => writeThread({ ...createEmptyThread({ title, sourceType: 'branch', sourceRef: 'main', branchName: title, worktreePath: join(dir, title), repoPath: join(dir, 'repo'), agent: 'claude' }) });
    make('mine');
    const mine = listThreads()[0]!.id;
    const made: string[] = [];
    const deps: AdoptDeps = {
      projects: async () => [{ repoPath: join(dir, 'repo'), repo: 'o/r' }],
      create: async ({ title }) => {
        made.push(title);
        const title2 = `cloud-${made.length}`;
        make(title2);
        return listThreads().find((t) => t.title === title2)!;
      },
      tab: () => {
        throw new Error('no tab expected');
      },
    };
    // The first read finds nothing, so what follows is new.
    let rows: Record<string, CloudRow> = {};
    const client = { catchUp: async () => undefined, state: { get rows() { return rows; } } } as unknown as CloudClient;
    await adoptCloudWorkspaces(client, new Map(), deps);
    // A taken-over workspace may also have a chat opened there since.
    rows = { ws_taken: row('ws_taken', [mine, 'opened-in-cloud']), ws_other: row('ws_other', ['chat-of-the-cloud']) };
    await adoptCloudWorkspaces(client, new Map(), deps);

    expect(made).toHaveLength(1);
    expect(Object.values(cloudLinks()).map((l) => l.workspaceId)).toEqual(['ws_other']);
  });
});
