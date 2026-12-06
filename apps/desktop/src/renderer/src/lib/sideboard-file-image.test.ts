import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearWorktreeImageDataUrlCache,
  loadWorktreeImageDataUrl,
  sideboardFileImagePath,
  worktreeImagePath,
} from './sideboard-file-image';

describe('sideboardFileImagePath', () => {
  it('returns the relative path for image deep links', () => {
    expect(sideboardFileImagePath('sideboard://file/.context/cli/shot.png')).toBe(
      '.context/cli/shot.png',
    );
    expect(sideboardFileImagePath('sideboard://file/docs/a%20b.webp#L1')).toBe('docs/a b.webp');
  });

  it('rejects non-images and unsafe paths', () => {
    expect(sideboardFileImagePath('sideboard://file/apps/a.ts')).toBeNull();
    expect(sideboardFileImagePath('https://example.com/a.png')).toBeNull();
    expect(sideboardFileImagePath('sideboard://file/../etc/passwd.png')).toBeNull();
  });
});

describe('worktreeImagePath', () => {
  const wt = '/Users/me/ws/repo';

  it('accepts sideboard links, relative paths, and absolute paths inside the worktree', () => {
    expect(worktreeImagePath('sideboard://file/a/b.png', wt)).toBe('a/b.png');
    expect(worktreeImagePath('shots/a%20b.png', wt)).toBe('shots/a b.png');
    expect(worktreeImagePath('./shot.jpg?x=1', wt)).toBe('shot.jpg');
    expect(worktreeImagePath(`${wt}/.context/cli/shot.png`, wt)).toBe('.context/cli/shot.png');
    expect(worktreeImagePath(`${wt}/x.png`, `${wt}/`)).toBe('x.png');
  });

  it('rejects URLs, paths outside the worktree, escapes, and non-images', () => {
    expect(worktreeImagePath('https://example.com/a.png', wt)).toBeNull();
    expect(worktreeImagePath('data:image/png;base64,AAAA', wt)).toBeNull();
    expect(worktreeImagePath('file:///Users/me/ws/repo/a.png', wt)).toBeNull();
    expect(worktreeImagePath('/Users/me/ws/repo-other/a.png', wt)).toBeNull();
    expect(worktreeImagePath('/tmp/a.png', wt)).toBeNull();
    expect(worktreeImagePath(`${wt}/a.png`)).toBeNull();
    expect(worktreeImagePath('~/a.png', wt)).toBeNull();
    expect(worktreeImagePath('a/../../b.png', wt)).toBeNull();
    expect(worktreeImagePath('src/App.tsx', wt)).toBeNull();
  });
});

describe('loadWorktreeImageDataUrl', () => {
  afterEach(() => {
    clearWorktreeImageDataUrlCache();
    vi.unstubAllGlobals();
  });

  it('builds a data URL from a base64 worktree read', async () => {
    const readFile = vi.fn(async () => ({
      content: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'),
      truncated: false,
      binary: true,
      encoding: 'base64' as const,
    }));
    vi.stubGlobal('window', { sideboard: { readFile } });

    const url = await loadWorktreeImageDataUrl('thread-1', '.context/cli/shot.png');
    expect(url).toBe(
      `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64')}`,
    );
    expect(readFile).toHaveBeenCalledWith('thread-1', '.context/cli/shot.png');

    // Cached — second call does not re-read.
    await loadWorktreeImageDataUrl('thread-1', '.context/cli/shot.png');
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it('returns null when the file is missing or not base64', async () => {
    const readFile = vi
      .fn()
      .mockRejectedValueOnce(new Error('missing'))
      .mockResolvedValueOnce({
        content: 'hello',
        truncated: false,
        binary: false,
        encoding: 'utf8' as const,
      });
    vi.stubGlobal('window', { sideboard: { readFile } });

    expect(await loadWorktreeImageDataUrl('t', 'missing.png')).toBeNull();
    clearWorktreeImageDataUrlCache();
    expect(await loadWorktreeImageDataUrl('t', 'notes.svg')).toBeNull();
  });

  it('retries a miss: the agent may write the image after naming it', async () => {
    const readFile = vi
      .fn()
      .mockRejectedValueOnce(new Error('missing'))
      .mockResolvedValueOnce({ content: 'AAAA', truncated: false, binary: true, encoding: 'base64' as const });
    vi.stubGlobal('window', { sideboard: { readFile } });

    expect(await loadWorktreeImageDataUrl('t', 'later.png')).toBeNull();
    expect(await loadWorktreeImageDataUrl('t', 'later.png')).toBe('data:image/png;base64,AAAA');
  });

  it('keeps only the most recent data URLs', async () => {
    const readFile = vi
      .fn()
      .mockResolvedValue({ content: 'AAAA', truncated: false, binary: true, encoding: 'base64' as const });
    vi.stubGlobal('window', { sideboard: { readFile } });

    for (let i = 0; i < 49; i++) await loadWorktreeImageDataUrl('t', `s${i}.png`);
    expect(readFile).toHaveBeenCalledTimes(49);
    await loadWorktreeImageDataUrl('t', 's48.png');
    expect(readFile).toHaveBeenCalledTimes(49);
    await loadWorktreeImageDataUrl('t', 's0.png');
    expect(readFile).toHaveBeenCalledTimes(50);
  });
});
