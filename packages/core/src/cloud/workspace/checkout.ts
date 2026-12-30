import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { identityConfig } from '../git-identity.js';
import type { GitIdentity } from '../mirror-wire.js';

/**
 * The first boot of a workspace volume clones its repo (docs/system/self-hosted-cloud.md
 * §7): as uid `agent`, through the egress proxy (github.com is on the
 * allowlist), with the project's GitHub token from that launch's env. The
 * vault releases it only under the preview rules (§2.5: the project's own
 * key, confirmed cloud-only). The token is never on a command line or on the
 * volume: git's credential helper is a shell function, given on the command
 * line for this one command, that prints `$GH_TOKEN` (or `$GITHUB_TOKEN`)
 * from the environment. The helper is set for the git host's origin only, so a
 * redirect or another URL is never handed the token. Recovery (a new volume)
 * runs the same clone.
 */

export const DEFAULT_GIT_BASE = 'https://github.com/';

export function needsClone(checkoutDir: string): boolean {
  return !existsSync(join(checkoutDir, '.git')) && (!existsSync(checkoutDir) || readdirSync(checkoutDir).length === 0);
}

/** The `-c` value that lets one git command answer the git host's origin, and no other, from the launch env. */
export function gitHelperConfig(base: string): string {
  const helper = '!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=${GH_TOKEN:-$GITHUB_TOKEN}"; }; f';
  const scope = /^https?:\/\/[^/]+/.exec(base)?.[0];
  return `credential.${scope ? `${scope}.` : ''}helper=${helper}`;
}

export function cloneArgv(input: { repo: string; branch: string; checkoutDir: string; gitBase?: string; identity?: GitIdentity }): string[] {
  const base = input.gitBase ?? DEFAULT_GIT_BASE;
  return [
    'git',
    '-c',
    'credential.helper=',
    '-c',
    gitHelperConfig(base),
    'clone',
    // Into the new checkout's own config (git-identity.ts).
    ...identityConfig(input.identity ?? {}).flatMap(([key, held]) => (held === undefined ? [] : ['--config', `${key}=${held}`])),
    ...(input.branch ? ['--branch', input.branch] : []),
    '--',
    `${base}${input.repo}.git`,
    input.checkoutDir,
  ];
}
