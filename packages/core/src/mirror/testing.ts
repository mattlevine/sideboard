import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { vi } from 'vitest';

// A transfer runs dozens of git commands; a loaded CI machine needs room.
vi.setConfig({ testTimeout: 90_000 });

/** Test helpers: real repositories in a temp folder, two checkouts of one origin. */

export function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 't@example.com',
    },
  });
}

export function put(root: string, path: string, content: string | Buffer, mode?: number): void {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, mode !== undefined ? { mode } : undefined);
}

export interface World {
  dir: string;
  origin: string;
  mac: string;
  cloud: string;
  mirrorDir: string;
  clean: () => void;
}

export const seedFiles: Record<string, string> = {
  'a.txt': '1\n2\n3\n4\n5\n6\n7\n8\n9\n',
  'b.txt': 'bee\n',
  'src/app.ts': 'export const x = 1;\n',
  '.gitignore': 'node_modules/\n*.log\n.context/\n.env\n.env.*\ndist/\n',
};

/** An origin with one commit on main, and two clones of it (the Mac's and the cloud's). */
export function makeWorld(seed: Record<string, string> = seedFiles): World {
  const dir = mkdtempSync(join(tmpdir(), 'sb-mirror-'));
  const origin = join(dir, 'origin.git');
  const mac = join(dir, 'mac');
  const cloud = join(dir, 'cloud');
  const mirrorDir = join(dir, 'mirror');
  mkdirSync(mirrorDir);
  process.env.SIDEBOARD_MIRROR_DIR = mirrorDir;
  sh(dir, 'init', '--bare', '-q', '-b', 'main', origin);
  const seedDir = join(dir, 'seed');
  sh(dir, 'clone', '-q', origin, seedDir);
  for (const [path, content] of Object.entries(seed)) put(seedDir, path, content);
  sh(seedDir, 'add', '-A');
  sh(seedDir, 'commit', '-qm', 'seed');
  sh(seedDir, 'push', '-q', 'origin', 'HEAD:main');
  rmSync(seedDir, { recursive: true, force: true });
  sh(dir, 'clone', '-q', origin, mac);
  sh(dir, 'clone', '-q', origin, cloud);
  return {
    dir,
    origin,
    mac,
    cloud,
    mirrorDir,
    clean: () => {
      delete process.env.SIDEBOARD_MIRROR_DIR;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** What `git status` says, branch line and all, for comparing two checkouts. */
export function statusOf(cwd: string): string {
  return sh(cwd, 'status', '--porcelain=v1', '--branch', '--untracked-files=all')
    .split('\n')
    .filter((l) => !l.startsWith('## ') || true)
    .join('\n');
}

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';

/**
 * Every file under a folder with its size and modification time: nothing may be added, removed or
 * changed. An existing object file's time is left out: git itself refreshes it when it writes an
 * identical object (`git add` of a file it already has), and that adds nothing.
 */
export function folderFingerprint(dir: string): string {
  const lines: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(d, e.name);
      if (e.isDirectory()) walk(full);
      else {
        const st = lstatSync(full);
        const rel = full.slice(dir.length);
        lines.push(rel.startsWith('/objects/') ? `${rel} ${st.size}` : `${rel} ${st.size} ${Math.round(st.mtimeMs)}`);
      }
    }
  };
  walk(dir);
  return lines.join('\n');
}

export const sha256 = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');

/** The refs, every object, HEAD, the stash and the index bytes of a repository. */
export function repoFingerprint(checkout: string): Record<string, string> {
  const gitDir = sh(checkout, 'rev-parse', '--absolute-git-dir').trim();
  const common = sh(checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim();
  let stash = '';
  try {
    stash = sh(checkout, 'rev-parse', '--verify', '-q', 'refs/stash').trim();
  } catch {
    /* none */
  }
  return {
    head: sh(checkout, 'rev-parse', 'HEAD').trim(),
    refs: sh(checkout, 'for-each-ref', '--format=%(refname) %(objectname)'),
    objects: sh(checkout, 'cat-file', '--batch-all-objects', '--batch-check'),
    stash,
    index: sha256(join(gitDir, 'index')),
    commonFolder: folderFingerprint(common),
    gitFolder: gitDir === common ? '' : folderFingerprint(gitDir),
  };
}

export function hasObject(repo: string, sha: string): boolean {
  try {
    sh(repo, 'cat-file', '-e', sha);
    return true;
  } catch {
    return false;
  }
}

import { transfer } from './local-transfer.js';
import { storeDir } from './store.js';
import type { ApplyResult } from './apply.js';

export type Who = 'mac' | 'cloud';

export function side(w: World, who: Who) {
  return { checkout: w[who], storePath: storeDir(who) };
}

/** One transfer from one checkout to the other, failing the test loudly when a step does not work. */
export async function move(w: World, from: Who, to: Who, opts: Parameters<typeof transfer>[3] = {}): Promise<Extract<ApplyResult, { status: 'applied' | 'up-to-date' | 'deferred' | 'diverged' | 'held' | 'needs-commits' | 'failed' }>> {
  // The Mac leads: where both changed the same lines, its lines stay whichever side receives.
  const r = await transfer(side(w, from), side(w, to), join(w.dir, 'out'), { prefer: from === 'mac' ? 'theirs' : 'mine', ...opts });
  if (!r.ok) throw new Error(`transfer failed at ${r.step}: ${JSON.stringify(r.snapshot ?? r.received)}`);
  return r.applied;
}

/** `git status` in the long form, which also says when a merge or rebase is in progress. */
export function longStatus(cwd: string): string {
  return sh(cwd, 'status', '--untracked-files=all');
}

export function applied(r: ApplyResult) {
  if (r.status !== 'applied') throw new Error(`expected applied, got ${JSON.stringify(r)}`);
  return r;
}

/** Someone else pushes to origin/main; both checkouts fetch it. */
export function pushToOrigin(w: World, files: Record<string, string>, message: string): void {
  const tmp = join(w.dir, `other-${Math.random().toString(36).slice(2, 8)}`);
  sh(w.dir, 'clone', '-q', w.origin, tmp);
  for (const [p, c] of Object.entries(files)) put(tmp, p, c);
  sh(tmp, 'add', '-A');
  sh(tmp, 'commit', '-qm', message);
  sh(tmp, 'push', '-q', 'origin', 'HEAD:main');
  rmSync(tmp, { recursive: true, force: true });
  sh(w.mac, 'fetch', '-q', 'origin');
  sh(w.cloud, 'fetch', '-q', 'origin');
}

export function commitAll(cwd: string, message: string): string {
  sh(cwd, 'add', '-A');
  sh(cwd, 'commit', '-qm', message);
  return sh(cwd, 'rev-parse', 'HEAD').trim();
}

/** `git` that may fail, with the exit code and output. */
export function tryGit(cwd: string, ...args: string[]): { ok: boolean; out: string } {
  try {
    return { ok: true, out: sh(cwd, ...args) };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    return { ok: false, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}
