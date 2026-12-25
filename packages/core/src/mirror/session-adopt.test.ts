import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { adoptSession, commonPrefixLength, compareSessions, pushSession, type SessionSide } from './session-adopt.js';
import { sessionAcceptOptions } from './session-accept.js';
import { TAKES_ANYTHING, tree, useTmpDirs } from './testing/tmp-dirs.js';

const tmp = useTmpDirs();

/** A session on disk: `files` maps relative path to content. */
async function side(files: Record<string, string>): Promise<SessionSide> {
  const root = await tmp();
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return { root, files: Object.entries(files).map(([path, text]) => ({ path, size: Buffer.byteLength(text) })) };
}

describe('commonPrefixLength', () => {
  it('counts the bytes two files share from the start', async () => {
    const a = await side({ f: 'abcdef' });
    const b = await side({ f: 'abcXef' });
    expect(await commonPrefixLength(join(a.root, 'f'), join(b.root, 'f'))).toBe(3);
  });

  it('is the shorter length when one is the start of the other, and 0 for an empty file', async () => {
    const a = await side({ f: 'abc', e: '' });
    const b = await side({ f: 'abcdef', e: 'x' });
    expect(await commonPrefixLength(join(a.root, 'f'), join(b.root, 'f'))).toBe(3);
    expect(await commonPrefixLength(join(a.root, 'e'), join(b.root, 'e'))).toBe(0);
  });

  it('compares across read-size boundaries', async () => {
    const big = 'x'.repeat(200_000);
    const a = await side({ f: `${big}A` });
    const b = await side({ f: `${big}B` });
    expect(await commonPrefixLength(join(a.root, 'f'), join(b.root, 'f'))).toBe(200_000);
  });
});

describe('compareSessions', () => {
  it('same, ahead, behind', async () => {
    const base = await side({ 's.jsonl': 'one\ntwo\n' });
    expect(await compareSessions(base, await side({ 's.jsonl': 'one\ntwo\n' }))).toBe('same');
    expect(await compareSessions(base, await side({ 's.jsonl': 'one\n' }))).toBe('a-ahead');
    expect(await compareSessions(base, await side({ 's.jsonl': 'one\ntwo\nthree\n' }))).toBe('b-ahead');
  });

  it('diverged: both ran a turn from the same point, in either order of size', async () => {
    const a = await side({ 's.jsonl': 'one\nmac\n' });
    expect(await compareSessions(a, await side({ 's.jsonl': 'one\ncloud\n' }))).toBe('diverged');
    expect(await compareSessions(a, await side({ 's.jsonl': 'one\ncloud, and a good deal more\n' }))).toBe('diverged');
    expect(await compareSessions(a, await side({ 's.jsonl': 'ONE\nmac\n' }))).toBe('diverged');
  });

  it('counts the other files: one a side lacks puts that side behind; one ahead here and one there is diverged', async () => {
    const a = await side({ 's.jsonl': 'one\n', 'id/subagents/a.jsonl': 'sub\n' });
    expect(await compareSessions(a, await side({ 's.jsonl': 'one\n' }))).toBe('a-ahead');
    expect(await compareSessions(await side({ 's.jsonl': 'one\n' }), a)).toBe('b-ahead');
    const b = await side({ 's.jsonl': 'one\ntwo\n', 'id/subagents/a.jsonl': 'sub\n' });
    expect(await compareSessions(a, b)).toBe('b-ahead');
    const c = await side({ 's.jsonl': 'one\n', 'id/subagents/a.jsonl': 'sub\nmore\n' });
    expect(await compareSessions(b, c)).toBe('diverged');
    expect(await compareSessions(a, await side({ 's.jsonl': 'one\n', 'id/subagents/a.jsonl': 'SUB\n' }))).toBe('diverged');
  });

  it('two empty sessions are the same', async () => {
    expect(await compareSessions(await side({}), await side({}))).toBe('same');
  });
});

