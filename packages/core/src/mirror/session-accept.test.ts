import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { acceptChunk } from './accept-chunk.js';
import { CLAUDE_RECORD_TYPES, sessionAcceptOptions, unsafeTranscriptBytes } from './session-accept.js';
import { chunkOf, tree, useTmpDirs } from './testing/tmp-dirs.js';

const tmp = useTmpDirs();
const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const rec = (o: object) => `${JSON.stringify(o)}\n`;
const worktreeState = (path: string) =>
  rec({ type: 'worktree-state', worktreeSession: { originalCwd: '/mac/checkout', worktreePath: path, worktreeName: 'x', worktreeBranch: 'x', originalBranch: 'main', originalHeadCommit: 'abc', sessionId: ID }, sessionId: ID });

describe('unsafeTranscriptBytes: what a Claude transcript may gain', () => {
  it('takes every record type a headless turn writes, and nothing without a type', () => {
    for (const type of CLAUDE_RECORD_TYPES) expect(unsafeTranscriptBytes('claude', Buffer.from(rec({ type, cwd: '/x', sessionId: ID }))), type).toBeNull();
    expect(unsafeTranscriptBytes('claude', Buffer.from(rec({ cwd: '/x' })))).toMatch(/typeless/);
    expect(unsafeTranscriptBytes('claude', Buffer.from(rec({ type: 7 })))).toMatch(/typeless/);
  });

  it.each(['worktree-state', 'file-history-snapshot', 'summary', 'permission-mode', 'Worktree-State', ''])('refuses a %j record', (type) => {
    expect(unsafeTranscriptBytes('claude', Buffer.from(rec({ type })))).toMatch(/may not gain/);
  });

  it('refuses a worktree-state record, whatever it names and wherever it is among good lines', () => {
    const good = rec({ type: 'user', message: { role: 'user', content: 'hi' } });
    expect(unsafeTranscriptBytes('claude', Buffer.from(good + worktreeState('/mac/main-checkout') + good))).toMatch(/line 2 is a "worktree-state" record/);
    expect(unsafeTranscriptBytes('claude', Buffer.from(rec({ type: 'worktree-state', worktreeSession: null })))).toMatch(/worktree-state/);
  });

  it('refuses a line that is not JSON, not an object, blank, or cut off, for either harness', () => {
    for (const harness of ['claude', 'codex'] as const) {
      expect(unsafeTranscriptBytes(harness, Buffer.from('not json\n'))).toMatch(/not JSON/);
      expect(unsafeTranscriptBytes(harness, Buffer.from('[1,2]\n'))).toMatch(/not a JSON object/);
      expect(unsafeTranscriptBytes(harness, Buffer.from('"text"\n'))).toMatch(/not a JSON object/);
      expect(unsafeTranscriptBytes(harness, Buffer.from('null\n'))).toMatch(/not a JSON object/);
      expect(unsafeTranscriptBytes(harness, Buffer.from(`${rec({ type: 'user' })}\n`))).toMatch(/line 2 is not JSON/);
      expect(unsafeTranscriptBytes(harness, Buffer.from('{"type":"user"}'))).toMatch(/middle of a record/);
    }
  });

  it('takes an empty chunk', () => {
    expect(unsafeTranscriptBytes('claude', new Uint8Array())).toBeNull();
  });

  it('Codex: any JSON object is a line, including one that names another cwd (`--cd` wins, measured)', () => {
    const lines = rec({ type: 'turn_context', payload: { cwd: '/elsewhere', sandbox_policy: { type: 'danger-full-access' } } }) + rec({ type: 'worktree-state' });
    expect(unsafeTranscriptBytes('codex', Buffer.from(lines))).toBeNull();
  });

  it('Codex: session_meta is the file\'s first line and no other (a later one makes the resume forget the history)', () => {
    const meta = rec({ type: 'session_meta', payload: { cwd: '/mac' } });
    const next = rec({ type: 'event_msg', payload: {} });
    expect(unsafeTranscriptBytes('codex', Buffer.from(meta + next), true)).toBeNull();
    expect(unsafeTranscriptBytes('codex', Buffer.from(next + meta), true)).toMatch(/line 2 is a second session_meta/);
    expect(unsafeTranscriptBytes('codex', Buffer.from(meta), false)).toMatch(/second session_meta/);
    expect(unsafeTranscriptBytes('claude', Buffer.from(meta), false)).toMatch(/may not gain/);
  });
});

