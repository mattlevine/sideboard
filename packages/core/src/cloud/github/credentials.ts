import { isGithubHost } from '../workspace/wire.js';

/**
 * What counts as a GitHub credential (docs/system/self-hosted-cloud.md §2.5,
 * S4): none of the person's reaches a workspace. Known names are withheld
 * whatever they hold, and any other value holding a GitHub token is withheld
 * too (a `.netrc`, a remote URL, a registry token that is really a PAT).
 */

const TOKEN_NAME = /^(GH|GITHUB)(_[A-Z0-9]+)*_(TOKEN|PAT)$|^(GH|GITHUB)_PAT(_[A-Z0-9]+)*$/;
/** GitHub's prefixed token formats: classic and fine-grained PATs, OAuth, user, installation and refresh tokens. */
const TOKEN_VALUE = /gh[pousr]_[A-Za-z0-9_.-]{16,}|github_pat_[A-Za-z0-9_]{20,}/;

export const carriesGithubToken = (text: string): boolean => TOKEN_VALUE.test(text);

export function isGithubCredential(name: string, value: string): boolean {
  return TOKEN_NAME.test(name.toUpperCase()) || carriesGithubToken(value);
}

/**
 * Fly and Sprites tokens. A token for the stack's org reaches the cloud host,
 * its stored keys and the other workspaces, so none of the person's goes to a
 * workspace. Sprites tokens are Fly macaroons (`fm2_…`, sent as `FlyV1 fm2_…`),
 * so one shape covers both; `fo1_` is Fly's older personal token.
 */
const FLY_NAME = /^(SIDEBOARD_CLOUD_)?(FLY|SPRITES?)(_[A-Z0-9]+)*_TOKEN$/;
const FLY_VALUE = /\bFlyV1\s+\S+|\bfm[12]_[A-Za-z0-9_+/=.-]+|\bfo1_[A-Za-z0-9_+/=.-]+/;

export const carriesFlyToken = (text: string): boolean => FLY_VALUE.test(text);

export function isFlyCredential(name: string, value: string): boolean {
  return FLY_NAME.test(name.toUpperCase()) || carriesFlyToken(value);
}

/** A key that never goes to the cloud, by its name or by the token its value holds: GitHub, Fly or Sprites. */
export function isWithheldFromCloud(name: string, value: string): boolean {
  return isGithubCredential(name, value) || isFlyCredential(name, value);
}

export const GITHUB_CREDENTIAL_REASON = 'a GitHub token is never sent to the cloud: the cloud host’s GitHub App makes its own (Settings → Cloud)';
export const WITHHELD_CREDENTIAL_REASON = 'GitHub, Fly and Sprites tokens are never sent to the cloud: the cloud host’s GitHub App reaches GitHub, and a Fly or Sprites token would reach the cloud host itself';

/**
 * A remote MCP server that acts on GitHub with the person's own credential
 * would reach every repo, and merge without asking: the cloud does not use it
 * (agents use `git` and `gh` through the host's proxy instead).
 */
export function githubMcpReason(value: { url: string; headers?: Record<string, string> }): string | null {
  let host = '';
  try {
    host = new URL(value.url).hostname.toLowerCase();
  } catch {
    return null;
  }
  const github = isGithubHost(host) || [value.url, ...Object.values(value.headers ?? {})].some(carriesGithubToken);
  return github ? 'it acts on GitHub with your own sign-in, which the cloud does not use: agents reach GitHub through your GitHub App' : null;
}

/**
 * A Fly or Sprites token in a remote MCP server's URL or headers: the server
 * would be reached with a token for the stack's own org, so it is not taken to the cloud.
 */
export function flyMcpReason(value: { url: string; headers?: Record<string, string> }): string | null {
  return [value.url, ...Object.values(value.headers ?? {})].some(carriesFlyToken) ? 'it carries a Fly or Sprites token, which never goes to the cloud' : null;
}

/** Why a remote MCP server stays out of the cloud for what it carries: a GitHub, Fly or Sprites token. */
export const withheldMcpReason = (value: { url: string; headers?: Record<string, string> }): string | null => githubMcpReason(value) ?? flyMcpReason(value);

/** Every launch gets its placeholder under the names `gh`, git's helper and most tools read. */
const LAUNCH_NAMES = ['GH_TOKEN', 'GITHUB_TOKEN'];

/**
 * Put the GitHub placeholder in a launch's env (§2.5, S4). It is no credential
 * anywhere but at this host's proxy, so it needs no taint of its own. Returns
 * the names of the person's keys this launch got something for: a withheld
 * GitHub token's own name is one of them, filled by the placeholder.
 */
export function addGithubPlaceholder(env: Record<string, string>, withheld: string[], placeholder: string | null): string[] {
  const names = [...Object.keys(env), ...withheld.filter((n) => LAUNCH_NAMES.includes(n))];
  if (placeholder) for (const name of LAUNCH_NAMES) env[name] = placeholder;
  return names;
}

/** What the approval says about keys left out: their names, never a value. */
export function leftOutNote(names: string[]): string {
  return names.length ? ` Left out, because GitHub, Fly and Sprites tokens never go to the cloud: ${[...new Set(names)].join(', ')}.` : '';
}

/**
 * A `.env` file for the cloud: each line that names a GitHub, Fly or Sprites
 * token, or holds one anywhere in its value (a URL, a `.netrc` line), is
 * dropped and the rest is kept as it was. `left` is names only: the key, or
 * `line N` for a line with no key (§25.5).
 */
export function withholdFromEnvFile(text: string): { text: string; left: string[] } {
  const left: string[] = [];
  const kept = text.split('\n').filter((line, i) => {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*[=:]\s*(.*)$/.exec(line);
    const hit = m ? isWithheldFromCloud(m[1]!, m[2]!) : carriesGithubToken(line) || carriesFlyToken(line);
    if (hit) left.push(m ? m[1]! : `line ${i + 1}`);
    return !hit;
  });
  return { text: kept.join('\n'), left: [...new Set(left)] };
}