describe('pushSession', () => {
  it('copies what the receiver lacks and adds what it has not got, through checked chunks', async () => {
    const from = await side({ 's.jsonl': 'one\ntwo\nthree\n', 'id/tool-results/o.txt': 'out' });
    const to = await side({ 's.jsonl': 'one\n' });
    const r = await pushSession(from, to.root, TAKES_ANYTHING);
    expect(r).toEqual({ accepted: 2, duplicate: 0, written: ['id/tool-results/o.txt', 's.jsonl'], refused: [], conflicts: [] });
    expect(await readFile(join(to.root, 's.jsonl'), 'utf8')).toBe('one\ntwo\nthree\n');
    expect(await pushSession(from, to.root, TAKES_ANYTHING)).toEqual({ accepted: 0, duplicate: 0, written: [], refused: [], conflicts: [] });
  });

  it('reports a file the receiver holds more of, and one it holds differently, and writes neither', async () => {
    const from = await side({ 'long.jsonl': 'a\n', 'diff.jsonl': 'mac\n' });
    const to = await side({ 'long.jsonl': 'a\nb\n', 'diff.jsonl': 'cloud\n' });
    const r = await pushSession(from, to.root, TAKES_ANYTHING);
    expect(r.refused.map((x) => [x.path, x.reason]).sort()).toEqual([['long.jsonl', 'changed prefix'], ['diff.jsonl', 'changed prefix']].sort());
    expect(await readFile(join(to.root, 'long.jsonl'), 'utf8')).toBe('a\nb\n');
    expect(await readFile(join(to.root, 'diff.jsonl'), 'utf8')).toBe('cloud\n');
  });

  it('writes only the paths allow names', async () => {
    const from = await side({ 's.jsonl': 'x\n', 'settings.json': '{}' });
    const to = await side({});
    const r = await pushSession(from, to.root, { ...TAKES_ANYTHING, allow: (p) => p.endsWith('.jsonl') });
    expect(r.refused).toEqual([{ path: 'settings.json', reason: 'bad path', detail: 'settings.json' }]);
    expect(await tree(to.root)).toEqual(['s.jsonl']);
  });
});

