import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONNECTIONS_UNREADABLE, withheldConnectionTokens } from './connection-tokens.js';
import { collectEnvFiles } from './env-files/collect.js';
import type { WentWithout } from './env-files/filter.js';
import type { LeftOut } from './env-files/wire.js';
import type { MirrorCommand } from './mirror-wire.js';

/**
 * The owner Mac sends each mirrored workspace's env files to its cloud host
 * (docs/system/self-hosted-cloud.md §25.5, C4), and keeps which names went and
 * which were left out, for Settings. It reads nothing of a workspace that is
 * not on the mirror's list, so Keep on this Mac covers env files too.
 */

export type EnvTarget = {
  workspaceId: string;
  project: string;
  title: string;
  /** The workspace's checkout; null for the main checkout, whose files are not mirrored. */
  checkout: string | null;
  /** Changes when the workspace was worked in, so it is looked at again at once. */
  signature: string;
  /** The cloud leads this checkout, or may (F11): what it runs on is not what goes now. */
  held?: boolean;
};

/** File and key names only. */
export type EnvSent = { workspaceId: string; project: string; title: string; sent: string[]; left: LeftOut[] };

/** A workspace nobody worked in is looked at this often: a file edited by hand goes within it. */
const SCAN_EVERY_MS = 30_000;

const reportFile = (dir: string) => join(dir, 'mirror-env.json');

export function readEnvSent(dir: string): EnvSent[] {
  try {
    return (JSON.parse(readFileSync(reportFile(dir), 'utf8')) as EnvSent[]).filter((r) => Array.isArray(r?.sent) && Array.isArray(r.left));
  } catch {
    return [];
  }
}

export function writeEnvSent(dir: string, report: EnvSent[]): void {
  const text = `${JSON.stringify(report)}\n`;
  if (existsSync(reportFile(dir)) ? readFileSync(reportFile(dir), 'utf8') === text : report.length === 0) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(reportFile(dir), text, { mode: 0o600 });
}

/**
 * Per workspace and file, what a connected token kept out when the file last
 * went (§28): names only. Apart from the report above, which Stop and Keep on
 * this Mac clear while the cloud may still hand the file back.
 */
type Without = Record<string, Record<string, WentWithout>>;

const withoutFile = (dir: string) => join(dir, 'mirror-env-connections.json');

function readWithout(dir: string): Without {
  try {
    return JSON.parse(readFileSync(withoutFile(dir), 'utf8')) as Without;
  } catch {
    return {};
  }
}

export const sentWithout = (dir: string, workspaceId: string, path: string): WentWithout => readWithout(dir)[workspaceId]?.[path] ?? [];

/**
 * After a send the host took. A file it `refused` keeps what it had: the host
 * kept its older copy. While the checkout is `held`, names are only added: what
 * comes back was made from an earlier send.
 */
function noteWithout(dir: string, workspaceId: string, left: LeftOut[], refused: Set<string>, held: boolean): void {
  const all = readWithout(dir);
  const next: Record<string, WentWithout> = Object.fromEntries(Object.entries(all[workspaceId] ?? {}).filter(([path]) => held || refused.has(path)));
  for (const { file, key, why } of left) {
    if (why !== 'connection' || refused.has(file)) continue;
    const had = next[file];
    next[file] = key === undefined || had === 'file' ? 'file' : [...new Set([...(had ?? []), key])];
  }
  if (Object.keys(next).length === 0 && !all[workspaceId]) return;
  if (Object.keys(next).length) all[workspaceId] = next;
  else delete all[workspaceId];
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(withoutFile(dir), `${JSON.stringify(all)}\n`, { mode: 0o600 });
}

export class MacMirrorEnv {
  private readonly scanned = new Map<string, { at: number; signature: string; hash: string; held: boolean }>();

  constructor(
    private readonly dir: () => string,
    private readonly now: () => number,
  ) {}

  /** A new session with the host: send again, whatever went before. */
  reset(): void {
    this.scanned.clear();
  }

  /** Resolves with why some workspace's files did not go, or null. `rethrow` tells a stop from a failure. */
  async send(targets: EnvTarget[], send: (command: MirrorCommand) => Promise<unknown>, rethrow: (err: unknown) => boolean): Promise<string | null> {
    // Nothing goes that cannot be checked for a connected token (§28).
    const tokens = withheldConnectionTokens(this.dir());
    if (!tokens) return CONNECTIONS_UNREADABLE;
    const held = new Map(readEnvSent(this.dir()).map((r) => [r.workspaceId, r]));
    let failed: string | null = null;
    for (const target of targets) {
      // A checkout that is not there, or is no git checkout, says nothing: an empty list would remove the cloud's copies.
      if (!target.checkout || !existsSync(join(target.checkout, '.git'))) continue;
      const before = this.scanned.get(target.workspaceId);
      if (before && before.signature === target.signature && this.now() - before.at < SCAN_EVERY_MS) continue;
      try {
        const found = await collectEnvFiles(target.checkout, tokens);
        const hash = createHash('sha256').update(JSON.stringify(found)).digest('hex');
        // A hold that ended sends once more, so what was only added to is replaced.
        if (before?.hash !== hash || (before.held && !target.held)) {
          const result = (await send({ cmd: 'env', workspaceId: target.workspaceId, ...found })) as { refused?: LeftOut[] } | undefined;
          const refused = result?.refused ?? [];
          const no = new Set(refused.map((r) => r.file));
          noteWithout(this.dir(), target.workspaceId, found.left, no, target.held === true);
          held.set(target.workspaceId, {
            workspaceId: target.workspaceId,
            project: target.project,
            title: target.title,
            sent: found.files.map((f) => f.path).filter((p) => !no.has(p)),
            left: [...found.left, ...refused],
          });
        }
        this.scanned.set(target.workspaceId, { at: this.now(), signature: target.signature, hash, held: target.held === true });
      } catch (err) {
        if (rethrow(err)) throw err;
        failed = err instanceof Error ? err.message : String(err);
      }
    }
    const listed = new Set(targets.map((t) => t.workspaceId));
    for (const id of this.scanned.keys()) if (!listed.has(id)) this.scanned.delete(id);
    writeEnvSent(this.dir(), [...held.values()].filter((r) => listed.has(r.workspaceId)));
    return failed;
  }
}