describe('a Claude session receiver', () => {
  const main = `${ID}.jsonl`;
  const first = rec({ type: 'user', message: { role: 'user', content: 'one' }, cwd: '/mac/checkout' });

  it('takes a transcript made of allowed records, one chunk after another', async () => {
    const root = await tmp();
    const opts = sessionAcceptOptions('claude', ID);
    const second = rec({ type: 'assistant', message: { role: 'assistant', content: 'two' } });
    expect(await acceptChunk(root, chunkOf(main, '', first), opts)).toMatchObject({ status: 'accepted' });
    expect(await acceptChunk(root, chunkOf(main, first, second), opts)).toMatchObject({ status: 'accepted' });
    expect(await readFile(join(root, main), 'utf8')).toBe(first + second);
  });

  it('refuses a chunk with a worktree-state line as a whole: nothing of it is written, not even its good lines', async () => {
    const root = await tmp();
    const opts = sessionAcceptOptions('claude', ID);
    await acceptChunk(root, chunkOf(main, '', first), opts);
    const bad = rec({ type: 'assistant', message: 'fine' }) + worktreeState('/mac/main-checkout');
    const r = await acceptChunk(root, chunkOf(main, first, bad), opts);
    expect(r).toMatchObject({ status: 'refused', reason: 'unsafe record' });
    expect(JSON.stringify(r)).toContain('worktree-state');
    expect(await readFile(join(root, main), 'utf8')).toBe(first);
  });

  it('refuses it on a file it has not got yet, and creates nothing', async () => {
    const root = await tmp();
    expect(await acceptChunk(root, chunkOf(main, '', worktreeState('/x')), sessionAcceptOptions('claude', ID))).toMatchObject({ reason: 'unsafe record' });
    expect(await tree(root)).toEqual([]);
  });

  it('holds a subagent transcript to the same list, and leaves a saved tool result alone', async () => {
    const root = await tmp();
    const opts = sessionAcceptOptions('claude', ID);
    expect(await acceptChunk(root, chunkOf(`${ID}/subagents/agent-1.jsonl`, '', worktreeState('/x')), opts)).toMatchObject({ reason: 'unsafe record' });
    expect(await acceptChunk(root, chunkOf(`${ID}/subagents/agent-1.jsonl`, '', first), opts)).toMatchObject({ status: 'accepted' });
    // A tool result is whatever the tool printed: it is not read as records.
    expect(await acceptChunk(root, chunkOf(`${ID}/tool-results/out.jsonl`, '', 'not json at all\n'), opts)).toMatchObject({ status: 'accepted' });
    expect(await acceptChunk(root, chunkOf(`${ID}/subagents/agent-1.meta.json`, '', '{"worktree":true}'), opts)).toMatchObject({ status: 'accepted' });
  });

  it('still takes only the session\'s own paths', async () => {
    const root = await tmp();
    expect(await acceptChunk(root, chunkOf('settings.local.json', '', '{}'), sessionAcceptOptions('claude', ID))).toMatchObject({ reason: 'bad path' });
  });
});

