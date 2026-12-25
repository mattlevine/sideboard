import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { execa } from 'execa';
import { ensureAgentPath } from '../agents/path.js';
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
  return { exclude: [localExclude, global, extraExclude].filter(Boolean).join('\n') + '\n', core };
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
async function hooksPathDirs(co: Checkout): Promise<string[]> {
  const r = await realConfig(co.path, ['--get', 'core.hooksPath']);
  let value = r.exitCode === 0 ? r.stdout.trim() : '';
  if (!value) return [];
  if (value === '~' || value.startsWith('~/')) value = join(process.env.HOME ?? '', value.slice(2));
  const rel = value.startsWith('/') ? relative(co.path, value) : value;
  if (!rel || rel.startsWith('..') || rel.startsWith('/')) return [];
  return [rel.replace(/^\.\//, '').replace(/\/+$/, '')];
}

const HOOK_MANAGER_FILES = ['lefthook.yml', 'lefthook.yaml', '.lefthook.yml', '.lefthook.yaml', 'lefthook.toml', 'lefthook.json', '.pre-commit-config.yaml'];
const PATHISH = /(?:\.{0,2}\/)?[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*(?:\/[A-Za-z0-9_.@+-]+)+\/?|[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*\.(?:sh|bash|zsh|js|mjs|cjs|ts|py|rb|pl|ps1)\b/g;

function listFiles(dir: string, depth: number): string[] {
  const out: string[] = [];
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name);
      if (e.isFile()) out.push(full);
      else if (e.isDirectory() && depth > 0 && e.name !== 'node_modules') out.push(...listFiles(full, depth - 1));
    }
  } catch {
    /* no such folder */
  }
  return out;
}

/**
 * What this checkout's own hooks would run, so the other side cannot change it: the hooks folder named by
 * `core.hooksPath`, and every file in the checkout that a hook script, a hook manager's config or `.husky/` names
 * (`./scripts/lint.sh`, `.lefthook/pre-commit/lint.sh`). Names, not a parse: a path that merely appears in one of
 * those files is held too, which is the safe side.
 */
export async function hookGuardPaths(co: Checkout): Promise<string[]> {
  const dirs = await hooksPathDirs(co);
  const sources = [
    ...listFiles(join(co.commonDir, 'hooks'), 0).filter((f) => !f.endsWith('.sample')),
    ...dirs.flatMap((d) => listFiles(join(co.path, d), 2)),
    ...listFiles(join(co.path, '.husky'), 1),
    ...HOOK_MANAGER_FILES.map((f) => join(co.path, f)),
  ].slice(0, 80);
  const referenced = new Set<string>();
  for (const file of sources) {
    let text = '';
    try {
      const st = lstatSync(file);
      if (!st.isFile() || st.size > 256 * 1024) continue;
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const m of text.matchAll(PATHISH)) {
      const token = m[0].replace(/^\.\//, '').replace(/\/+$/, '');
      if (!token || token.startsWith('..') || token.startsWith('/')) continue;
      try {
        lstatSync(join(co.path, token));
      } catch {
        continue;
      }
      referenced.add(token);
      if (referenced.size >= 500) break;
    }
  }
  return [...new Set([...dirs, ...referenced])];
}
