import { appendFile, mkdir, readFile, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { acceptChunk, receiverState } from './accept-chunk.js';
import { MAX_CHUNK_BYTES, sha256 } from './append-only.js';
import { chunkOf, TAKES_ANYTHING, tree, useTmpDirs } from './testing/tmp-dirs.js';

const tmp = useTmpDirs();
const accept = (root: string, chunk: Parameters<typeof acceptChunk>[1], opts = TAKES_ANYTHING) => acceptChunk(root, chunk, opts);

describe('acceptChunk: only an append is taken', () => {
  it('creates a file from its first chunk, then appends the next', async () => {
    const root = await tmp();
    expect(await accept(root, chunkOf('s.jsonl', '', 'one\n'))).toEqual({ status: 'accepted', size: 4 });
    expect(await accept(root, chunkOf('s.jsonl', 'one\n', 'two\n'))).toEqual({ status: 'accepted', size: 8 });
    expect(await readFile(join(root, 's.jsonl'), 'utf8')).toBe('one\ntwo\n');
  });

  it('makes the folders on the way, and leaves no half-written file beside it', async () => {
    const root = await tmp();
    await accept(root, chunkOf('id/subagents/agent-1.jsonl', '', 'x\n'));
    expect(await tree(root)).toEqual(['id/', 'id/subagents/', 'id/subagents/agent-1.jsonl']);
  });

  it('answers a retry of a chunk it already has with duplicate, and writes nothing', async () => {
    const root = await tmp();
    await accept(root, chunkOf('s.jsonl', '', 'one\n'));
    await accept(root, chunkOf('s.jsonl', 'one\n', 'two\n'));
    const file = join(root, 's.jsonl');
    await utimes(file, new Date(1000), new Date(1000));
    expect(await accept(root, chunkOf('s.jsonl', 'one\n', 'two\n'))).toEqual({ status: 'duplicate', size: 8 });
    expect(await accept(root, chunkOf('s.jsonl', '', 'one\n'))).toEqual({ status: 'duplicate', size: 8 });
    expect((await stat(file)).mtimeMs).toBe(1000);
    expect(await readFile(file, 'utf8')).toBe('one\ntwo\n');
  });

  it('refuses a chunk whose earlier bytes are not what it holds, and writes nothing', async () => {
    const root = await tmp();
    await accept(root, chunkOf('s.jsonl', '', 'one\ntwo\n'));
    // The sender says the file began "ONE", not "one": its history was rewritten.
    const forged = chunkOf('s.jsonl', 'ONE\ntwo\n', 'three\n');
    expect(await accept(root, forged)).toMatchObject({ status: 'refused', reason: 'changed prefix' });
    expect(await readFile(join(root, 's.jsonl'), 'utf8')).toBe('one\ntwo\n');
  });

  it('refuses bytes that overlap what it holds and differ, even when the prefix hash matches', async () => {
    const root = await tmp();
    await accept(root, chunkOf('s.jsonl', '', 'one\ntwo\n'));
    const rewritten = chunkOf('s.jsonl', 'one\n', 'TWO\nthree\n');
    expect(await accept(root, rewritten)).toMatchObject({ status: 'refused', reason: 'changed prefix' });
    expect(await readFile(join(root, 's.jsonl'), 'utf8')).toBe('one\ntwo\n');
  });

  it('offset 0 on a file that exists and differs is refused; one that is a start of it is a duplicate', async () => {
    const root = await tmp();
    await accept(root, chunkOf('s.jsonl', '', 'one\ntwo\n'));
    expect(await accept(root, chunkOf('s.jsonl', '', 'other\n'))).toMatchObject({ status: 'refused', reason: 'changed prefix' });
    expect(await accept(root, chunkOf('s.jsonl', '', 'one\n'))).toMatchObject({ status: 'duplicate' });
    expect(await readFile(join(root, 's.jsonl'), 'utf8')).toBe('one\ntwo\n');
  });

  it('refuses a chunk that leaves a gap: the file is missing or shorter than the offset', async () => {
    const root = await tmp();
    expect(await accept(root, chunkOf('s.jsonl', 'one\n', 'two\n'))).toMatchObject({ status: 'refused', reason: 'gap' });
    expect(await tree(root)).toEqual([]);
    await accept(root, chunkOf('s.jsonl', '', 'one\n'));
    expect(await accept(root, chunkOf('s.jsonl', 'one\ntwo\n', 'three\n'))).toMatchObject({ status: 'refused', reason: 'gap' });
    expect(await readFile(join(root, 's.jsonl'), 'utf8')).toBe('one\n');
  });

  it('a new file must start at its beginning: a prefix hash for earlier bytes it does not have is refused', async () => {
    const root = await tmp();
    const bad = { ...chunkOf('s.jsonl', '', 'one\n'), prefixSha256: sha256(Buffer.from('x')) };
    expect(await accept(root, bad)).toMatchObject({ status: 'refused', reason: 'changed prefix' });
    expect(await tree(root)).toEqual([]);
  });

  it('finishes a file a crash cut short: the same chunk again appends only what is missing', async () => {
    const root = await tmp();
    await accept(root, chunkOf('s.jsonl', '', 'one\n'));
    await writeFile(join(root, 's.jsonl'), 'one\ntw'); // the append of "two\n" got as far as "tw"
    expect(await accept(root, chunkOf('s.jsonl', 'one\n', 'two\n'))).toEqual({ status: 'accepted', size: 8 });
    expect(await readFile(join(root, 's.jsonl'), 'utf8')).toBe('one\ntwo\n');
  });

  it('does not finish a cut-short file whose tail is not the start of the chunk', async () => {
    const root = await tmp();
    await writeFile(join(root, 's.jsonl'), 'one\nxx');
    expect(await accept(root, chunkOf('s.jsonl', 'one\n', 'two\n'))).toMatchObject({ status: 'refused', reason: 'changed prefix' });
    expect(await readFile(join(root, 's.jsonl'), 'utf8')).toBe('one\nxx');
  });

  it('takes an empty file, and an empty chunk for a file it has is a duplicate', async () => {
    const root = await tmp();
    expect(await accept(root, chunkOf('empty.jsonl', '', ''))).toEqual({ status: 'accepted', size: 0 });
    expect((await stat(join(root, 'empty.jsonl'))).size).toBe(0);
    expect(await accept(root, chunkOf('empty.jsonl', '', ''))).toEqual({ status: 'duplicate', size: 0 });
    await accept(root, chunkOf('full.jsonl', '', 'a\n'));
    expect(await accept(root, chunkOf('full.jsonl', 'a\n', ''))).toEqual({ status: 'duplicate', size: 2 });
  });

  it('two identical chunks at once: one is accepted, the other a duplicate, and the file has the bytes once', async () => {
    const root = await tmp();
    const results = await Promise.all(Array.from({ length: 6 }, () => accept(root, chunkOf('s.jsonl', '', 'one\ntwo\n'))));
    expect(results.filter((r) => r.status === 'accepted')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'duplicate')).toHaveLength(5);
    expect(await readFile(join(root, 's.jsonl'), 'utf8')).toBe('one\ntwo\n');
    const later = await Promise.all(Array.from({ length: 4 }, () => accept(root, chunkOf('s.jsonl', 'one\ntwo\n', 'three\n'))));
    expect(later.filter((r) => r.status === 'accepted')).toHaveLength(1);
    expect(await readFile(join(root, 's.jsonl'), 'utf8')).toBe('one\ntwo\nthree\n');
  });

  it('two different chunks for one offset at once: the second is refused, not interleaved', async () => {
    const root = await tmp();
    await accept(root, chunkOf('s.jsonl', '', 'one\n'));
    const [a, b] = await Promise.all([
      accept(root, chunkOf('s.jsonl', 'one\n', 'AAAA\n')),
      accept(root, chunkOf('s.jsonl', 'one\n', 'BBBB\n')),
    ]);
    expect([a.status, b.status].sort()).toEqual(['accepted', 'refused']);
    expect(['one\nAAAA\n', 'one\nBBBB\n']).toContain(await readFile(join(root, 's.jsonl'), 'utf8'));
  });
});

