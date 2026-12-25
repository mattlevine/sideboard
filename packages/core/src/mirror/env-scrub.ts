import { holdsPrivateKey, PEM_BEGIN, PEM_END, TAILSCALE_KEY, vpnName, WIREGUARD_KEY } from '../cloud/env-files/shapes.js';
import { isGithubCredential } from '../cloud/github/credentials.js';
import { foldName } from './safe-write.js';

/**
 * Env files travel by name and are never edited, with one exception
 * (docs/system/self-hosted-cloud.md §25.5): a line holding a GitHub token, or a
 * Fly or Sprites token for any organization, is left out of the copy sent. The
 * rest of the file goes. A token cannot say which organization it is for, so
 * every Fly-shaped value is left out. So are the lines of a private key and of
 * a VPN credential.
 */

const FLY_NAME = /^(FLY|SPRITES?)(_[A-Z0-9]+)*_TOKEN$/;
const FLY_VALUE = /FlyV1\s|\bfm[12]_[A-Za-z0-9_+/=.-]{8,}/;

export interface Scrubbed {
  text: string;
  /** Names of the lines left out. */
  dropped: string[];
  /** The lines left out, exactly as written (line ending kept), for putting back where they came from. */
  droppedLines: string[];
}

/** The files that get this treatment, at any depth: `.env`, `.env.*` and `.envrc`. */
export function isScrubName(path: string): boolean {
  // Folded as the Mac's file system folds names: `.ENV` is the same file as `.env`.
  const name = foldName(path.split('/').pop() ?? '');
  return name === '.env' || name.startsWith('.env.') || name === '.envrc';
}

/**
 * `keep` holds lines the committed version of the file already has: those are public already and stay, so only
 * token lines that were added since the last commit are left out.
 */
export function scrubEnvText(text: string, keep: ReadonlySet<string> = new Set()): Scrubbed {
  const dropped: string[] = [];
  const droppedLines: string[] = [];
  const kept: string[] = [];
  // Between the first and last line of a private key pasted over several.
  let inKey = false;
  for (const line of text.split('\n')) {
    // A file written on Windows ends its lines with \r, which `.` does not match.
    const bare = line.replace(/\r$/, '');
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(bare);
    const name = m?.[1] ?? '';
    const value = m?.[2] ?? bare;
    const github = isGithubCredential(name, value);
    const fly = FLY_NAME.test(name.toUpperCase()) || FLY_VALUE.test(value);
    const begin = PEM_BEGIN.exec(bare);
    const key = inKey || holdsPrivateKey(bare);
    if (begin) inKey = !PEM_END.test(bare.slice(begin.index + begin[0].length));
    else if (inKey && PEM_END.test(bare)) inKey = false;
    const vpn = vpnName(name) || WIREGUARD_KEY.test(bare) || TAILSCALE_KEY.test(bare);
    if ((github || fly || key || vpn) && !keep.has(line)) {
      dropped.push(name || '(unnamed line)');
      droppedLines.push(line);
      continue;
    }
    kept.push(line);
  }
  return { text: kept.join('\n'), dropped, droppedLines };
}

/** The other side's version of an env file, with the token lines this side had put back at the end. */
export function withTokensBack(incoming: string, droppedLines: string[]): string {
  if (droppedLines.length === 0) return incoming;
  const sep = incoming === '' || incoming.endsWith('\n') ? '' : '\n';
  return `${incoming}${sep}${droppedLines.join('\n')}\n`;
}
