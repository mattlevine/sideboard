import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { execa } from 'execa';
import { committedAmong } from '../../mirror/env-paths.js';
import { isScrubName } from '../../mirror/env-scrub.js';
import { findBaseSource, inspectCheckout } from '../../mirror/inspect.js';
import { foldName } from '../../mirror/safe-write.js';
import { EMPTY_TREE } from '../../mirror/tree-ops.js';
import { envPathProblem, filterEnvFile, mayHoldSecret, secretFile } from './filter.js';
import { listedEnvFiles } from './listed.js';
import { MAX_ENV_FILE_BYTES, MAX_ENV_FILES, MAX_ENV_TOTAL_BYTES, type EnvDelivery, type EnvFile, type LeftOut, type LeftOutWhy } from './wire.js';

/**
 * The Mac's half of the env-file path (docs/system/self-hosted-cloud.md §25.5,
 * C4): the workspace's own env files that are not committed, filtered. "All"
 * is every `.env`, `.env.*` and `.envrc` at any depth, and whatever the
 * workspace's copy rule names. A committed file is a repository file: it
 * reaches the cloud with the repo.
 */

const GLOBS = ['**/.env', '**/.env.*', '**/.envrc'].map((g) => `:(glob,icase)${g}`);
const SKIP = ['**/node_modules/**', '.context/**'].map((g) => `:(exclude,glob)${g}`);

async function git(cwd: string, args: string[], input?: string): Promise<{ lines: string[]; exitCode: number }> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v != null && !k.startsWith('GIT_')) env[k] = v;
  env.GIT_OPTIONAL_LOCKS = '0';
  const r = await execa('git', ['-c', 'core.fsmonitor=false', ...args], { cwd, env, extendEnv: false, reject: false, maxBuffer: 16 * 1024 * 1024, ...(input === undefined ? {} : { input }) });
  return { lines: String(r.stdout ?? '').split('\0').filter(Boolean), exitCode: r.exitCode ?? 1 };
}

const inside = (root: string, path: string) => path.startsWith(root + sep);

/** The bytes of a regular file whose real path is inside the checkout and not in a `.git`, or why not. */
async function readConfined(root: string, rel: string): Promise<{ bytes: Buffer; target: string } | LeftOutWhy | null> {
  let real: string;
  try {
    real = await realpath(join(root, rel));
  } catch {
    // Absent, or a link to nothing.
    return (await lstat(join(root, rel)).catch(() => null)) ? 'not-a-file' : null;
  }
  if (!inside(root, real)) return 'outside';
  const to = relative(root, real).split(sep);
  if (to.some((part) => foldName(part) === '.git')) return 'outside';
  const target = to.join('/');
  const problem = envPathProblem(target);
  if (problem) return problem;
  try {
    // Not following: a link put there since `realpath` is not read.
    const file = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile()) return 'not-a-file';
      if (stat.size > MAX_ENV_FILE_BYTES) return 'too-large';
      return { bytes: await file.readFile(), target };
    } finally {
      await file.close();
    }
  } catch {
    return 'unreadable';
  }
}

/**
 * `shared`: token values the cloud gets another way (§28), left out of every file.
 * Throws when git cannot list the files: an empty answer would delete the cloud's copies.
 */
export async function collectEnvFiles(checkout: string, shared: readonly string[] = []): Promise<EnvDelivery> {
  const root = await realpath(checkout);
  const left: LeftOut[] = [];
  const listed = listedEnvFiles(root);
  // Staged but never committed counts too: a snapshot leaves those out as well.
  const found = await git(root, ['ls-files', '--cached', '-o', '-z', '--', ...GLOBS, ...SKIP]);
  if (found.exitCode !== 0) throw new Error('git could not list the env files');
  const named = listed.filter((p) => {
    const problem = envPathProblem(p);
    if (problem) left.push({ file: p, why: problem });
    return !problem;
  });
  const all = [...new Set([...found.lines.filter((p) => !p.endsWith('/') && isScrubName(p)), ...named])];
  const committed = await committedAmong(root, all);
  const paths = all.filter((p) => !committed.has(p)).sort();
  const ignored = new Set(paths.length ? (await git(root, ['check-ignore', '--stdin', '-z'], `${paths.join('\0')}\0`)).lines : []);
  const files: EnvFile[] = [];
  let total = 0;
  for (const path of paths) {
    const problem = envPathProblem(path);
    if (problem) {
      left.push({ file: path, why: problem });
      continue;
    }
    const read = await readConfined(root, path);
    if (read === null) continue;
    if (typeof read === 'string') {
      left.push({ file: path, why: read });
      continue;
    }
    const filtered = filterEnvFile(path, read.bytes, read.target, shared);
    left.push(...filtered.left);
    if (!filtered.content) continue;
    if (files.length >= MAX_ENV_FILES || total + filtered.content.length > MAX_ENV_TOTAL_BYTES) {
      left.push({ file: path, why: 'total-too-large' });
      continue;
    }
    total += filtered.content.length;
    files.push({ path, data: filtered.content.toString('base64'), ignored: ignored.has(path) });
  }
  left.push(...(await committedNotThere(root, named)));
  left.push(...(await secretsInCheckout(root, new Set(all))));
  return { files, left };
}

/**
 * Committed env files are not sent: they reach the cloud with the repository.
 * One whose version here is not the one GitHub has is named, so it is not
 * silently different over there.
 */
async function committedNotThere(root: string, named: string[]): Promise<LeftOut[]> {
  const co = await inspectCheckout(root);
  if (!co.head) return [];
  const pushed = (await findBaseSource(co)) ?? EMPTY_TREE;
  const specs = [...GLOBS, ...named.map((p) => `:(literal)${p}`), ...SKIP];
  const differing = async (...revs: string[]) => {
    const r = await git(root, ['diff', '--name-only', '--no-renames', '--no-ext-diff', '-z', ...revs, '--', ...specs]);
    if (r.exitCode !== 0) throw new Error('git could not list the env files');
    return r.lines;
  };
  const unpushed = new Set(await differing(pushed, co.head));
  const paths = [...new Set([...unpushed, ...(await differing(co.head))])];
  const committed = await committedAmong(root, paths);
  return paths.filter((p) => committed.has(p)).sort().map((file) => ({ file, why: unpushed.has(file) ? 'unpushed' : 'edited' }));
}

/** VPN configs and private keys elsewhere in the checkout: a snapshot leaves them out (§25.9), and they are named here. */
async function secretsInCheckout(root: string, seen: Set<string>): Promise<LeftOut[]> {
  const changed = await git(root, ['status', '--porcelain', '-z', '--no-renames', '-uall', '--', '.', ...SKIP]);
  if (changed.exitCode !== 0) throw new Error('git could not list the env files');
  const out: LeftOut[] = [];
  for (const path of changed.lines.map((line) => line.slice(3))) {
    if (seen.has(path) || isScrubName(path) || !mayHoldSecret(path) || envPathProblem(path)) continue;
    const read = await readConfined(root, path);
    const why = read && typeof read !== 'string' ? secretFile(path, read.bytes) : null;
    if (why) out.push({ file: path, why });
  }
  return out;
}
