import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { execa } from 'execa';
import { committedAmong } from '../../mirror/env-paths.js';
import { isScrubName } from '../../mirror/env-scrub.js';
import { foldName } from '../../mirror/safe-write.js';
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
async function readConfined(root: string, rel: string): Promise<Buffer | LeftOutWhy | null> {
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
  const problem = envPathProblem(to.join('/'));
  if (problem) return problem;
  try {
    // Not following: a link put there since `realpath` is not read.
    const file = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile()) return 'not-a-file';
      if (stat.size > MAX_ENV_FILE_BYTES) return 'too-large';
      return await file.readFile();
    } finally {
      await file.close();
    }
  } catch {
    return 'unreadable';
  }
}

/** Throws when git cannot list the files: an empty answer would delete the cloud's copies. */
export async function collectEnvFiles(checkout: string): Promise<EnvDelivery> {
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
    const bytes = await readConfined(root, path);
    if (bytes === null) continue;
    if (typeof bytes === 'string') {
      left.push({ file: path, why: bytes });
      continue;
    }
    const filtered = filterEnvFile(path, bytes);
    left.push(...filtered.left);
    if (!filtered.content) continue;
    if (files.length >= MAX_ENV_FILES || total + filtered.content.length > MAX_ENV_TOTAL_BYTES) {
      left.push({ file: path, why: 'total-too-large' });
      continue;
    }
    total += filtered.content.length;
    files.push({ path, data: filtered.content.toString('base64'), ignored: ignored.has(path) });
  }
  left.push(...(await secretsInCheckout(root, new Set(all))));
  return { files, left };
}

/** VPN configs and private keys elsewhere in the checkout: a snapshot leaves them out (§25.9), and they are named here. */
async function secretsInCheckout(root: string, seen: Set<string>): Promise<LeftOut[]> {
  const changed = await git(root, ['status', '--porcelain', '-z', '--no-renames', '-uall', '--', '.', ...SKIP]);
  if (changed.exitCode !== 0) throw new Error('git could not list the env files');
  const out: LeftOut[] = [];
  for (const path of changed.lines.map((line) => line.slice(3))) {
    if (seen.has(path) || isScrubName(path) || !mayHoldSecret(path) || envPathProblem(path)) continue;
    const bytes = await readConfined(root, path);
    const why = bytes && typeof bytes !== 'string' ? secretFile(path, bytes) : null;
    if (why) out.push({ file: path, why });
  }
  return out;
}
