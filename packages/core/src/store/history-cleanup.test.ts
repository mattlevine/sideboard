import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withTurnScopedCost } from '../agents/usage.js';
import { recordedChatUsage } from '../order/order-spend.js';
import { HISTORY_DISCARDED_TEXT } from './history-retention.js';
import {
  createEmptyThread,
  invalidateThreadListCache,
  listThreads,
  readThread,
  writeThread,
} from './thread-store.js';
import { cleanupArchivedHistory } from './history-cleanup.js';

describe('cleanupArchivedHistory', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-history-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    vi.stubEnv('HOME', dataDir);
    invalidateThreadListCache();
  });

  afterEach(() => {
    invalidateThreadListCache();
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function seedArchived(id: string, updatedAt: string, fat = true) {
    const thread = createEmptyThread({
      title: id,
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: `thread/${id}`,
      worktreePath: `/tmp/${id}`,
      repoPath: '/tmp/repo',
      agent: 'claude',
      status: 'archived',
    });
    thread.id = id;
    thread.updatedAt = updatedAt;
    thread.messages = fat
      ? [
          {
            role: 'user',
            text: 'huge',
            ts: updatedAt,
            parts: [{ type: 'text', text: 'huge' }],
          },
        ]
      : [{ role: 'summary', text: HISTORY_DISCARDED_TEXT, ts: updatedAt }];
    if (fat) {
      thread.compactedMessages = [
        { role: 'user', text: 'archived-prose', ts: updatedAt },
      ];
    }
    writeThread(thread, { touch: false });
    return thread;
  }

  it('strips overflow then purges an existing stub; leaves live chats', () => {
    seedArchived('old-fat', '2026-01-01T00:00:00.000Z', true);
    seedArchived('old-stub', '2026-01-02T00:00:00.000Z', false);
    seedArchived('keep-a', '2026-02-01T00:00:00.000Z', true);
    seedArchived('keep-b', '2026-03-01T00:00:00.000Z', true);
    const live = createEmptyThread({
      title: 'live',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/live',
      worktreePath: '/tmp/live',
      repoPath: '/tmp/repo',
      agent: 'claude',
    });
    writeThread(live, { touch: false });

    const result = cleanupArchivedHistory({
      force: true,
      maxCount: 2,
      maxDays: 0,
    });

    expect(result.stripped).toEqual(['old-fat']);
    expect(result.purged).toEqual(['old-stub']);
    expect(readThread('old-fat')?.messages[0]?.text).toBe(HISTORY_DISCARDED_TEXT);
    expect(readThread('old-fat')?.compactedMessages).toBeUndefined();
    expect(readThread('old-fat')?.updatedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(readThread('old-stub')).toBeNull();
    expect(readThread(live.id)?.status).toBe('idle');
    expect(listThreads({ includeArchived: true })).toHaveLength(4);
  });

  it('keeps recorded spend through a trim, and still purges the stub', () => {
    const ts = '2026-01-01T00:00:00.000Z';
    const thread = seedArchived('spent', ts);
    thread.compactedMessages = [
      {
        role: 'agent',
        text: 'compacted turn',
        ts,
        usage: { inputTokens: 100, outputTokens: 40, cacheReadTokens: 900, cacheWriteTokens: 50, costUsd: 1.5 },
      },
    ];
    thread.messages = [
      { role: 'summary', text: 'summary of the compacted turn', ts },
      { role: 'agent', text: 'recent turn', ts, usage: { inputTokens: 10, outputTokens: 4, costUsd: 0.25 } },
    ];
    writeThread(thread, { touch: false });
    seedArchived('newer', '2026-02-01T00:00:00.000Z');
    const before = recordedChatUsage(readThread('spent')!);

    expect(cleanupArchivedHistory({ force: true, maxCount: 1, maxDays: 0 }).stripped).toEqual(['spent']);
    expect(recordedChatUsage(readThread('spent')!)).toEqual(before);
    expect(before).toEqual({
      inputTokens: 110,
      outputTokens: 44,
      cacheReadTokens: 900,
      cacheWriteTokens: 50,
      costUsd: 1.75,
    });

    expect(cleanupArchivedHistory({ force: true, maxCount: 1, maxDays: 0 }).purged).toEqual(['spent']);
  });

  it('does not bill a resumed session again after a trim', () => {
    const ts = '2026-01-01T00:00:00.000Z';
    const thread = seedArchived('resumed', ts);
    // Two sessions: the chat has spent $1.75, the one it can resume $0.25.
    thread.compactedMessages = [
      { role: 'agent', text: 'first', ts, usage: { inputTokens: 1, outputTokens: 1, costUsd: 1.5, sessionCostUsd: 1.5 } },
    ];
    thread.messages = [
      { role: 'agent', text: 'second', ts, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.25, sessionCostUsd: 0.25 } },
    ];
    writeThread(thread, { touch: false });
    seedArchived('newer', '2026-02-01T00:00:00.000Z');
    cleanupArchivedHistory({ force: true, maxCount: 1, maxDays: 0 });

    // The next turn of that session reports its running total, $0.65.
    const next = withTurnScopedCost(
      { inputTokens: 1, outputTokens: 1, costUsd: 0.65, sessionCostUsd: 0.65 },
      readThread('resumed')!.messages,
    );
    expect(next.costUsd).toBeCloseTo(0.4);
  });

  it('manual clear older than purges without stripping', () => {
    seedArchived('old', '2026-01-01T00:00:00.000Z', true);
    seedArchived('new', '2026-03-01T00:00:00.000Z', true);

    const result = cleanupArchivedHistory({
      purgeOlderThanDays: 30,
      nowMs: Date.parse('2026-03-15T00:00:00.000Z'),
    });

    expect(result.stripped).toEqual([]);
    expect(result.purged).toEqual(['old']);
    expect(readThread('old')).toBeNull();
    expect(readThread('new')).not.toBeNull();
  });

  it('no-ops when the History cap is turned off', () => {
    writeFileSync(
      join(dataDir, 'settings.json'),
      JSON.stringify({ advanced: { autoCleanupHistory: false } }),
      'utf8',
    );
    seedArchived('old', '2026-01-01T00:00:00.000Z', true);
    const result = cleanupArchivedHistory({ maxCount: 1 });
    expect(result).toEqual({ stripped: [], purged: [] });
    expect(readThread('old')).not.toBeNull();
  });
});
