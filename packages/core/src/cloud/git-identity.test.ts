import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gitIdentity, readGitIdentity, writeGitIdentity } from './git-identity.js';

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A repository where the only config git reads is `global` and its own: not this computer's. */
function mac(global: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'git-identity-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'gitconfig'), global);
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(dir, 'gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('EMAIL', undefined);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

describe('the git identity a takeover carries', () => {
  it('is the repo’s over the person’s, key by key', async () => {
    const repo = mac('[user]\n\tname = Mac Person\n\temail = person@example.invalid\n');
    execFileSync('git', ['config', 'user.email', 'work@example.invalid'], { cwd: repo });
    expect(await readGitIdentity(repo)).toEqual({ name: 'Mac Person', email: 'work@example.invalid' });
  });

  it('is nothing when neither is set, not what git would guess from the machine', async () => {
    expect(await readGitIdentity(mac(''))).toEqual({});
  });

  it('names an email-only setup as git does there, from the account', async () => {
    const repo = mac('[user]\n\temail = person@example.invalid\n');
    // This computer's account may have no full name; then git has none to give either.
    const own = spawnSync('git', ['var', 'GIT_AUTHOR_IDENT'], { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: undefined } });
    const name = own.status === 0 ? own.stdout.split(' <')[0] : undefined;
    expect(await readGitIdentity(repo)).toEqual({ ...(name ? { name } : {}), email: 'person@example.invalid' });
  });

  it('takes no name from the account where git may not', async () => {
    const repo = mac('[user]\n\temail = person@example.invalid\n\tuseConfigOnly = true\n');
    expect(await readGitIdentity(repo)).toEqual({ email: 'person@example.invalid' });
  });

  it('leaves a checkout written before with only what it is given now', async () => {
    const repo = mac('');
    const local = () => execFileSync('git', ['config', '--local', '--list'], { cwd: repo, encoding: 'utf8' }).split('\n').filter((l) => l.startsWith('user.'));
    const both = { name: 'Mac Person', email: 'person@example.invalid' };
    expect(await writeGitIdentity(repo, both)).toBe(true);
    expect(local()).toEqual(['user.name=Mac Person', 'user.email=person@example.invalid']);
    expect(await writeGitIdentity(repo, { name: 'Mac Person' })).toBe(true);
    expect(local()).toEqual(['user.name=Mac Person', 'user.useconfigonly=true']);
    expect(await writeGitIdentity(repo, {})).toBe(true);
    expect(local()).toEqual(['user.useconfigonly=true']);
    expect(await writeGitIdentity(repo, both)).toBe(true);
    expect(local()).toEqual(['user.name=Mac Person', 'user.email=person@example.invalid']);
  });

  it('keeps only strings a git config can hold', () => {
    expect(gitIdentity({ name: 'A\nB', email: 7, other: 'x' })).toEqual({});
    expect(gitIdentity(null)).toEqual({});
  });
});
