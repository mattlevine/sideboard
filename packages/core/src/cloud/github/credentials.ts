import { isGithubHost } from '../workspace/wire.js';

/**
 * What counts as a GitHub credential (docs/system/self-hosted-cloud.md §2.5,
 * S4): none of the person's reaches a workspace. Known names are withheld
 * whatever they hold, and any other value holding a GitHub token is withheld
 * too (a `.netrc`, a remote URL, a registry token that is really a PAT).
 */

const TOKEN_NAME = /^(GH|GITHUB)(_[A-Z0-9]+)*_(TOKEN|PAT)$|^(GH|GITHUB)_PAT$/;
/** GitHub's prefixed token formats: classic and fine-grained PATs, OAuth, user, installation and refresh tokens. */
const TOKEN_VALUE = /gh[pousr]_[A-Za-z0-9_.-]{16,}|github_pat_[A-Za-z0-9_]{20,}/;

export const carriesGithubToken = (text: string): boolean => TOKEN_VALUE.test(text);

export function isGithubCredential(name: string, value: string): boolean {
  return TOKEN_NAME.test(name.toUpperCase()) || carriesGithubToken(value);
}

export const GITHUB_CREDENTIAL_REASON = 'a GitHub token is never sent to the cloud: the cloud host’s GitHub App makes its own (Settings → Cloud)';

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