describe('acceptChunk: never over a line the local CLI wrote', () => {
  const local = 'LOCAL: a line the CLI on this machine wrote\n';

  it('the local CLI appends between the check and the open: refused, and its line is whole', async () => {
    const root = await tmp();
    await accept(root, chunkOf('s.jsonl', '', 'one\n'));
    const r = await acceptChunk(root, chunkOf('s.jsonl', 'one\n', 'two\n'), TAKES_ANYTHING, { beforeOpen: (full) => appendFile(full, local) });
    expect(r).toMatchObject({ status: 'refused', reason: 'file changed' });
    expect(await readFile(join(root, 's.jsonl'), 'utf8')).toBe(`one\n${local}`);
  });

  it('the local CLI appends after the size was read, before the write: the write cannot land on its line, and says so', async () => {
    const root = await tmp();
    await accept(root, chunkOf('s.jsonl', '', 'one\n'));
    const r = await acceptChunk(root, chunkOf('s.jsonl', 'one\n', 'two\n'), TAKES_ANYTHING, { beforeWrite: (full) => appendFile(full, local) });
    expect(r).toMatchObject({ status: 'refused', reason: 'file changed' });
    const text = await readFile(join(root, 's.jsonl'), 'utf8');
    // Written without a position, so the chunk went after the CLI's line, not over it.
    expect(text).toBe(`one\n${local}two\n`);
  });

  it('a long chunk and a long local line: neither is cut or overwritten', async () => {
    const root = await tmp();
    await accept(root, chunkOf('s.jsonl', '', 'one\n'));
    const longLocal = `${'L'.repeat(300_000)}\n`;
    const longChunk = `${'C'.repeat(500_000)}\n`;
    const r = await acceptChunk(root, chunkOf('s.jsonl', 'one\n', longChunk), TAKES_ANYTHING, { beforeWrite: (full) => appendFile(full, longLocal) });
    expect(r).toMatchObject({ reason: 'file changed' });
    const text = await readFile(join(root, 's.jsonl'), 'utf8');
    expect(text.startsWith(`one\n${longLocal}`)).toBe(true);
    expect(text).toBe(`one\n${longLocal}${longChunk}`);
  });

  it('with no one else writing, the same hooks change nothing', async () => {
    const root = await tmp();
    await accept(root, chunkOf('s.jsonl', '', 'one\n'));
    const seen: string[] = [];
    const r = await acceptChunk(root, chunkOf('s.jsonl', 'one\n', 'two\n'), TAKES_ANYTHING, { beforeOpen: async () => void seen.push('open'), beforeWrite: async () => void seen.push('write') });
    expect(r).toEqual({ status: 'accepted', size: 8 });
    expect(seen).toEqual(['open', 'write']);
  });

  it('asks the options for a verdict first, and a refusal there writes nothing', async () => {
    const root = await tmp();
    const r = await acceptChunk(root, chunkOf('s.jsonl', '', 'one\n'), { allow: () => true, check: async () => ({ reason: 'unsafe record', detail: 'no' }) });
    expect(r).toEqual({ status: 'refused', reason: 'unsafe record', detail: 'no' });
    expect(await tree(root)).toEqual([]);
  });
});

