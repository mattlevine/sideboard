import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { knownConnectionTokens } from '../connection-tokens.js';
import { envPathProblem, filterEnvFile, type WentWithout } from '../env-files/filter.js';
import { writeReturnedEnvFile } from '../env-files/returned.js';
import { sentWithout } from '../mac-mirror-env.js';
import type { ReturnedEnvFile } from '../handoff-wire.js';
import { leadDir } from './fence-file.js';

/**
 * Env files the cloud changed, held on the Mac until the person says to write
 * them (docs/system/self-hosted-cloud.md §25.5, F11). Kept 0600 in the app's
 * own folder, outside every checkout, until then.
 */

/**
 * The cloud's file, a hash of this Mac's copy when it came back (null: there was
 * none), and what a connected token had kept out of it when it went (§28).
 */
type Entry = { data: string; mine: string | null; went?: WentWithout };
type Staged = Record<string, Entry>;

/** Why a file could not be written, for the card. */
const WHY: Record<string, string> = {
  'not-an-env-file': 'not an env file of this checkout',
  'too-large': 'too large',
  'not-a-file': 'not a file here',
  'kept-yours': 'yours could not be read, so it was kept',
  outside: 'outside this checkout',
};

export type EnvRelease = { refused: { path: string; why: string }[]; changed: string[]; aside: string };

const file = (dir: string, workspaceId: string) => join(leadDir(dir), 'env', `${workspaceId.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
const asideDir = (dir: string, workspaceId: string) => join(leadDir(dir), 'aside', 'env', workspaceId.replace(/[^A-Za-z0-9_-]/g, '_'));
const hash = (bytes: Buffer | null) => (bytes ? createHash('sha256').update(bytes).digest('hex') : null);

export function stagedEnv(dir: string, workspaceId: string): Staged {
  try {
    const raw = JSON.parse(readFileSync(file(dir, workspaceId), 'utf8')) as Record<string, string | Entry>;
    // Staged by a build before the hash was kept: nothing is known of this Mac's copy then.
    return Object.fromEntries(Object.entries(raw).map(([path, e]) => [path, typeof e === 'string' ? { data: e, mine: null } : e]));
  } catch {
    return {};
  }
}

function keep(dir: string, workspaceId: string, staged: Staged): void {
  const path = file(dir, workspaceId);
  if (Object.keys(staged).length === 0) return rmSync(path, { force: true });
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(`${path}.tmp`, JSON.stringify(staged), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

export const dropEnv = (dir: string, workspaceId: string): void => keep(dir, workspaceId, {});

function read(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}

/** Hold those that would change something here. Returns every path now held. */
export function stageEnv(dir: string, checkout: string, workspaceId: string, files: ReturnedEnvFile[]): string[] {
  const staged = stagedEnv(dir, workspaceId);
  for (const { path, data, created } of files) {
    if (typeof path !== 'string' || typeof data !== 'string' || envPathProblem(path)) continue;
    const mine = read(join(checkout, path));
    // One made there (by a setup script, say) never takes the place of one of this Mac's.
    if (mine && created) continue;
    // What went up was this file without the lines that stay here: still that, so nothing changed.
    const went = sentWithout(dir, workspaceId, path);
    if (mine && filterEnvFile(path, mine, path, knownConnectionTokens(), went).content?.equals(Buffer.from(data, 'base64'))) delete staged[path];
    else staged[path] = { data, mine: hash(mine), ...(went.length ? { went } : {}) };
  }
  keep(dir, workspaceId, staged);
  return Object.keys(staged);
}

/**
 * The person's yes: write them, this Mac's left-out lines kept. What cannot be
 * written stays held, with why; a copy of this Mac's that changed since the work
 * came back is named, and kept aside like every one that is replaced.
 */
export async function releaseEnv(dir: string, checkout: string, workspaceId: string): Promise<EnvRelease> {
  const out: EnvRelease = { refused: [], changed: [], aside: asideDir(dir, workspaceId) };
  const staged = stagedEnv(dir, workspaceId);
  for (const [path, entry] of Object.entries(staged)) {
    const mine = read(join(checkout, path));
    if (hash(mine) !== entry.mine) out.changed.push(path);
    // Their copy as it was, in case the cloud's is not wanted after all.
    if (mine) {
      const aside = join(out.aside, path);
      mkdirSync(dirname(aside), { recursive: true, mode: 0o700 });
      writeFileSync(aside, mine, { mode: 0o600 });
    }
    const wrote = await writeReturnedEnvFile(checkout, path, Buffer.from(entry.data, 'base64'), knownConnectionTokens(), entry.went).catch(() => ({ ok: false as const, why: 'unwritable' }));
    if (wrote.ok) delete staged[path];
    else out.refused.push({ path, why: WHY[wrote.why] ?? wrote.why });
  }
  keep(dir, workspaceId, staged);
  return out;
}
