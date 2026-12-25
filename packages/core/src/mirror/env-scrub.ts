import { isGithubCredential } from '../cloud/github/credentials.js';

/**
 * Env files travel by name and are never edited, with one exception
 * (docs/system/self-hosted-cloud.md §25.5): a line holding a GitHub token, or a
 * Fly or Sprites token for any organization, is left out of the copy sent. The
 * rest of the file goes. A token cannot say which organization it is for, so
 * every Fly-shaped value is left out.
 */

const FLY_NAME = /^(FLY|SPRITES?)(_[A-Z0-9]+)*_TOKEN$/;
const FLY_VALUE = /FlyV1\s|\bfm[12]_[A-Za-z0-9_+/=.-]{8,}/;

export interface Scrubbed {
  text: string;
  /** Names of the lines left out. */
  dropped: string[];
}

export function scrubEnvText(text: string): Scrubbed {
  const dropped: string[] = [];
  const kept: string[] = [];
  for (const line of text.split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    const name = m?.[1] ?? '';
    const value = m?.[2] ?? line;
    const github = isGithubCredential(name, value);
    const fly = FLY_NAME.test(name.toUpperCase()) || FLY_VALUE.test(value);
    if (github || fly) {
      dropped.push(name || '(unnamed line)');
      continue;
    }
    kept.push(line);
  }
  return { text: kept.join('\n'), dropped };
}