describe('acceptChunk: where it will write', () => {
  const bad = ['../escape.jsonl', 'a/../../escape.jsonl', '/abs/path.jsonl', 'a//b.jsonl', 'a/./b.jsonl', 'C:\\x.jsonl', 'a\\b.jsonl', 'a\0b', '', '.', '..', 'a/'];

  it.each(bad)('refuses the path %j and writes nothing', async (path) => {
    const root = await tmp();
    const outside = await tmp();
    expect(await accept(root, chunkOf(path, '', 'x'))).toMatchObject({ status: 'refused', reason: 'bad path' });
    expect(await tree(root)).toEqual([]);
    expect(await tree(outside)).toEqual([]);
  });

  it('refuses a path through a symlinked folder, and writes nothing where it points', async () => {
    const root = await tmp();
    const outside = await tmp();
    await symlink(outside, join(root, 'link'));
    expect(await accept(root, chunkOf('link/s.jsonl', '', 'x'))).toMatchObject({ status: 'refused', reason: 'symlink' });
    expect(await tree(outside)).toEqual([]);
  });

  it('refuses a symlinked file, and leaves what it points at alone', async () => {
    const root = await tmp();
    const outside = await tmp();
    await writeFile(join(outside, 'target'), 'precious');
    await symlink(join(outside, 'target'), join(root, 's.jsonl'));
    expect(await accept(root, chunkOf('s.jsonl', 'precious', ' more'))).toMatchObject({ status: 'refused', reason: 'symlink' });
    expect(await accept(root, chunkOf('s.jsonl', '', 'x'))).toMatchObject({ status: 'refused', reason: 'symlink' });
    expect(await readFile(join(outside, 'target'), 'utf8')).toBe('precious');
  });

  it('refuses a folder where a file is meant to be, and a file where a folder is', async () => {
    const root = await tmp();
    await mkdir(join(root, 'dir'));
    await writeFile(join(root, 'file'), 'x');
    expect(await accept(root, chunkOf('dir', '', 'x'))).toMatchObject({ status: 'refused', reason: 'bad path' });
    expect(await accept(root, chunkOf('file/inside', '', 'x'))).toMatchObject({ status: 'refused', reason: 'bad path' });
  });

  it('takes a root that is itself reached through a link (the receiver chose it)', async () => {
    const real = await tmp();
    const holder = await tmp();
    await symlink(real, join(holder, 'root'));
    expect(await accept(join(holder, 'root'), chunkOf('s.jsonl', '', 'x'))).toMatchObject({ status: 'accepted' });
    expect(await readFile(join(real, 's.jsonl'), 'utf8')).toBe('x');
  });

  it('writes only paths `allow` names', async () => {
    const root = await tmp();
    const allow = (p: string) => p.endsWith('.jsonl');
    expect(await accept(root, chunkOf('settings.local.json', '', '{}'), { ...TAKES_ANYTHING, allow })).toMatchObject({ status: 'refused', reason: 'bad path' });
    expect(await accept(root, chunkOf('s.jsonl', '', '{}\n'), { ...TAKES_ANYTHING, allow })).toMatchObject({ status: 'accepted' });
    expect(await tree(root)).toEqual(['s.jsonl']);
  });

  it('refuses a malformed chunk, and one over the size cap', async () => {
    const root = await tmp();
    const good = chunkOf('s.jsonl', '', 'x');
    expect(await accept(root, { ...good, offset: -1 })).toMatchObject({ reason: 'bad chunk' });
    expect(await accept(root, { ...good, offset: 1.5 })).toMatchObject({ reason: 'bad chunk' });
    expect(await accept(root, { ...good, prefixSha256: 'nope' })).toMatchObject({ reason: 'bad chunk' });
    expect(await accept(root, { ...good, bytes: 'x' as unknown as Uint8Array })).toMatchObject({ reason: 'bad chunk' });
    expect(await accept(root, { ...good, bytes: new Uint8Array(MAX_CHUNK_BYTES + 1) })).toMatchObject({ reason: 'too large' });
    expect(await tree(root)).toEqual([]);
  });
});

describe('receiverState', () => {
  it('reports the size of each file it holds, and leaves out the others, links and folders', async () => {
    const root = await tmp();
    await accept(root, chunkOf('a/s.jsonl', '', 'one\n'));
    await symlink(join(root, 'a/s.jsonl'), join(root, 'link.jsonl'));
    expect(await receiverState(root, ['a/s.jsonl', 'missing.jsonl', 'link.jsonl', 'a', '../x'])).toEqual({ 'a/s.jsonl': 4 });
  });
});
