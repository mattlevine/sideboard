import { holdsPrivateKey, joinLines, PEM_BEGIN, PEM_END, splitLines, TAILSCALE_KEY, vpnName, WIREGUARD_KEY } from '../cloud/env-files/shapes.js';
import { assignments, isGithubCredential } from '../cloud/github/credentials.js';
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
  const kept: number[] = [];
  const { lines, before } = splitLines(text);
  // Between the first and last line of a private key pasted over several.
  let inKey = false;
  for (const [i, line] of lines.entries()) {
    // A file written on Windows ends its lines with \r, which `.` does not match; UTF-16 puts a NUL between letters.
    const bare = line.replace(/[\r\0]/g, '');
    const all = assignments(bare);
    const github = isGithubCredential('', bare) || all.some((a) => isGithubCredential(a.name, a.value));
    const fly = FLY_VALUE.test(bare) || all.some((a) => FLY_NAME.test(a.name.toUpperCase()));
    const begin = PEM_BEGIN.exec(bare);
    const key = inKey || holdsPrivateKey(bare);
    if (begin) inKey = !PEM_END.test(bare.slice(begin.index + begin[0].length));
    else if (inKey && PEM_END.test(bare)) inKey = false;
    const vpn = all.some((a) => vpnName(a.name)) || WIREGUARD_KEY.test(bare) || TAILSCALE_KEY.test(bare);
    if ((github || fly || key || vpn) && !keep.has(line)) {
      dropped.push(all[0]?.name ?? '(unnamed line)');
      droppedLines.push(line);
      continue;
    }
    kept.push(i);
  }
  return { text: joinLines(lines, before, kept), dropped, droppedLines };
}

/** The lines of a file as `scrubEnvText` reads them, for its `keep`. */
export const envLines = (text: string): Set<string> => new Set(splitLines(text).lines);

/** The other side's version of an env file, with the token lines this side had put back at the end. */
export function withTokensBack(incoming: string, droppedLines: string[]): string {
  if (droppedLines.length === 0) return incoming;
  const sep = incoming === '' || incoming.endsWith('\n') ? '' : '\n';
  return `${incoming}${sep}${droppedLines.join('\n')}\n`;
}
