import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The first boot of a workspace volume clones its repo (docs/system/self-hosted-cloud.md
 * §7): as uid `agent`, through the egress proxy (github.com is on the
 * allowlist), with the project's GitHub token from that launch's env. The
 * vault releases it only under the preview rules (§2.5: the project's own
 * key, confirmed cloud-only). The token is never on a command line or on the
 * volume: git's credential helper is a shell function, given on the command
 * line for this one command, that prints `$GH_TOKEN` (or `$GITHUB_TOKEN`)
 * from the environment. Recovery (a new volume) runs the same clone.
 */

export const DEFAULT_GIT_BASE = 'https://github.com/';

export function needsClone(checkoutDir: string): boolean {
  return !existsSync(join(checkoutDir, '.git')) && (!existsSync(checkoutDir) || readdirSync(checkoutDir).length === 0);
}

export function cloneArgv(input: { repo: string; branch: string; checkoutDir: string; gitBase?: string }): string[] {
  const url = `${input.gitBase ?? DEFAULT_GIT_BASE}${input.repo}.git`;
  const helper = '!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=${GH_TOKEN:-$GITHUB_TOKEN}"; }; f';
  return [
    'git',
    '-c',
    'credential.helper=',
    '-c',
    `credential.helper=${helper}`,
    'clone',
    ...(input.branch ? ['--branch', input.branch] : []),
    '--',
    url,
    input.checkoutDir,
  ];
}
