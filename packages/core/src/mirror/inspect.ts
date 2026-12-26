import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { execa } from 'execa';
import { ensureAgentPath } from '../agents/path.js';
import { HELD_EXCLUDE } from '../git/held-files.js';
import { mgit, isSha, type GitCtx } from './git.js';
import { copiedCoreKeys, type StoreInit } from './store.js';
import { CARRIED_STATE_FILES, UNSUPPORTED_STATE } from './state-files.js';
import type { NamedItem } from './types.js';

export interface Checkout {
  path: string;
  /** This worktree's git dir (outside the checkout in a linked worktree). */
  gitDir: string;
  /** The repository that holds the objects and refs. */
  commonDir: string;
  head: string | null;
  /** `refs/heads/<name>`, null when detached. */
  branch: string | null;
}

/** Read-only: asks git where things are, and never takes a lock. */
async function plain(cwd: string, args: string[]): Promise<{ stdout: string; exitCode: number }> {
  ensureAgentPath();
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v != null && !k.startsWith('GIT_')) env[k] = v;
  env.GIT_OPTIONAL_LOCKS = '0';
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_CONFIG_NOSYSTEM = '1';
  const r = await execa('git', ['--no-pager', '-c', 'core.fsmonitor=false', ...args], {
    cwd,
    env,
    extendEnv: false,
    reject: false,
  });
  return { stdout: String(r.stdout ?? ''), exitCode: r.exitCode ?? 1 };
}

export async function inspectCheckout(path: string): Promise<Checkout> {
  const dirs = await plain(path, [
    'rev-parse',
    '--absolute-git-dir',
    '--path-format=absolute',
    '--git-common-dir',
  ]);
  const [gitDir, commonDir] = dirs.stdout.split('\n').map((l) => l.trim());
  if (dirs.exitCode !== 0 || !gitDir || !commonDir) throw new Error(`${path} is not a git checkout`);
  const head = await plain(path, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
  const sym = await plain(path, ['symbolic-ref', '-q', 'HEAD']);
  const headSha = head.stdout.trim();
  return {
    path,
    gitDir,
    commonDir,
    head: head.exitCode === 0 && isSha(headSha) ? headSha : null,
    branch: sym.exitCode === 0 && sym.stdout.trim() ? sym.stdout.trim() : null,
  };
}

/** The ignore rules and core settings a store copies as data, so no checkout config runs in it. */
export async function storeInitFor(co: Checkout, extraExclude = ''): Promise<StoreInit> {
  const infoExclude = join(co.commonDir, 'info', 'exclude');
  const localExclude = existsSync(infoExclude) ? readFileSync(infoExclude, 'utf8') : '';
  const core: StoreInit['core'] = {};
  const local = await plain(co.path, ['config', '--local', '--get-regexp', '^core\\.']);
  for (const line of local.stdout.split('\n')) {
    const [name, value] = [line.slice(0, line.indexOf(' ')), line.slice(line.indexOf(' ') + 1).trim()];
    const key = name.replace(/^core\./, '') as (typeof copiedCoreKeys)[number];
    if (copiedCoreKeys.includes(key) && /^(true|false)$/.test(value)) core[key] = value;
  }
  // The person's own global ignore file is data too: read it, never run its config.
  const global = await globalExcludes(co.path);
  // What this worktree alone ignores (files kept back from a cloud branch).
  const own = join(co.gitDir, HELD_EXCLUDE);
  const worktreeExclude = existsSync(own) ? readFileSync(own, 'utf8') : '';
  return { exclude: [localExclude, global, worktreeExclude, extraExclude].filter(Boolean).join('\n') + '\n', core };
}

async function globalExcludes(cwd: string): Promise<string> {
  ensureAgentPath();
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v != null && !k.startsWith('GIT_')) env[k] = v;
  const r = await execa('git', ['config', '--global', '--get', 'core.excludesFile'], { cwd, env, extendEnv: false, reject: false });
  const home = process.env.HOME ?? '';
  const configured = String(r.stdout ?? '').trim().replace(/^~(?=\/)/, home);
  const xdg = process.env.XDG_CONFIG_HOME || join(home, '.config');
  for (const candidate of [configured, join(xdg, 'git', 'ignore')]) {
    if (!candidate) continue;
    try {
      if (statSync(candidate).isFile() && statSync(candidate).size < 256 * 1024) return readFileSync(candidate, 'utf8');
    } catch {
      /* not there */
    }
  }
  return '';
}

export interface RawState {
  files: Map<string, Buffer>;
  named: NamedItem[];
}

/** The carried git state files of a stopped operation, and what is named and not carried. */
export function readGitState(co: Checkout, maxBytes: number): RawState {
  const files = new Map<string, Buffer>();
  const named: NamedItem[] = [];
  for (const name of CARRIED_STATE_FILES) {
    const p = join(co.gitDir, name);
    try {
      const st = statSync(p);
      if (!st.isFile()) continue;
      if (st.size > maxBytes) {
        named.push({ kind: 'not-carried', name, reason: 'too large' });
        continue;
      }
      files.set(name, readFileSync(p));
    } catch {
      /* absent */
    }
  }
  for (const u of UNSUPPORTED_STATE) {
    if (existsSync(join(co.gitDir, u.name))) named.push({ kind: 'unsupported-state', name: u.label });
  }
  return { files, named };
}

/** Newest commit of HEAD's history that a remote-tracking ref holds: what GitHub has. */
export async function findBaseSource(co: Checkout): Promise<string | null> {
  if (!co.head) return null;
  const ctx: GitCtx = { gitDir: co.commonDir };
  const remotes = await mgit(ctx, ['for-each-ref', '--count=1', '--format=%(objectname)', 'refs/remotes'], { reject: false });
  if (!remotes.stdout.trim()) return null;
  const r = await mgit(ctx, ['rev-list', '--boundary', co.head, '--not', '--remotes'], { reject: false });
  const lines = r.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  // Nothing unpushed: what GitHub has is HEAD itself.
  if (lines.length === 0) return co.head;
  const boundary = lines.find((l) => l.startsWith('-'));
  return boundary && isSha(boundary.slice(1)) ? boundary.slice(1) : null;
}

/** Config exactly as the person's own `git commit` here will read it: system, global, local, worktree and includes. Runs nothing. */
async function realConfig(cwd: string, args: string[]): Promise<{ stdout: string; exitCode: number }> {
  ensureAgentPath();
  const env: Record<string, string> = {};
  const repoVars = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX']);
  for (const [k, v] of Object.entries(process.env)) if (v != null && !repoVars.has(k)) env[k] = v;
  env.GIT_OPTIONAL_LOCKS = '0';
  const r = await execa('git', ['--no-pager', '-c', 'core.fsmonitor=false', 'config', '--includes', ...args], { cwd, env, extendEnv: false, reject: false });
  return { stdout: String(r.stdout ?? ''), exitCode: r.exitCode ?? 1 };
}

/** Folders git runs hooks from in this checkout (`core.hooksPath`), relative to it: the other side must not write them. */
export async function hooksPathDirs(co: Checkout): Promise<string[]> {
  const r = await realConfig(co.path, ['--get', 'core.hooksPath']);
  let value = r.exitCode === 0 ? r.stdout.trim() : '';
  if (!value) return [];
  if (value === '~' || value.startsWith('~/')) value = join(process.env.HOME ?? '', value.slice(2));
  const rel = value.startsWith('/') ? relative(co.path, value) : value;
  if (!rel || rel.startsWith('..') || rel.startsWith('/')) return [];
  return [rel.replace(/^\.\//, '').replace(/\/+$/, '')];
}
