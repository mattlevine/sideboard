import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearWorktreeImageDataUrlCache,
  loadWorktreeImageDataUrl,
  sideboardFileImagePath,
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
});
