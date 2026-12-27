import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fastForwards, PACK_LIMITS, packCommits, walkBudget } from './push-pack.js';
import { takeoverPush } from './takeover.js';

/**
 * Proving a fast-forward from a push's own pack (docs/system/self-hosted-cloud.md
 * §25.3), against packs made by real git as `git push` makes them.
 */

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function repo(format = 'sha1') {
  const dir = mkdtempSync(join(tmpdir(), 'push-pack-'));
  dirs.push(dir);
  const run = (args: string[], input?: string | Buffer, cwd = dir) => execFileSync('git', args, { cwd, env, input, maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
  const git = (...args: string[]) => run(args).toString().trim();
  git('init', '-q', '-b', 'main', `--object-format=${format}`);
  const commit = (name: string, content = name, message = name) => {
    writeFileSync(join(dir, name), content);
    git('add', '.');
    run(['commit', '-q', '-F', '-'], message);
    return git('rev-parse', 'HEAD');
  };
  /** What `git push` sends for `tips`, when the other side has `haves`. */
  const pack = (tips: string[], haves: string[], flags: string[] = ['--delta-base-offset']) => run(['pack-objects', '--revs', '--thin', '--stdout', '-q', ...flags], [...tips, ...haves.map((h) => `^${h}`), ''].join('\n'));
  /** GitHub, which has `has` and their ancestors. */
  const github = (has: string[]) =>
    vi.fn(async (base: string, head: string) => {
      const known = new Set(run(['rev-list', ...has]).toString().split('\n'));
      if (!known.has(head)) return false;
      try {
        git('merge-base', '--is-ancestor', base, head);
        return true;
      } catch {
        return false;
      }
    });
  const forward = async (old: string, tip: string, bytes: Buffer, onGithub = github([old])) => fastForwards(old, tip, await packCommits(bytes, old.length), onGithub);
  return { dir, git, run, commit, pack, github, forward };
}

describe('a push’s pack shows whether a branch only moves forward', () => {
  it('a normal push of several commits, from the pack alone', async () => {
    const r = repo();
    const old = r.commit('a');
    r.commit('b');
    r.commit('c');
    const tip = r.commit('d');
    const onGithub = r.github([old]);
    expect(await r.forward(old, tip, r.pack([tip], [old]), onGithub)).toBe(true);
    expect(onGithub).not.toHaveBeenCalled();
    // The same commits do not make the old one come after them.
    expect(await r.forward(tip, old, r.pack([old], [tip]), r.github([tip]))).toBe(false);
  });

  it('a merge of another branch, through either parent', async () => {
    const r = repo();
    r.commit('a');
    r.git('checkout', '-qb', 'feature');
    const old = r.commit('b');
    r.git('checkout', '-q', 'main');
    const other = r.commit('c');
    r.git('checkout', '-q', 'feature');
    r.git('merge', '-q', '--no-ff', '-m', 'merge main', 'main');
    const tip = r.git('rev-parse', 'HEAD');
    const onGithub = r.github([old, other]);
    expect(await r.forward(old, tip, r.pack([tip], [old, other]), onGithub)).toBe(true);
    expect(onGithub).not.toHaveBeenCalled();
    // The other side of the merge: `main`'s old tip is also behind it.
    expect(await r.forward(other, tip, r.pack([tip], [old, other]), r.github([old, other]))).toBe(true);
  });

  it('refuses a rewritten branch and an amended commit', async () => {
    const r = repo();
    const base = r.commit('a');
    r.git('checkout', '-qb', 'feature');
    const old = r.commit('b');
    r.git('reset', '-q', '--hard', base);
    const rewritten = r.commit('c');
    expect(await r.forward(old, rewritten, r.pack([rewritten], [old]))).toBe(false);
    r.git('reset', '-q', '--hard', old);
    r.run(['commit', '-q', '--amend', '-m', 'again']);
    const amended = r.git('rev-parse', 'HEAD');
    expect(await r.forward(old, amended, r.pack([amended], [old]))).toBe(false);
    // Back to an older commit: nothing to send, and GitHub says it is behind.
    expect(await r.forward(old, base, r.pack([base], [old]), r.github([old]))).toBe(false);
    // Nor can a merge that leaves the old commit out.
    r.git('checkout', '-qb', 'x', base);
    const x = r.commit('x');
    r.git('checkout', '-qb', 'y', base);
    r.commit('y');
    r.git('merge', '-q', '--no-ff', '-m', 'm', 'x');
    const merge = r.git('rev-parse', 'HEAD');
    expect(await r.forward(old, merge, r.pack([merge], [old, base]), r.github([old, x]))).toBe(false);
  });

  it.each([
    ['offsets (ofs-delta)', ['--delta-base-offset']],
    ['ids (ref-delta)', [] as string[]],
  ])('a thin pack whose commits, files and trees are deltas by %s', async (_name, flags) => {
    const r = repo();
    const lines = Array.from({ length: 400 }, (_, i) => `line ${i} of a file that changes a little`).join('\n');
    const message = `A long message, so that one commit is stored as a delta of another.\n\n${lines}`;
    const old = r.commit('f', lines, message);
    for (let i = 0; i < 6; i++) r.commit('f', `${lines}\nmore ${i}`, `${message}\n${i}`);
    const tip = r.git('rev-parse', 'HEAD');
    const bytes = r.pack([tip], [old], [...flags, '--window=50']);
    // The test means nothing unless git really deltified commits, and left a file a delta of one GitHub has.
    const check = repo();
    check.run(['fetch', '-q', r.dir, 'main']);
    check.run(['index-pack', '--stdin', '--fix-thin', '--keep'], bytes);
    const stats = check.run(['count-objects', '-v']).toString();
    expect(stats).toContain('packs: ');
    const indexed = execFileSync('sh', ['-c', 'ls -t .git/objects/pack/*.keep | head -1'], { cwd: check.dir }).toString().trim().replace(/keep$/, 'idx');
    const deltas = check.git('verify-pack', '-v', indexed).split('\n').filter((l) => / commit /.test(l) && l.split(/\s+/).length === 7);
    expect(deltas.length).toBeGreaterThan(0);

    const commits = await packCommits(bytes, 40);
    expect(commits.size).toBe(6);
    expect(await fastForwards(old, tip, commits, r.github([old]))).toBe(true);
  });

  it('asks GitHub only for what it already has, and takes no for an answer', async () => {
    const r = repo();
    const old = r.commit('a');
    const tip = r.commit('b');
    // Both are already on GitHub (another branch holds the tip): the pack is empty.
    const onGithub = r.github([tip]);
    expect(await r.forward(old, tip, r.pack([tip], [tip]), onGithub)).toBe(true);
    expect(onGithub).toHaveBeenCalledWith(old, tip);
    // GitHub cannot say, or there is no pack at all: refused.
    expect(await fastForwards(old, tip, new Map(), async () => false)).toBe(false);
    expect((await packCommits(Buffer.alloc(0), 40)).size).toBe(0);
  });

  it('reads a commit’s parents as git does: only the lines straight after the tree', async () => {
    const r = repo();
    const old = r.commit('a');
    const tree = r.git('rev-parse', `${old}^{tree}`);
    const forged = `tree ${tree}\nauthor t <t@example.com> 1 +0000\ncommitter t <t@example.com> 1 +0000\nparent ${old}\n\nparent ${old}\n`;
    const id = r.run(['hash-object', '-t', 'commit', '-w', '--stdin', '--literally'], forged).toString().trim();
    const bytes = r.run(['pack-objects', '--stdout', '-q'], `${id}\n`);
    const commits = await packCommits(bytes, 40);
    expect(commits.get(id)).toEqual([]);
    expect(await fastForwards(old, id, commits, async () => false)).toBe(false);
  });

  it('reads a SHA-256 repository’s pack', async () => {
    const r = repo('sha256');
    const old = r.commit('a');
    const tip = r.commit('b');
    expect(old).toHaveLength(64);
    expect(await r.forward(old, tip, r.pack([tip], [old]))).toBe(true);
  });

  it('refuses a pack that is broken or past a limit', async () => {
    const r = repo();
    const old = r.commit('a');
    const tip = r.commit('b', 'x'.repeat(100_000));
    const bytes = r.pack([tip], [old]);
    await expect(packCommits(Buffer.from('not a pack at all, just bytes here'), 40)).rejects.toThrow('not a pack');
    await expect(packCommits(bytes.subarray(0, bytes.length - 40), 40)).rejects.toThrow();
    await expect(packCommits(Buffer.concat([bytes.subarray(0, -20), Buffer.from('extra'), bytes.subarray(-20)]), 40)).rejects.toThrow('left over');
    await expect(packCommits(bytes, 40, { ...PACK_LIMITS, objects: 1 })).rejects.toThrow('too many objects');
    await expect(packCommits(bytes, 40, { ...PACK_LIMITS, objectBytes: 1000 })).rejects.toThrow('too large');
    await expect(packCommits(bytes, 40, { ...PACK_LIMITS, inflatedBytes: 50_000 })).rejects.toThrow('too much');
    // A commit past its limit is not read, so nothing is proved by it.
    expect((await packCommits(bytes, 40, { ...PACK_LIMITS, commitBytes: 10 })).size).toBe(0);
  });

  it('stops after a bounded walk and a bounded number of questions', async () => {
    const r = repo();
    const old = r.commit('a');
    r.commit('b');
    const tip = r.commit('c');
    const commits = await packCommits(r.pack([tip], [old]), 40);
    expect(await fastForwards(old, tip, commits, async () => false, { commits: 1, asks: 20 })).toBe(false);
    const onGithub = vi.fn(async () => false);
    const octopus = new Map([['tip', Array.from({ length: 50 }, (_, i) => `p${i}`)]]);
    expect(await fastForwards(old, 'tip', octopus, onGithub, walkBudget())).toBe(false);
    expect(onGithub).toHaveBeenCalledTimes(20);
  });
});

describe('what a taken-over workspace’s push may do', () => {
  const zero = '0'.repeat(40);
  const a = 'a'.repeat(40);
  const b = 'b'.repeat(40);
  const stream = (...chunks: Buffer[]) =>
    (async function* () {
      yield* chunks;
    })();
  const check = (updates: { old: string; new: string; ref: string }[], more: Partial<Parameters<typeof takeoverPush>[0]> = {}) => takeoverPush({ updates, capabilities: [], stream: stream(), isAncestor: async () => true, ...more });

  it('refuses deletes and push options, and reads nothing for new branches', async () => {
    expect(await check([{ old: a, new: zero, ref: 'refs/heads/x' }])).toMatchObject({ reason: expect.stringContaining('deleting refs/heads/x') });
    expect(await check([{ old: zero, new: a, ref: 'refs/heads/x' }], { capabilities: ['push-options'] })).toMatchObject({ reason: expect.stringContaining('push options') });
    const never = { [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error('read')) }) };
    expect(await check([{ old: zero, new: a, ref: 'refs/heads/x' }], { stream: never })).toEqual({});
  });

  it('refuses a push too large to check, after taking it all, and one whose pack cannot be read', async () => {
    let taken = 0;
    const long = (async function* () {
      for (let i = 0; i < 4; i++) {
        taken++;
        yield Buffer.alloc(1024 * 1024);
      }
    })();
    expect(await check([{ old: a, new: b, ref: 'refs/heads/x' }], { stream: long, max: 2 * 1024 * 1024 })).toMatchObject({ reason: expect.stringContaining('over 2 MB') });
    expect(taken).toBe(4);
    expect(await check([{ old: a, new: b, ref: 'refs/heads/x' }], { stream: stream(Buffer.from('0000PACKgarbage and more of it, to the end')) })).toMatchObject({ reason: expect.stringContaining('could not be read') });
  });
});
