import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  discoverRepoListeners,
  listenerKey,
  LISTENERS_DIR,
  LISTENER_BATCH,
  LISTENER_EXPIRE,
  LISTENER_FILTER,
  LISTENER_RUN,
  LISTENER_SPEND,
} from './discover.js';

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
        expiresAt: null,
        filterPath: null,
        spendLimitUsd: null,
        batchWindowMs: null,
      },
    ]);
    expect(listenerKey(repo, 'mail-watch')).toBe(`${repo}#mail-watch`);
  });

  it('reads a sibling expire file into expiresAt', () => {
    const repo = fixture('expire');
    const dir = join(repo, LISTENERS_DIR, 'bounded');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, LISTENER_RUN), 'echo\n');
    writeFileSync(join(dir, LISTENER_EXPIRE), '2026-12-01T00:00:00.000Z\n');

    const found = discoverRepoListeners([{ path: repo, name: 'R' }]);
    expect(found).toHaveLength(1);
    expect(found[0]?.expiresAt).toBe('2026-12-01T00:00:00.000Z');
    expect(found[0]?.filterPath).toBeNull();
  });

  it('reads a sibling filter file into filterPath', () => {
    const repo = fixture('filter');
    const dir = join(repo, LISTENERS_DIR, 'gated');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, LISTENER_RUN), 'echo\n');
    const filter = join(dir, LISTENER_FILTER);
    writeFileSync(filter, '#!/bin/sh\nexit 0\n');

    const found = discoverRepoListeners([{ path: repo, name: 'R' }]);
    expect(found).toHaveLength(1);
    expect(found[0]?.filterPath).toBe(filter);
  });


  it('reads a sibling spend file into spendLimitUsd', () => {
    const repo = fixture('spend');
    const dir = join(repo, LISTENERS_DIR, 'capped');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, LISTENER_RUN), 'echo\n');
    writeFileSync(join(dir, LISTENER_SPEND), '{"spendLimitUsd": 2.5}\n');

    const found = discoverRepoListeners([{ path: repo, name: 'R' }]);
    expect(found).toHaveLength(1);
    expect(found[0]?.spendLimitUsd).toBe(2.5);
  });

  it('reads a sibling batch file into batchWindowMs', () => {
    const repo = fixture('batch');
    const dir = join(repo, LISTENERS_DIR, 'hourly');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, LISTENER_RUN), 'echo\n');
    writeFileSync(join(dir, LISTENER_BATCH), '1h\n');

    const found = discoverRepoListeners([{ path: repo, name: 'R' }]);
    expect(found[0]?.batchWindowMs).toBe(3_600_000);
  });

  it('treats an invalid batch body as per-line', () => {
    const repo = fixture('bad-batch');
    const dir = join(repo, LISTENERS_DIR, 'x');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, LISTENER_RUN), 'echo\n');
    writeFileSync(join(dir, LISTENER_BATCH), 'hourly\n');

    expect(discoverRepoListeners([{ path: repo, name: 'R' }])[0]?.batchWindowMs).toBeNull();
  });

  it('treats invalid expire bodies as unbounded', () => {
    const repo = fixture('bad-expire');
    const dir = join(repo, LISTENERS_DIR, 'x');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, LISTENER_RUN), 'echo\n');
    writeFileSync(join(dir, LISTENER_EXPIRE), 'not-a-date\n');

    expect(discoverRepoListeners([{ path: repo, name: 'R' }])[0]?.expiresAt).toBeNull();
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
        path === '/repo/.sideboard/listeners/ci/run' ||
        path === '/repo/.sideboard/listeners/ci/expire' ||
        path === '/repo/.sideboard/listeners/ci/filter' ||
        path === '/repo/.sideboard/listeners/ci/spend',
      listDirs: () => ['ci'],
      isFile: () => true,
      readText: (path) => {
        if (path.endsWith('/expire')) return '2027-01-01T00:00:00.000Z';
        if (path.endsWith('/spend')) return '{"spendLimitUsd": 1}';
        return '';
      },
    });
    expect(found).toHaveLength(1);
    expect(found[0]?.id).toBe('ci');
    expect(found[0]?.scriptPath).toBe('/repo/.sideboard/listeners/ci/run');
    expect(found[0]?.expiresAt).toBe('2027-01-01T00:00:00.000Z');
    expect(found[0]?.filterPath).toBe('/repo/.sideboard/listeners/ci/filter');
    expect(found[0]?.spendLimitUsd).toBe(1);
  });
});
