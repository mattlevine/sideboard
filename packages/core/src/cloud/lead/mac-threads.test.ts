import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyThread, listThreads, writeThread } from '../../store/thread-store.js';
import { linkCloudChat } from '../cloud-led.js';
import { macThreads } from './mac-lead-wiring.js';

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('F11: whose turns the Mac fences', () => {
  it('leaves out a chat the cloud runs (C2): it is not fenced or handed over', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mac-threads-'));
    dirs.push(dir);
    vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'app'));
    vi.stubEnv('SIDEBOARD_CLOUD_DIR', join(dir, 'cloud'));
    const make = (title: string) => writeThread({ ...createEmptyThread({ title, sourceType: 'branch', sourceRef: 'main', branchName: title, worktreePath: join(dir, title), repoPath: join(dir, 'repo'), agent: 'claude' }) });
    make('here');
    make('there');
    const [here, there] = ['here', 'there'].map((title) => listThreads().find((t) => t.title === title)!);
    linkCloudChat(there!.id, { workspaceId: 'ws_1', chatId: 'chat-1', startedBy: 'person' });

    expect(macThreads().map((t) => t.id)).toEqual([here!.id]);
  });
});
