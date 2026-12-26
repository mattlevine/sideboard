import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { envPathProblem, filterEnvFile } from '../env-files/filter.js';
import { writeReturnedEnvFile } from '../env-files/returned.js';
import type { ReturnedEnvFile } from '../handoff-wire.js';
import { leadDir } from './fence-file.js';

/**
 * Env files the cloud changed, held on the Mac until the person says to write
 * them (docs/system/self-hosted-cloud.md §25.5, F11). Kept 0600 in the app's
 * own folder, outside every checkout, until then.
 */

type Staged = Record<string, string>;

const file = (dir: string, workspaceId: string) => join(leadDir(dir), 'env', `${workspaceId.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);

export function stagedEnv(dir: string, workspaceId: string): Staged {
  try {
    return JSON.parse(readFileSync(file(dir, workspaceId), 'utf8')) as Staged;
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
    if (mine && filterEnvFile(path, mine).content?.equals(Buffer.from(data, 'base64'))) delete staged[path];
    else staged[path] = data;
  }
  keep(dir, workspaceId, staged);
  return Object.keys(staged);
}

/** The person's yes: write them, this Mac's left-out lines kept. Returns what could not be written. */
export async function releaseEnv(dir: string, checkout: string, workspaceId: string): Promise<string[]> {
  const refused: string[] = [];
  for (const [path, data] of Object.entries(stagedEnv(dir, workspaceId))) {
    const mine = read(join(checkout, path));
    // Their copy as it was, in case the cloud's is not wanted after all.
    if (mine) {
      const aside = join(leadDir(dir), 'aside', 'env', workspaceId.replace(/[^A-Za-z0-9_-]/g, '_'), path);
      mkdirSync(dirname(aside), { recursive: true, mode: 0o700 });
      writeFileSync(aside, mine, { mode: 0o600 });
    }
    const wrote = await writeReturnedEnvFile(checkout, path, Buffer.from(data, 'base64')).catch(() => ({ ok: false }));
    if (!wrote.ok) refused.push(path);
  }
  dropEnv(dir, workspaceId);
  return refused;
}