describe('adoptSession: the leader\'s session is kept, and two are never merged', () => {
  it('installs a session the receiver does not have', async () => {
    const incoming = await side({ 's.jsonl': 'one\n', 'id/subagents/a.jsonl': 'sub\n' });
    const local = { root: await tmp(), files: [] };
    const r = await adoptSession({ incoming, local, incomingLeads: true, asideDir: await tmp(), accept: TAKES_ANYTHING });
    expect(r).toEqual({ outcome: 'installed', refused: [] });
    expect(await tree(local.root)).toEqual(['id/', 'id/subagents/', 'id/subagents/a.jsonl', 's.jsonl']);
  });

  it('fast-forwards a copy that is a start of the incoming one', async () => {
    const incoming = await side({ 's.jsonl': 'one\ntwo\n' });
    const local = await side({ 's.jsonl': 'one\n' });
    const r = await adoptSession({ incoming, local, incomingLeads: false, asideDir: await tmp(), accept: TAKES_ANYTHING });
    expect(r).toMatchObject({ outcome: 'fast-forwarded', order: 'a-ahead', refused: [] });
    expect(await readFile(join(local.root, 's.jsonl'), 'utf8')).toBe('one\ntwo\n');
  });

  it('leaves alone a copy that is the same, or further on than the incoming one', async () => {
    const local = await side({ 's.jsonl': 'one\ntwo\n' });
    const aside = await tmp();
    expect(await adoptSession({ incoming: await side({ 's.jsonl': 'one\ntwo\n' }), local, incomingLeads: true, asideDir: aside, accept: TAKES_ANYTHING })).toMatchObject({ outcome: 'unchanged', order: 'same' });
    expect(await adoptSession({ incoming: await side({ 's.jsonl': 'one\n' }), local, incomingLeads: true, asideDir: aside, accept: TAKES_ANYTHING })).toMatchObject({ outcome: 'unchanged', order: 'b-ahead' });
    expect(await readFile(join(local.root, 's.jsonl'), 'utf8')).toBe('one\ntwo\n');
    expect(await tree(aside)).toEqual([]);
  });

  it('diverged, receiver leads: its session stays, the incoming one is kept aside and never installed over it', async () => {
    const incoming = await side({ 's.jsonl': 'one\ncloud\n' });
    const local = await side({ 's.jsonl': 'one\nmac\n' });
    const aside = await tmp();
    const r = await adoptSession({ incoming, local, incomingLeads: false, asideDir: aside, accept: TAKES_ANYTHING });
    expect(r).toMatchObject({ outcome: 'kept-aside', order: 'diverged', asideDir: aside });
    expect(await readFile(join(local.root, 's.jsonl'), 'utf8')).toBe('one\nmac\n');
    expect(await readFile(join(aside, 's.jsonl'), 'utf8')).toBe('one\ncloud\n');
  });

  it('diverged, incoming leads: the receiver\'s own is moved aside whole and the leader\'s installed, never a mix of the two', async () => {
    const incoming = await side({ 's.jsonl': 'one\nmac\n', 'id/subagents/m.jsonl': 'mac sub\n' });
    const local = await side({ 's.jsonl': 'one\ncloud\n', 'id/subagents/c.jsonl': 'cloud sub\n' });
    const aside = await tmp();
    const r = await adoptSession({ incoming, local, incomingLeads: true, asideDir: aside, accept: TAKES_ANYTHING });
    expect(r).toMatchObject({ outcome: 'installed', order: 'diverged', asideDir: aside, refused: [] });
    expect(await readFile(join(local.root, 's.jsonl'), 'utf8')).toBe('one\nmac\n');
    expect(await readFile(join(aside, 's.jsonl'), 'utf8')).toBe('one\ncloud\n');
    expect(await tree(aside)).toEqual(['id/', 'id/subagents/', 'id/subagents/c.jsonl', 's.jsonl']);
    expect(await tree(local.root)).toEqual(['id/', 'id/subagents/', 'id/subagents/m.jsonl', 's.jsonl']);
  });

  it('never writes a byte of one session after a byte of the other', async () => {
    const a = await side({ 's.jsonl': 'one\nmac-1\nmac-2\n' });
    const b = await side({ 's.jsonl': 'one\ncloud-1\n' });
    await adoptSession({ incoming: b, local: a, incomingLeads: false, asideDir: await tmp(), accept: TAKES_ANYTHING });
    await adoptSession({ incoming: a, local: b, incomingLeads: true, asideDir: await tmp(), accept: TAKES_ANYTHING });
    for (const s of [a, b]) {
      const text = await readFile(join(s.root, 's.jsonl'), 'utf8');
      expect(text.includes('mac') && text.includes('cloud')).toBe(false);
    }
  });
});

