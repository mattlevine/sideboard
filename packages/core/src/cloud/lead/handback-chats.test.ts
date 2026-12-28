import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { exportChatRecord } from '../../mirror/chat-record.js';
import { createEmptyThread, readThread, writeThread } from '../../store/thread-store.js';
import { applyReturnedChats, queueReturned } from './handback-chats.js';

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('F11: a chat coming back from the cloud', () => {
  it('arrives stopped when it was stopped there, also with nothing queued', () => {
    const dir = mkdtempSync(join(tmpdir(), 'handback-chats-'));
    dirs.push(dir);
    vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'app'));
    const chat = createEmptyThread({ title: 'Beside it', sourceType: 'branch', sourceRef: 'main', branchName: 'feature', worktreePath: join(dir, 'w'), repoPath: join(dir, 'repo'), agent: 'claude' });
    writeThread(chat);

    queueReturned([], [chat.id], [chat.id]);

    expect(readThread(chat.id)).toMatchObject({ status: 'stopped', queue: [], stop: { kind: 'stop', reason: 'Stopped in your cloud' } });
  });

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

  it('says how much it left out when what the cloud ran does not fit, and cuts no message', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'handback-chats-'));
    dirs.push(dir);
    vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'app'));
    const chat = createEmptyThread({ title: 'Fix it', sourceType: 'branch', sourceRef: 'main', branchName: 'feature', worktreePath: join(dir, 'w'), repoPath: join(dir, 'repo'), agent: 'claude' });
    const session = '0f8fad5b-d9cb-469f-a165-70867728950e';
    writeThread({ ...chat, sessionId: session, messages: [{ role: 'user', text: 'fix the thing', ts: '2026-01-01T00:00:00.000Z' }] });
    const record = exportChatRecord(readThread(chat.id)!);
    // Twenty replies of 5,000 characters, each whole or not there at all.
    const ran = Array.from({ length: 20 }, (_, i) => ({ id: `cloud-${i}`, role: 'agent' as const, text: `reply ${i} begins ${'x'.repeat(5000)} reply ${i} ends`, ts: `2026-01-01T00:01:${String(i).padStart(2, '0')}.000Z` }));

    await applyReturnedChats({
      path: join(dir, 'w'),
      chats: [{ chatId: chat.id, title: 'Fix it', record: { fields: record.fields, messages: [...record.messages, ...ran] }, session: null, queued: [], last: 'done' }],
      kept: false,
      since: null,
      asideDir: join(dir, 'aside'),
      configHome: () => join(dir, 'claude'),
      audit: () => undefined,
    });

    const thread = readThread(chat.id)!;
    expect(thread.sessionId).toBe(session);
    const told = thread.messages.at(-1)!.text;
    const whole = ran.filter((m) => told.includes(m.text));
    const begun = ran.filter((m) => told.includes(`reply ${ran.indexOf(m)} begins`) || told.includes(`reply ${ran.indexOf(m)} ends`));
    expect(begun).toEqual(whole);
    // The newest ones, and the count of the rest.
    expect(whole).toEqual(ran.slice(-whole.length));
    expect(whole.length).toBeGreaterThan(5);
    expect(told).toContain(`${ran.length - whole.length} older messages omitted`);
  });
});
