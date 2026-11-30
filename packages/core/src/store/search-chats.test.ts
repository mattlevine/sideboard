import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listFleetArchive } from '../archive/fleet-archive.js';
import type { Thread, ThreadMessage } from '../types/thread.js';
import {
  searchArchivedChats,
  searchChats,
  searchStoredArchivedChats,
  searchStoredChats,
} from './search-chats.js';
import {
  createEmptyThread,
  invalidateThreadListCache,
  writeThread,
} from './thread-store.js';

const PHRASE = 'quartz-harpsichord-7f3a';

function message(text: string, extra?: Partial<ThreadMessage>): ThreadMessage {
  return { role: 'agent', text, ts: '2026-11-01T00:00:00.000Z', ...extra };
}

function chat(
  partial: Parameters<typeof createEmptyThread>[0],
  updatedAt?: string,
): Thread {
  const thread = createEmptyThread(partial);
  return updatedAt ? { ...thread, updatedAt } : thread;
}

describe('searchChats', () => {
  it('finds a phrase that exists only in an archived message, not title or branch', () => {
    const archived = chat(
      {
        title: 'Fix install',
        sourceType: 'branch',
        sourceRef: 'main',
        branchName: 'matt/fix-install',
        worktreePath: '/wt/fix-install',
        repoPath: '/repos/sideboard',
        agent: 'claude',
        status: 'archived',
        archivedAt: '2026-11-01T00:00:00.000Z',
        messages: [
          message('The lockfile failed until we set the quartz-harpsichord-7f3a flag.'),
        ],
      },
      '2026-11-01T00:00:00.000Z',
    );
    const branchOnly = chat(
      {
        title: 'Unrelated notes',
        sourceType: 'branch',
        sourceRef: PHRASE,
        branchName: PHRASE,
        worktreePath: '/wt/decoy',
        repoPath: `/repos/${PHRASE}`,
        agent: 'claude',
        status: 'archived',
        archivedAt: '2026-11-02T00:00:00.000Z',
        messages: [message('Nothing about the install flag here.')],
      },
      '2026-11-02T00:00:00.000Z',
    );

    const view = searchChats([archived, branchOnly], { query: PHRASE });
    expect(view.hits.map((hit) => hit.id)).toEqual([archived.id]);
    expect(view.hits[0]).toMatchObject({
      title: 'Fix install',
      status: 'archived',
      link: `sideboard://chat/${archived.id}`,
    });
    expect(view.hits[0]?.snippet).toContain(PHRASE);
    expect(view.hits[0]?.snippet).not.toContain('matt/fix-install');

    const archive = listFleetArchive([archived, branchOnly], { query: PHRASE });
    const archiveIds = archive.rows.flatMap((row) =>
      row.kind === 'workspace'
        ? [row.workspace.id, ...row.workspace.agents.map((agent) => agent.id)]
        : [row.agent.id],
    );
    expect(archiveIds).toContain(branchOnly.id);
    expect(archiveIds).not.toContain(archived.id);
  });

  it('matches a live chat and a compacted or tool-result passage, case-insensitively', () => {
    const live = chat(
      {
        title: 'Still open',
        sourceType: 'branch',
        sourceRef: 'main',
        branchName: 'matt/live',
        worktreePath: '/wt/live',
        repoPath: '/repos/sideboard',
        agent: 'claude',
        status: 'idle',
        messages: [message(`Still seeing ${PHRASE} on main.`)],
      },
      '2026-11-04T00:00:00.000Z',
    );
    const compacted = {
      ...chat(
        {
          title: 'Old session',
          sourceType: 'branch',
          sourceRef: 'main',
          branchName: 'matt/old',
          worktreePath: '/wt/old',
          repoPath: '/repos/sideboard',
          agent: 'claude',
          status: 'archived',
          archivedAt: '2026-10-01T00:00:00.000Z',
          messages: [message('Summary only.')],
        },
        '2026-10-01T00:00:00.000Z',
      ),
      compactedMessages: [message(`Earlier we used the ${PHRASE} workaround.`)],
    };
    const toolResult = chat(
      {
        title: 'Shell turn',
        sourceType: 'branch',
        sourceRef: 'main',
        branchName: 'matt/shell',
        worktreePath: '/wt/shell',
        repoPath: '/repos/sideboard',
        agent: 'claude',
        status: 'archived',
        archivedAt: '2026-10-02T00:00:00.000Z',
        messages: [
          message('done', {
            parts: [
              {
                type: 'tool',
                id: 'tool-1',
                name: 'Shell',
                status: 'done',
                result: `applied ${PHRASE}`,
              },
            ],
          }),
        ],
      },
      '2026-10-02T00:00:00.000Z',
    );

    const view = searchChats([compacted, toolResult, live], {
      query: 'QUARTZ-HARPSICHORD-7F3A',
    });
    expect(view.hits.map((hit) => hit.id)).toEqual([live.id, toolResult.id, compacted.id]);
    expect(view.hits[1]?.snippet).toContain(PHRASE);
    expect(view.hits[2]?.snippet).toContain('workaround');
  });

  it('does not match generic tool names alone', () => {
    const shellOnly = chat(
      {
        title: 'Ran a command',
        sourceType: 'branch',
        sourceRef: 'main',
        branchName: 'matt/shell-name',
        worktreePath: '/wt/shell-name',
        repoPath: '/repos/sideboard',
        agent: 'claude',
        status: 'archived',
        archivedAt: '2026-10-03T00:00:00.000Z',
        messages: [
          message('done', {
            parts: [
              {
                type: 'tool',
                id: 'tool-1',
                name: 'Shell',
                status: 'done',
                result: 'exit 0',
              },
            ],
          }),
        ],
      },
      '2026-10-03T00:00:00.000Z',
    );
    expect(searchChats([shellOnly], { query: 'Shell' }).hits).toEqual([]);
  });

  it('keeps the snippet short and pages extra hits', () => {
    const archived = chat({
      title: 'Long',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'matt/long',
      worktreePath: '/wt/long',
      repoPath: '/repos/sideboard',
      agent: 'claude',
      status: 'archived',
      messages: [message(`${'alpha '.repeat(80)}${PHRASE} ${'omega '.repeat(80)}`)],
    });
    const view = searchChats([archived], { query: PHRASE });
    expect(view.hits[0]?.snippet.startsWith('…')).toBe(true);
    expect(view.hits[0]?.snippet.endsWith('…')).toBe(true);
    expect(view.hits[0]?.snippet).toContain(PHRASE);
    expect(view.hits[0]?.snippet.length).toBeLessThan(300);

    const extras = [0, 1, 2].map((n) =>
      chat(
        {
          title: `Chat ${n}`,
          sourceType: 'branch',
          sourceRef: 'main',
          branchName: `matt/chat-${n}`,
          worktreePath: `/wt/chat-${n}`,
          repoPath: '/repos/sideboard',
          agent: 'claude',
          status: 'idle',
          messages: [message(`mention ${PHRASE} here`)],
        },
        `2026-11-0${n + 1}T00:00:00.000Z`,
      ),
    );
    const paged = searchChats(extras, { query: PHRASE, limit: 1 });
    expect(paged.shown).toBe(1);
    expect(paged.hidden).toBe(2);
    expect(paged.total).toBe(3);
    expect(paged.hits[0]?.id).toBe(extras[2]?.id);
  });

  it('returns nothing for a blank query', () => {
    const archived = chat({
      title: 'Fix install',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'matt/fix-install',
      worktreePath: '/wt/fix-install',
      repoPath: '/repos/sideboard',
      agent: 'claude',
      status: 'archived',
      messages: [message(PHRASE)],
    });
    expect(searchChats([archived], { query: '   ' })).toEqual({
      query: '',
      hits: [],
      shown: 0,
      hidden: 0,
      total: 0,
    });
  });
});

