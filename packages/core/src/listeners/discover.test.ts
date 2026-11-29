import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { discoverRepoListeners, listenerKey, LISTENERS_DIR, LISTENER_RUN } from './discover.js';

describe('discoverRepoListeners', () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function fixture(name: string): string {
    const root = join(tmpdir(), `sb-listen-disc-${name}-${Date.now()}`);
    roots.push(root);
    mkdirSync(root, { recursive: true });
    return root;
  }

  it('finds run scripts under .sideboard/listeners/<id>/', () => {
    const repo = fixture('repo');
    const dir = join(repo, LISTENERS_DIR, 'mail-watch');
    mkdirSync(dir, { recursive: true });
    const script = join(dir, LISTENER_RUN);
    writeFileSync(script, '#!/bin/sh\necho hi\n', 'utf8');
    chmodSync(script, 0o755);

    const found = discoverRepoListeners([{ path: repo, name: 'Acme' }]);
    expect(found).toEqual([
      {
        id: 'mail-watch',
        repoPath: repo,
        workspaceName: 'Acme',
        scriptPath: script,
      },
    ]);
    expect(listenerKey(repo, 'mail-watch')).toBe(`${repo}#mail-watch`);
  });

  it('skips missing run files and hidden folders', () => {
    const repo = fixture('skip');
    mkdirSync(join(repo, LISTENERS_DIR, 'ok'), { recursive: true });
    writeFileSync(join(repo, LISTENERS_DIR, 'ok', LISTENER_RUN), 'echo\n');
    mkdirSync(join(repo, LISTENERS_DIR, '.secret'), { recursive: true });
    writeFileSync(join(repo, LISTENERS_DIR, '.secret', LISTENER_RUN), 'echo\n');
    mkdirSync(join(repo, LISTENERS_DIR, 'empty'), { recursive: true });

    expect(discoverRepoListeners([{ path: repo, name: 'R' }]).map((r) => r.id)).toEqual(['ok']);
  });

  it('accepts injected fs for unit tests without touching disk layout', () => {
    const found = discoverRepoListeners([{ path: '/repo', name: 'R' }], {
      exists: (path) =>
        path === '/repo/.sideboard/listeners' ||
        path === '/repo/.sideboard/listeners/ci/run',
      listDirs: () => ['ci'],
      isFile: () => true,
    });
    expect(found).toHaveLength(1);
    expect(found[0]?.id).toBe('ci');
    expect(found[0]?.scriptPath).toBe('/repo/.sideboard/listeners/ci/run');
  });
});
