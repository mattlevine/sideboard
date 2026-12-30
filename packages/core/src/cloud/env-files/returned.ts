import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isScrubName } from '../../mirror/env-scrub.js';
import { safeWrite } from '../../mirror/safe-write.js';
import { envEntries, maskTokens } from '../github/credentials.js';
import { envPathProblem, filterEnvFile, type Dropped, type WentWithout } from './filter.js';
import { listedEnvFiles } from './listed.js';
import { joinLines, splitLines } from './shapes.js';
import { MAX_ENV_FILE_BYTES, type LeftOutWhy } from './wire.js';

/**
 * A changed env file coming back to the Mac (docs/system/self-hosted-cloud.md
 * §25.5, C4): the lines that were left out on the way up are still the Mac's,
 * so they stay. It is a change the cloud made to what runs on the Mac, so the
 * caller holds it for the person and calls this only on their yes. Nothing
 * calls it yet: carrying the cloud's copy back is F11's.
 */

/** `cloud` with the Mac's own left-out lines put back, replacing whatever it has under those names. */
export function withMacLines(cloud: string, dropped: Dropped[]): string {
  if (dropped.length === 0) return cloud;
  const names = new Set(dropped.map((d) => d.key));
  const { lines, before } = splitLines(cloud);
  const kept = envEntries(lines)
    .filter((e) => e.name === null || !names.has(maskTokens(e.name)))
    .flatMap((e) => Array.from({ length: e.end - e.start + 1 }, (_, i) => e.start + i));
  const text = joinLines(lines, before, kept);
  const sep = text === '' || /[\r\n]$/.test(text) ? '' : '\n';
  return `${text}${sep}${dropped.map((d) => d.text).join('\n')}\n`;
}

export type ReturnedResult = { ok: true } | { ok: false; why: LeftOutWhy | 'kept-yours' | 'not-an-env-file' };

/** `shared`, `went`: what a connected token kept out of this file when it went up (§28): it never left, so it stays. */
export async function writeReturnedEnvFile(checkout: string, path: string, cloud: Buffer, shared: readonly string[] = [], went: WentWithout = []): Promise<ReturnedResult> {
  const problem = envPathProblem(path);
  if (problem) return { ok: false, why: problem };
  if (!isScrubName(path) && !listedEnvFiles(checkout).includes(path)) return { ok: false, why: 'not-an-env-file' };
  if (cloud.length > MAX_ENV_FILE_BYTES) return { ok: false, why: 'too-large' };
  const target = join(checkout, path);
  const stat = await lstat(target).catch(() => null);
  // A link is never written through, nor replaced.
  if (stat && !stat.isFile()) return { ok: false, why: 'not-a-file' };
  let content = cloud;
  if (stat) {
    if (stat.size > MAX_ENV_FILE_BYTES) return { ok: false, why: 'kept-yours' };
    const mine = filterEnvFile(path, await readFile(target), path, shared, went);
    // A file that never went up (a VPN config, a key) is not the cloud's to replace.
    if (!mine.content) return { ok: false, why: 'kept-yours' };
    content = Buffer.from(withMacLines(cloud.toString('latin1'), mine.dropped), 'latin1');
  }
  return safeWrite(checkout, path, content, stat ? stat.mode & 0o777 : 0o600) ? { ok: true } : { ok: false, why: 'outside' };
}