describe('searchArchivedChats', () => {
  it('skips a live chat that matches and returns only archived hits with snippets', () => {
    const archived = chat(
      {
        title: 'Fix install',
        sourceType: 'branch',
        sourceRef: 'main',
        branchName: 'matt/fix-install',
        worktreePath: '/wt/fix-install',
        repoPath: '/repos/sideboard',
        agent: 'claude',
        status: 'archived',
        archivedAt: '2026-11-01T00:00:00.000Z',
        messages: [message(`Archived note with ${PHRASE}.`)],
      },
      '2026-11-01T00:00:00.000Z',
    );
    const live = chat(
      {
        title: 'Still open',
        sourceType: 'branch',
        sourceRef: 'main',
        branchName: 'matt/live',
        worktreePath: '/wt/live',
        repoPath: '/repos/sideboard',
        agent: 'claude',
        status: 'idle',
        messages: [message(`Live note with ${PHRASE}.`)],
      },
      '2026-11-04T00:00:00.000Z',
    );

    const view = searchArchivedChats([archived, live], { query: PHRASE });
    expect(view.hits.map((hit) => hit.id)).toEqual([archived.id]);
    expect(view.hits[0]?.snippet).toContain(PHRASE);
    expect(searchArchivedChats([archived, live], { query: '   ' }).hits).toEqual([]);
  });
});

describe('searchStoredChats', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-search-chats-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    invalidateThreadListCache();
  });

  afterEach(() => {
    invalidateThreadListCache();
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('reads an archived thread record and finds a phrase that is only in its messages', () => {
    const archived = createEmptyThread({
      title: 'Fix install',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'matt/fix-install',
      worktreePath: '/wt/fix-install',
      repoPath: '/repos/sideboard',
      agent: 'claude',
      status: 'archived',
      archivedAt: '2026-11-01T00:00:00.000Z',
      messages: [
        message('The lockfile failed until we set the quartz-harpsichord-7f3a flag.'),
      ],
    });
    const decoy = createEmptyThread({
      title: 'Unrelated notes',
      sourceType: 'branch',
      sourceRef: PHRASE,
      branchName: PHRASE,
      worktreePath: '/wt/decoy',
      repoPath: `/repos/${PHRASE}`,
      agent: 'claude',
      status: 'archived',
      archivedAt: '2026-11-02T00:00:00.000Z',
      messages: [message('Nothing about the install flag here.')],
    });
    const live = createEmptyThread({
      title: 'Current work',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'matt/current',
      worktreePath: '/wt/current',
      repoPath: '/repos/sideboard',
      agent: 'claude',
      status: 'idle',
      messages: [message('Working on something else.')],
    });
    writeThread(archived);
    writeThread(decoy);
    writeThread(live);

    const view = searchStoredChats({ query: PHRASE });
    expect(view.hits.map((hit) => hit.id)).toEqual([archived.id]);
    expect(view.hits[0]?.status).toBe('archived');
    expect(view.hits[0]?.link).toBe(`sideboard://chat/${archived.id}`);
    expect(view.hits[0]?.snippet.toLowerCase()).toContain(PHRASE);

    const archivedOnly = searchStoredArchivedChats({ query: PHRASE });
    expect(archivedOnly.hits.map((hit) => hit.id)).toEqual([archived.id]);
    expect(archivedOnly.hits[0]?.snippet.toLowerCase()).toContain(PHRASE);
  });
});
