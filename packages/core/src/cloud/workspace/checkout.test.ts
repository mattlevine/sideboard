import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { cloneArgv } from './checkout.js';

/**
 * With open egress a redirect or another URL can name any host, so the clone's
 * helper answers for the git host's origin only. Real `git credential fill`,
 * with the same `-c` settings the clone runs with.
 */
describe('the clone’s credential helper', () => {
  const argv = cloneArgv({ repo: 'owner/repo', branch: 'main', checkoutDir: '/tmp/x' });
  const config = argv.slice(1, argv.indexOf('clone'));
  const fill = (protocol: string, host: string) =>
    spawnSync('git', [...config, 'credential', 'fill'], {
      input: `protocol=${protocol}\nhost=${host}\n\n`,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, GH_TOKEN: 'canary-token', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    }).stdout;

  it('gives the token to https://github.com', () => {
    expect(fill('https', 'github.com')).toContain('password=canary-token');
  });

  it.each([
    ['https', 'evil.example'],
    ['https', 'github.com.evil.example'],
    ['https', 'gist.github.com'],
    ['https', 'github.com:8443'],
    ['http', 'github.com'],
  ])('gives nothing to %s://%s', (protocol, host) => {
    expect(fill(protocol, host)).not.toContain('canary-token');
  });
});
