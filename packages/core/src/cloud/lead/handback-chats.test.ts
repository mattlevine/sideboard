import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { exportChatRecord } from '../../mirror/chat-record.js';
import { createEmptyThread, readThread, writeThread } from '../../store/thread-store.js';
import { applyReturnedChats } from './handback-chats.js';

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('F11: a chat coming back from the cloud', () => {
  it('counts a turn that failed there without a reply, so its Lead is told', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'handback-chats-'));
    dirs.push(dir);
    vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'app'));
    const chat = createEmptyThread({ title: 'Fix it', sourceType: 'branch', sourceRef: 'main', branchName: 'feature', worktreePath: join(dir, 'w'), repoPath: join(dir, 'repo'), agent: 'claude' });
    writeThread({ ...chat, status: 'stopped', messages: [{ role: 'user', text: 'fix the thing', ts: '2026-01-01T00:00:00.000Z' }] });
    const record = exportChatRecord(readThread(chat.id)!);
    const goOn = { ...record.messages[0]!, id: 'cloud-1', text: 'go on', ts: '2026-01-01T00:01:00.000Z' };

    const { ran } = await applyReturnedChats({
      path: join(dir, 'w'),
      chats: [{ chatId: chat.id, title: 'Fix it', record: { fields: record.fields, messages: [...record.messages, goOn] }, session: null, queued: [], last: 'failed' }],
      kept: false,
      since: null,
      asideDir: join(dir, 'aside'),
      configHome: () => join(dir, 'claude'),
      audit: () => undefined,
    });

    expect(ran).toEqual([{ chatId: chat.id, outcome: 'failed' }]);
    expect(readThread(chat.id)).toMatchObject({ status: 'error', lastError: 'The turn failed in your cloud.' });
  });
});
