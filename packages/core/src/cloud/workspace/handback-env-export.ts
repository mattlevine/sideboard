import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import { promisify } from 'node:util';
import { MAX_ENV_FILE_BYTES, MAX_ENV_FILES, MAX_ENV_TOTAL_BYTES } from '../env-files/wire.js';
import type { ReturnedEnvFile } from '../handoff-wire.js';

/**
 * The env files a cloud workspace changed, for its Mac
 * (docs/system/self-hosted-cloud.md §25.5, F11): those delivered there that
 * differ now, and env files made there. Uncommitted env files are in no
 * snapshot, so they travel on their own. Runs as uid `agent`, with the rest of
 * the export.
 */

const run = promisify(execFile);
const NAMES = [':(glob)**/.env', ':(glob)**/.env.*', ':(glob)**/.envrc'];

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run('git', ['-c', 'core.fsmonitor=false', ...args], { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

export async function exportEnv(checkoutDir: string, delivered: Record<string, string>): Promise<ReturnedEnvFile[]> {
  const root = realpathSync(checkoutDir);
  // Without --exclude-standard, ignored files are listed too: an env file usually is one.
  const made = (await git(root, 'ls-files', '-z', '--others', '--', ...NAMES))
    .split('\0')
    .filter((p) => p !== '' && !p.split('/').some((s) => s === 'node_modules' || s === '.context'));
  const out: ReturnedEnvFile[] = [];
  let total = 0;
  for (const path of new Set([...Object.keys(delivered), ...made])) {
    if (out.length >= MAX_ENV_FILES) break;
    const full = join(root, path);
    // A link is never followed out of the checkout, and a file since removed is left as the Mac has it.
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > MAX_ENV_FILE_BYTES || !realpathSync(full).startsWith(`${root}${sep}`)) continue;
    // A committed one comes back with the commits.
    if (await git(root, 'ls-files', '--error-unmatch', '--', `:(literal)${path}`).then(() => true, () => false)) continue;
    const bytes = readFileSync(full);
    if (createHash('sha256').update(bytes).digest('hex') === delivered[path] || total + bytes.length > MAX_ENV_TOTAL_BYTES) continue;
    total += bytes.length;
    out.push({ path, data: bytes.toString('base64'), ...(delivered[path] ? {} : { created: true as const }) });
  }
  return out;
}
