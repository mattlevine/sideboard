import { appendFile, mkdir, readFile, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { acceptChunk, receiverState } from './accept-chunk.js';
import { sha256, type SessionFile } from './append-only.js';
import { TAKES_ANYTHING, useTmpDirs } from './testing/tmp-dirs.js';
import { planUpload } from './upload-plan.js';

const tmp = useTmpDirs();
const file = (path: string, text: string): SessionFile => ({ path, size: Buffer.byteLength(text) });

describe('planUpload', () => {
  it('sends a whole new file as one chunk at offset 0 with the hash of nothing', async () => {
    const root = await tmp();
    await writeFile(join(root, 's.jsonl'), 'one\ntwo\n');
    const plan = await planUpload(root, {}, [file('s.jsonl', 'one\ntwo\n')]);
    expect(plan.chunks).toHaveLength(1);
    expect(plan.chunks[0]).toMatchObject({ path: 's.jsonl', offset: 0, prefixSha256: sha256(Buffer.alloc(0)) });
    expect(Buffer.from(plan.chunks[0]!.bytes).toString()).toBe('one\ntwo\n');
  });

  it('sends only what is past what the receiver has, with the hash of what came before', async () => {
    const root = await tmp();
    await writeFile(join(root, 's.jsonl'), 'one\ntwo\nthree\n');
    const plan = await planUpload(root, { 's.jsonl': 4 }, [file('s.jsonl', 'one\ntwo\nthree\n')]);
    expect(plan.chunks).toHaveLength(1);
    expect(plan.chunks[0]).toMatchObject({ offset: 4, prefixSha256: sha256(Buffer.from('one\n')) });
    expect(Buffer.from(plan.chunks[0]!.bytes).toString()).toBe('two\nthree\n');
  });

  it('sends nothing for a file the receiver has whole', async () => {
    const root = await tmp();
    await writeFile(join(root, 's.jsonl'), 'one\n');
    expect(await planUpload(root, { 's.jsonl': 4 }, [file('s.jsonl', 'one\n')])).toEqual({ chunks: [], shrunk: [] });
  });

  it('cuts at line ends, each chunk carrying the hash of everything before it', async () => {
    const root = await tmp();
    const text = 'aaaa\nbbbb\ncccc\ndddd\n';
    await writeFile(join(root, 's.jsonl'), text);
    const { chunks } = await planUpload(root, {}, [file('s.jsonl', text)], { chunkBytes: 7 });
    expect(chunks.map((c) => Buffer.from(c.bytes).toString())).toEqual(['aaaa\n', 'bbbb\n', 'cccc\n', 'dddd\n']);
    chunks.forEach((c, i) => expect(c.prefixSha256).toBe(sha256(Buffer.from(text.slice(0, i * 5)))));
  });

  it('a line longer than the chunk size goes whole, and the chunk ends at a line end', async () => {
    const root = await tmp();
    const text = `${'x'.repeat(50)}\nshort\n`;
    await writeFile(join(root, 's.jsonl'), text);
    const { chunks } = await planUpload(root, {}, [file('s.jsonl', text)], { chunkBytes: 8 });
    expect(chunks.map((c) => Buffer.from(c.bytes).toString())).toEqual([text]);
  });

  it('holds back a line still being written', async () => {
    const root = await tmp();
    const text = 'one\ntwo\nthr';
    await writeFile(join(root, 's.jsonl'), text);
    const first = await planUpload(root, {}, [file('s.jsonl', text)]);
    expect(first.chunks.map((c) => Buffer.from(c.bytes).toString())).toEqual(['one\ntwo\n']);
    await appendFile(join(root, 's.jsonl'), 'ee\n');
    const next = await planUpload(root, { 's.jsonl': 8 }, [file('s.jsonl', `${text}ee\n`)]);
    expect(next.chunks.map((c) => Buffer.from(c.bytes).toString())).toEqual(['three\n']);
    expect(await planUpload(root, {}, [file('s.jsonl', 'thr')]).then((p) => p.chunks)).toEqual([]);
  });

  it('sends a file that is not lines whole, even without a final newline', async () => {
    const root = await tmp();
    await mkdir(join(root, 'id/tool-results'), { recursive: true });
    await writeFile(join(root, 'id/tool-results/out.txt'), 'no newline');
    const { chunks } = await planUpload(root, {}, [file('id/tool-results/out.txt', 'no newline')]);
    expect(chunks.map((c) => Buffer.from(c.bytes).toString())).toEqual(['no newline']);
  });

  it('sends an empty file the receiver lacks as an empty chunk, once', async () => {
    const root = await tmp();
    await writeFile(join(root, 'e.jsonl'), '');
    const { chunks } = await planUpload(root, {}, [file('e.jsonl', '')]);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.bytes.length).toBe(0);
    expect((await planUpload(root, { 'e.jsonl': 0 }, [file('e.jsonl', '')])).chunks).toEqual([]);
  });

  it('names a file that is now shorter than the receiver\'s copy, and sends nothing for it', async () => {
    const root = await tmp();
    await writeFile(join(root, 's.jsonl'), 'one\n');
    expect(await planUpload(root, { 's.jsonl': 8 }, [file('s.jsonl', 'one\n')])).toEqual({ chunks: [], shrunk: ['s.jsonl'] });
  });

  it('ends, and reports the file, when it is cut short after it was measured (a line longer than a chunk is read on to its end)', { timeout: 10_000 }, async () => {
    const root = await tmp();
    const text = `${'x'.repeat(5000)}\nshort\n`;
    await writeFile(join(root, 's.jsonl'), text);
    // Half of the long line is left when it is read: it was growing a moment ago and is shorter now.
    const plan = await planUpload(root, {}, [file('s.jsonl', text)], { chunkBytes: 100, hooks: { beforeRead: () => truncate(join(root, 's.jsonl'), 2500) } });
    expect(plan).toEqual({ chunks: [], shrunk: ['s.jsonl'] });
  });

  it('ends, and sends none of the file, when it is emptied after it was measured', { timeout: 10_000 }, async () => {
    const root = await tmp();
    const text = 'one\ntwo\nthree\n';
    await writeFile(join(root, 's.jsonl'), text);
    await writeFile(join(root, 't.jsonl'), 'fine\n');
    const plan = await planUpload(root, {}, [file('s.jsonl', text), file('t.jsonl', 'fine\n')], { hooks: { beforeRead: async (path) => (path === 's.jsonl' ? truncate(join(root, 's.jsonl'), 0) : undefined) } });
    expect(plan.shrunk).toEqual(['s.jsonl']);
    expect(plan.chunks.map((c) => c.path)).toEqual(['t.jsonl']);
  });

  it('a file cut short part way through its chunks sends none of them', { timeout: 10_000 }, async () => {
    const root = await tmp();
    const text = 'aaaa\nbbbb\ncccc\ndddd\n';
    await writeFile(join(root, 's.jsonl'), text);
    await writeFile(join(root, 't.jsonl'), 'fine\n');
    const plan = await planUpload(root, {}, [file('s.jsonl', text), file('t.jsonl', 'fine\n')], { chunkBytes: 5, hooks: { beforeRead: async (path) => (path === 's.jsonl' ? truncate(join(root, 's.jsonl'), 12) : undefined) } });
    expect(plan.shrunk).toEqual(['s.jsonl']);
    expect(plan.chunks.map((c) => c.path)).toEqual(['t.jsonl']);
  });

  it('skips a file that is gone, or is a link', async () => {
    const root = await tmp();
    expect(await planUpload(root, {}, [file('gone.jsonl', 'x')])).toEqual({ chunks: [], shrunk: [] });
  });

  it('round trip: plan, accept, plan again as the file grows, and the receiver ends byte for byte the same', async () => {
    const [from, to] = [await tmp(), await tmp()];
    const lines: string[] = [];
    for (let round = 0; round < 4; round++) {
      for (let i = 0; i < 40; i++) lines.push(JSON.stringify({ round, i, pad: 'x'.repeat(i * 7) }));
      const text = `${lines.join('\n')}\n`;
      await writeFile(join(from, 's.jsonl'), text);
      const files = [file('s.jsonl', text)];
      const plan = await planUpload(from, await receiverState(to, ['s.jsonl']), files, { chunkBytes: 500 });
      for (const chunk of plan.chunks) expect((await acceptChunk(to, chunk, TAKES_ANYTHING)).status).toBe('accepted');
      expect(await readFile(join(to, 's.jsonl'), 'utf8')).toBe(text);
    }
  });
});
