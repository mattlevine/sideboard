import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyPersonPostToAgentMessage,
  clearPersonPost,
  preferPersonPostText,
  readPersonPost,
  takePersonPost,
  writePersonPost,
} from './person-post.js';

describe('person-post', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-person-post-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('preferPersonPostText uses the post when present', () => {
    expect(preferPersonPostText('session prose', 'Hello person')).toBe('Hello person');
    expect(preferPersonPostText('session prose', '  ')).toBe('session prose');
    expect(preferPersonPostText('session prose', null)).toBe('session prose');
  });

  it('write / read / take round-trip and clear', () => {
    writePersonPost('t1', '  Ship it.  ');
    expect(readPersonPost('t1')?.text).toBe('Ship it.');
    expect(takePersonPost('t1')).toBe('Ship it.');
    expect(readPersonPost('t1')).toBeNull();
    expect(takePersonPost('t1')).toBeNull();
  });

  it('later write replaces the pending post', () => {
    writePersonPost('t1', 'first');
    writePersonPost('t1', 'second');
    expect(takePersonPost('t1')).toBe('second');
  });

  it('applyPersonPostToAgentMessage prefers post as text and fills empty parts', () => {
    const applied = applyPersonPostToAgentMessage(
      {
        role: 'agent',
        text: 'long session draft',
        parts: [
          { type: 'tool', id: '1', name: 'Read', status: 'done' },
          { type: 'thinking', text: 'hmm' },
        ],
        durationMs: 1200,
        ts: '2026-11-29T00:00:00.000Z',
      },
      'Short person reply',
    );
    expect(applied.text).toBe('Short person reply');
    expect(applied.parts?.some((p) => p.type === 'text' && p.text === 'Short person reply')).toBe(
      true,
    );
  });

  it('applyPersonPostToAgentMessage keeps existing assistant text parts', () => {
    const applied = applyPersonPostToAgentMessage(
      {
        role: 'agent',
        text: 'session',
        parts: [
          { type: 'tool', id: '1', name: 'Read', status: 'done' },
          { type: 'text', text: 'Full session answer' },
        ],
        durationMs: 800,
        ts: '2026-11-29T00:00:00.000Z',
      },
      'Person reply',
    );
    expect(applied.text).toBe('Person reply');
    expect(applied.parts?.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text)).toEqual([
      'Full session answer',
    ]);
  });

  it('clearPersonPost is idempotent', () => {
    writePersonPost('t1', 'x');
    clearPersonPost('t1');
    clearPersonPost('t1');
    expect(readPersonPost('t1')).toBeNull();
  });
});

describe('appendMessage prefers person post', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-person-post-append-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('stores post_to_person text on the finished agent message', async () => {
    const { appendMessage, createEmptyThread, readThread, writeThread } = await import(
      './thread-store.js'
    );
    const { mkdirSync } = await import('node:fs');
    const worktreePath = join(dataDir, 'wt');
    mkdirSync(worktreePath, { recursive: true });
    const thread = createEmptyThread({
      title: 'Post',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/post',
      worktreePath,
      repoPath: join(dataDir, 'repo'),
      agent: 'cursor',
      status: 'running',
    });
    writeThread(thread);
    writePersonPost(thread.id, 'Person sees this');
    appendMessage(thread.id, {
      role: 'agent',
      text: 'Long session draft with tools',
      parts: [
        { type: 'tool', id: '1', name: 'Read', status: 'done' },
        { type: 'text', text: 'Long session draft with tools' },
      ],
      durationMs: 1500,
      ts: new Date().toISOString(),
    });
    const stored = readThread(thread.id);
    expect(stored?.messages.at(-1)?.text).toBe('Person sees this');
    expect(
      stored?.messages.at(-1)?.parts?.some(
        (p) => p.type === 'text' && p.text === 'Long session draft with tools',
      ),
    ).toBe(true);
    expect(readPersonPost(thread.id)).toBeNull();
  });
});