describe('a Codex session receiver: one rollout for a session id', () => {
  const rollout = (date: string, id = ID) => `2026/12/${date}/rollout-2026-12-${date}T10-00-00-${id}.jsonl`;
  const line = rec({ type: 'session_meta', payload: { id: ID, cwd: '/mac/checkout' } });
  const later = rec({ type: 'event_msg', payload: { type: 'task_complete' } });

  it('takes the rollout, and more of it, at the same path', async () => {
    const root = await tmp();
    const opts = sessionAcceptOptions('codex', ID);
    expect(await acceptChunk(root, chunkOf(rollout('24'), '', line), opts)).toMatchObject({ status: 'accepted' });
    expect(await acceptChunk(root, chunkOf(rollout('24'), line, later), opts)).toMatchObject({ status: 'accepted' });
  });

  it('refuses a second, later-dated rollout for the same id, and writes nothing', async () => {
    const root = await tmp();
    const opts = sessionAcceptOptions('codex', ID);
    await acceptChunk(root, chunkOf(rollout('24'), '', line + later), opts);
    const r = await acceptChunk(root, chunkOf(rollout('25'), '', line), opts);
    expect(r).toMatchObject({ status: 'refused', reason: 'second rollout' });
    expect(JSON.stringify(r)).toContain(rollout('24'));
    expect(await tree(root)).toEqual(['2026/', '2026/12/', '2026/12/24/', rollout('24')]);
    expect(await readFile(join(root, rollout('24')), 'utf8')).toBe(line + later);
  });

  it('refuses an earlier-dated one too: the date decides nothing', async () => {
    const root = await tmp();
    const opts = sessionAcceptOptions('codex', ID);
    await acceptChunk(root, chunkOf(rollout('24'), '', line), opts);
    expect(await acceptChunk(root, chunkOf(rollout('23'), '', line), opts)).toMatchObject({ reason: 'second rollout' });
  });

  it('takes nothing for an id that already has two (a receiver that was told to pick by date would pick one)', async () => {
    const root = await tmp();
    for (const day of ['23', '25']) {
      await mkdir(dirname(join(root, rollout(day))), { recursive: true });
      await writeFile(join(root, rollout(day)), line);
    }
    const opts = sessionAcceptOptions('codex', ID);
    expect(await acceptChunk(root, chunkOf(rollout('23'), line, later), opts)).toMatchObject({ reason: 'second rollout' });
    expect(await acceptChunk(root, chunkOf(rollout('24'), '', line), opts)).toMatchObject({ reason: 'second rollout' });
    expect(await readFile(join(root, rollout('23')), 'utf8')).toBe(line);
  });

  it('another session id is its own session', async () => {
    const root = await tmp();
    const other = '1a2b3c4d-0000-4000-8000-000000000001';
    await acceptChunk(root, chunkOf(rollout('24'), '', line), sessionAcceptOptions('codex', ID));
    expect(await acceptChunk(root, chunkOf(rollout('25', other), '', line), sessionAcceptOptions('codex', other))).toMatchObject({ status: 'accepted' });
  });

  it('two uploads at once for two paths: one rollout is made', async () => {
    const root = await tmp();
    const opts = sessionAcceptOptions('codex', ID);
    const results = await Promise.all(['23', '24', '25', '26'].map((d) => acceptChunk(root, chunkOf(rollout(d), '', line), opts)));
    expect(results.filter((r) => r.status === 'accepted')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'refused' && r.reason === 'second rollout')).toHaveLength(3);
  });

  it('refuses a session_meta appended later, and takes the one that opens the file', async () => {
    const root = await tmp();
    const opts = sessionAcceptOptions('codex', ID);
    expect(await acceptChunk(root, chunkOf(rollout('24'), '', line), opts)).toMatchObject({ status: 'accepted' });
    expect(await acceptChunk(root, chunkOf(rollout('24'), line, line), opts)).toMatchObject({ reason: 'unsafe record' });
    expect(await readFile(join(root, rollout('24')), 'utf8')).toBe(line);
  });

  it('refuses a line that is not a JSON object, and takes one that names another cwd', async () => {
    const root = await tmp();
    const opts = sessionAcceptOptions('codex', ID);
    expect(await acceptChunk(root, chunkOf(rollout('24'), '', 'garbage\n'), opts)).toMatchObject({ reason: 'unsafe record' });
    expect(await acceptChunk(root, chunkOf(rollout('24'), '', rec({ type: 'turn_context', payload: { cwd: '/elsewhere' } })), opts)).toMatchObject({ status: 'accepted' });
  });
});