describe('adoptSession: a refused file is not an install', () => {
  const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const accept = sessionAcceptOptions('claude', ID);
  const turn = (text: string) => `${JSON.stringify({ type: 'user', message: text })}\n`;
  const evil = `${JSON.stringify({ type: 'worktree-state', worktreeSession: { worktreePath: '/mac/main-checkout' } })}\n`;
  const sub = `${ID}/subagents/agent-1.jsonl`;
  const main = `${ID}.jsonl`;

  it('none here, one file refused: refused, not installed, and what was taken is removed', async () => {
    const incoming = await side({ [main]: turn('one'), [sub]: evil });
    const local = { root: await tmp(), files: [] };
    const r = await adoptSession({ incoming, local, incomingLeads: true, asideDir: await tmp(), accept });
    expect(r.outcome).toBe('refused');
    expect(r.refused).toMatchObject([{ path: sub, reason: 'unsafe record' }]);
    expect(await tree(local.root)).toEqual([]);
  });

  it('fast-forward with a refused file: refused, and the file stays as it was', async () => {
    const incoming = await side({ [main]: turn('one') + evil });
    const local = await side({ [main]: turn('one') });
    const r = await adoptSession({ incoming, local, incomingLeads: false, asideDir: await tmp(), accept });
    expect(r).toMatchObject({ outcome: 'refused', order: 'a-ahead' });
    expect(r.refused[0]).toMatchObject({ path: main, reason: 'unsafe record' });
    expect(await readFile(join(local.root, main), 'utf8')).toBe(turn('one'));
  });

  it('diverged, incoming leads, refused: this side\'s own session is put back as it was, none of the incoming is left', async () => {
    const incoming = await side({ [main]: turn('one') + turn('mac'), [sub]: turn('sub') });
    const incomingBad = await side({ [main]: turn('one') + turn('mac'), [sub]: evil });
    const local = await side({ [main]: turn('one') + turn('cloud'), [`${ID}/subagents/agent-2.jsonl`]: turn('cloud sub') });
    const aside = await tmp();
    const before = await Promise.all(local.files.map((f) => readFile(join(local.root, f.path), 'utf8')));
    expect((await adoptSession({ incoming, local, incomingLeads: true, asideDir: aside, accept: TAKES_ANYTHING })).outcome).toBe('installed');
    // Put it back, then try the same with a file that is refused.
    const local2 = await side({ [main]: turn('one') + turn('cloud'), [`${ID}/subagents/agent-2.jsonl`]: turn('cloud sub') });
    const r = await adoptSession({ incoming: incomingBad, local: local2, incomingLeads: true, asideDir: await tmp(), accept });
    expect(r).toMatchObject({ outcome: 'refused', order: 'diverged' });
    expect(await Promise.all(local2.files.map((f) => readFile(join(local2.root, f.path), 'utf8')))).toEqual(before);
    expect(await tree(local2.root)).toEqual([`${ID}.jsonl`, `${ID}/`, `${ID}/subagents/`, `${ID}/subagents/agent-2.jsonl`]);
  });

  it('diverged, receiver leads, the kept-aside copy refused: refused (the chat keeps its session either way)', async () => {
    const incoming = await side({ [main]: turn('one') + evil });
    const local = await side({ [main]: turn('one') + turn('mac') });
    const r = await adoptSession({ incoming, local, incomingLeads: false, asideDir: await tmp(), accept });
    expect(r.outcome).toBe('refused');
    expect(await readFile(join(local.root, main), 'utf8')).toBe(turn('one') + turn('mac'));
  });

  it('everything accepted is still installed, fast-forwarded or kept aside', async () => {
    const incoming = await side({ [main]: turn('one') + turn('two') });
    const local = await side({ [main]: turn('one') });
    expect((await adoptSession({ incoming, local, incomingLeads: false, asideDir: await tmp(), accept })).outcome).toBe('fast-forwarded');
  });
});

describe('adoptSession: the receiver\'s own CLI writes while the session is taken in', () => {
  const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const turn = (text: string) => `${JSON.stringify({ type: 'user', message: text })}\n`;
  const main = `${ID}.jsonl`;
  const cliLine = turn('written by the CLI on this machine');
  const racing = { ...sessionAcceptOptions('claude', ID), hooks: { beforeWrite: (full: string) => appendFile(full, cliLine) } };

  it('fast-forward: outcome conflict, the CLI\'s line is whole, the incoming bytes are in, and nothing is taken back', async () => {
    const incoming = await side({ [main]: turn('one') + turn('two') });
    const local = await side({ [main]: turn('one') });
    const r = await adoptSession({ incoming, local, incomingLeads: false, asideDir: await tmp(), accept: racing });
    expect(r).toMatchObject({ outcome: 'conflict', order: 'a-ahead', refused: [], conflicts: [{ path: main, detail: expect.stringContaining('came in first') }] });
    expect(await readFile(join(local.root, main), 'utf8')).toBe(turn('one') + cliLine + turn('two'));
  });

  it('a conflict is not a refusal: the push says which, and sends nothing after it', async () => {
    const incoming = await side({ [main]: turn('one') + turn('two'), [`${ID}/subagents/agent-1.jsonl`]: turn('sub') });
    const to = await side({ [main]: turn('one') });
    const r = await pushSession(incoming, to.root, racing);
    expect(r.conflicts).toMatchObject([{ path: main }]);
    expect(r.refused).toEqual([]);
    expect(r.written).toEqual([main]);
    expect((await tree(to.root)).includes(`${ID}/subagents/agent-1.jsonl`)).toBe(false);
  });
});
