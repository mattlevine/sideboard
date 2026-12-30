import { afterEach, describe, expect, it, vi } from 'vitest';
import { openWorktreePathLink } from './reveal-worktree-path';

describe('openWorktreePathLink', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('passes citation line ranges to onOpenFile', async () => {
    const onOpenFile = vi.fn();
    vi.stubGlobal('window', {
      sideboard: {
        statPath: vi.fn(async () => 'file'),
      },
    });
    await openWorktreePathLink({
      link: { path: 'apps/desktop/src/App.tsx', startLine: 12, endLine: 15 },
      threadId: 't1',
      worktreePath: '/tmp/wt',
      onOpenFile,
    });
    expect(onOpenFile).toHaveBeenCalledWith('apps/desktop/src/App.tsx', {
      startLine: 12,
      endLine: 15,
    });
  });

  it('opens a file without a range when the link has none', async () => {
    const onOpenFile = vi.fn();
    vi.stubGlobal('window', {
      sideboard: {
        statPath: vi.fn(async () => 'file'),
      },
    });
    await openWorktreePathLink({
      link: { path: 'README.md' },
      threadId: 't1',
      worktreePath: '/tmp/wt',
      onOpenFile,
    });
    expect(onOpenFile).toHaveBeenCalledWith('README.md', undefined);
  });

  it('opens an absolute path inside the worktree written without its slash', async () => {
    const onOpenFile = vi.fn();
    const statPath = vi.fn(async (_id: string, path: string) =>
      path === 'src/a.ts' ? 'file' : 'missing',
    );
    vi.stubGlobal('window', { sideboard: { statPath } });
    await openWorktreePathLink({
      link: { path: 'Users/alex/wt/src/a.ts', orAbsolute: true },
      threadId: 't1',
      worktreePath: '/Users/alex/wt',
      onOpenFile,
    });
    expect(onOpenFile).toHaveBeenCalledWith('src/a.ts', undefined);
  });

  it('never looks outside the folder for a path that is not a deep link', async () => {
    const onOpenFile = vi.fn();
    const statOutsideFile = vi.fn();
    vi.stubGlobal('window', { sideboard: { statPath: vi.fn(async () => 'missing'), statOutsideFile } });
    await openWorktreePathLink({
      link: { path: 'etc/hosts' },
      threadId: 't1',
      worktreePath: '/tmp/wt',
      onOpenFile,
    });
    expect(statOutsideFile).not.toHaveBeenCalled();
    expect(onOpenFile).toHaveBeenCalledWith('etc/hosts', undefined);
  });

  it('reveals a folder in the file tree, or opens the viewer where there is no tree', async () => {
    vi.stubGlobal('window', { sideboard: { statPath: vi.fn(async () => 'dir') } });
    const onOpenFile = vi.fn();
    const onRevealDirectory = vi.fn();
    const link = { path: 'docs' };
    await openWorktreePathLink({ link, threadId: 't1', onOpenFile, onRevealDirectory });
    expect(onRevealDirectory).toHaveBeenCalledWith('docs');
    expect(onOpenFile).not.toHaveBeenCalled();
    await openWorktreePathLink({ link, threadId: 't1', onOpenFile });
    expect(onOpenFile).toHaveBeenCalledWith('docs', undefined);
  });
});
