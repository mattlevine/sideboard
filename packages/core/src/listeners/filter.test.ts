import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyListenerFilter, runListenerFilterScript } from './filter.js';

describe('applyListenerFilter', () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function fixture(name: string): string {
    const root = join(tmpdir(), `sb-listen-filter-${name}-${Date.now()}`);
    roots.push(root);
    mkdirSync(root, { recursive: true });
    return root;
  }

  it('keeps all lines when filterPath is missing', async () => {
    await expect(
      applyListenerFilter({ filterPath: null, repoPath: '/repo' }, 'anything'),
    ).resolves.toBe(true);
  });

  it('keeps when the filter exits 0', async () => {
    await expect(
      applyListenerFilter(
        { filterPath: '/f', repoPath: '/repo' },
        'keep-me',
        { runFilter: async () => 0 },
      ),
    ).resolves.toBe(true);
  });

  it('drops when the filter exits non-zero', async () => {
    await expect(
      applyListenerFilter(
        { filterPath: '/f', repoPath: '/repo' },
        'drop-me',
        { runFilter: async () => 2 },
      ),
    ).resolves.toBe(false);
  });

  it('drops when the filter spawn fails', async () => {
    await expect(
      applyListenerFilter(
        { filterPath: '/f', repoPath: '/repo' },
        'boom',
        {
          runFilter: async () => {
            throw new Error('spawn failed');
          },
        },
      ),
    ).resolves.toBe(false);
  });

  it('passes the event line on stdin to a real filter script', async () => {
    const repo = fixture('stdin');
    const filter = join(repo, 'filter');
    writeFileSync(
      filter,
      `#!/bin/sh
read line
case "$line" in
  keep*) exit 0 ;;
  *) exit 1 ;;
esac
`,
      'utf8',
    );
    chmodSync(filter, 0o755);

    expect(await runListenerFilterScript(filter, repo, 'keep-this')).toBe(0);
    expect(await runListenerFilterScript(filter, repo, 'drop-this')).toBe(1);
    await expect(
      applyListenerFilter({ filterPath: filter, repoPath: repo }, 'keep-ok'),
    ).resolves.toBe(true);
    await expect(
      applyListenerFilter({ filterPath: filter, repoPath: repo }, 'nope'),
    ).resolves.toBe(false);
  });
});
