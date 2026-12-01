import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyThread, updateThread, writeThread } from '../store/thread-store.js';
import { listPhoneHistory } from './phone-history.js';

describe('listPhoneHistory', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-phone-history-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('pages a long archive; empty query stays metadata-only', () => {
    for (let i = 0; i < 41; i += 1) {
      const thread = createEmptyThread({
        title: i === 7 ? 'needle in the archive' : `chat-${i}`,
        sourceType: 'branch',
        sourceRef: 'main',
        branchName: `thread/chat-${i}`,
        worktreePath: `/tmp/archive-${i}`,
        repoPath: '__global__',
        agent: 'claude',
      });
      writeThread(thread);
      updateThread(thread.id, {
        status: 'archived',
        archivedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      });
    }

    const first = listPhoneHistory();
    expect(first.total).toBe(41);
    expect(first.chats).toHaveLength(40);
    expect(first.next).toBeTruthy();
    expect(first.chats[0]?.title).toBe('chat-40');

    const second = listPhoneHistory({ after: first.next });
    expect(second.chats).toHaveLength(1);
    expect(second.total).toBe(41);
    expect(second.next).toBeUndefined();
    expect(second.chats[0]?.title).toBe('chat-0');
    expect(first.chats.map((chat) => chat.id)).not.toContain(second.chats[0]?.id);

    const found = listPhoneHistory({ query: 'Needle' });
    expect(found.total).toBe(1);
    expect(found.chats.map((chat) => chat.title)).toEqual(['needle in the archive']);
    expect(found.next).toBeUndefined();
  });

  it('full-text History search finds a phrase only in archived messages', () => {
    const PHRASE = 'quartz-harpsichord-phone-8c2e';
    const hit = createEmptyThread({
      title: 'Fix install',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'matt/fix-install',
      worktreePath: '/tmp/fix-install',
      repoPath: '__global__',
      agent: 'claude',
      messages: [
        {
          role: 'agent',
          text: `The lockfile failed until we set the ${PHRASE} flag.`,
          ts: '2026-11-01T00:00:00.000Z',
        },
        {
          role: 'user',
          text: 'Ship it.',
          ts: '2026-11-01T00:01:00.000Z',
        },
      ],
    });
    writeThread(hit);
    updateThread(hit.id, {
      status: 'archived',
      archivedAt: '2026-11-01T00:00:00.000Z',
    });

    const decoy = createEmptyThread({
      title: 'Unrelated notes',
      sourceType: 'branch',
      sourceRef: PHRASE,
      branchName: PHRASE,
      worktreePath: '/tmp/decoy',
      repoPath: '__global__',
      agent: 'claude',
      messages: [
        {
          role: 'agent',
          text: 'Nothing about the install flag here.',
          ts: '2026-11-02T00:00:00.000Z',
        },
      ],
    });
    writeThread(decoy);
    updateThread(decoy.id, {
      status: 'archived',
      archivedAt: '2026-11-02T00:00:00.000Z',
    });

    const empty = listPhoneHistory();
    expect(empty.chats.map((chat) => chat.id).sort()).toEqual([decoy.id, hit.id].sort());
    expect(empty.chats.find((chat) => chat.id === hit.id)?.preview).toBe('Ship it.');
    expect(empty.chats.every((chat) => !chat.preview.includes(PHRASE))).toBe(true);

    const found = listPhoneHistory({ query: PHRASE });
    expect(found.total).toBe(1);
    expect(found.chats).toHaveLength(1);
    expect(found.chats[0]).toMatchObject({
      id: hit.id,
      title: 'Fix install',
      where: 'Orchestration',
      agent: 'claude',
    });
    expect(found.chats[0]?.preview).toContain(PHRASE);
    expect(found.chats[0]?.preview.length).toBeLessThan(300);
    expect(found.chats[0]).not.toHaveProperty('messages');
  });

  it('archived previews read as prose, like the live list', () => {
    const thread = createEmptyThread({
      title: 'Markdown reply',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'matt/markdown-reply',
      worktreePath: '/tmp/markdown-reply',
      repoPath: '__global__',
      agent: 'claude',
      messages: [
        { role: 'agent', text: 'Merged **[PR #12](https://x/12)** with `pnpm test` green.', ts: '2026-11-03T00:00:00.000Z' },
      ],
    });
    writeThread(thread);
    updateThread(thread.id, { status: 'archived', archivedAt: '2026-11-03T00:00:00.000Z' });
    expect(listPhoneHistory().chats.find((chat) => chat.id === thread.id)?.preview).toBe(
      'Merged PR #12 with pnpm test green.',
    );
  });
});
