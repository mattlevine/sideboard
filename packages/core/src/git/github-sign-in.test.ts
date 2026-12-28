/**
 * Sideboard's copy of the GitHub sign-in follows the person's real `gh` login.
 * Runs against a fake `gh` and `git` on PATH: no real token, keyring or network.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { GITHUB_SIGN_IN_NEEDED, formatGhLandError } from './gh-errors.js';
import {
  gitWithGithubToken,
  resetGithubAgentTokenMemo,
  resolveGithubAgentToken,
  warmGithubAgentAuth,
} from './git-auth-mode.js';
import {
  githubCredentialHelperGitConfig,
  githubCredentialStorePath,
  githubGhConfigDir,
  materializeGithubAgentAuth,
  readCachedGithubToken,
} from './github-agent-auth.js';
import { guardStoreDir } from '../store/test-store-guard.js';
import { gh, git, resolveGhAuthToken } from './run.js';

/** `gh auth token` prints $GH_CONFIG_DIR/fake-token; `gh api` checks hosts.yml against $FAKE_GOOD. */
const FAKE_GH = `#!/bin/sh
echo "gh $*" >> "$FAKE_LOG"
if [ "$1 $2" = "auth token" ]; then
  [ -f "$GH_CONFIG_DIR/fake-token" ] || { echo "no oauth token found for github.com" >&2; exit 1; }
  cat "$GH_CONFIG_DIR/fake-token"
  exit 0
fi
if grep -q "oauth_token: $(cat "$FAKE_GOOD")\\$" "$GH_CONFIG_DIR/hosts.yml" 2>/dev/null; then
  echo me
  exit 0
fi
echo "gh: Bad credentials (HTTP 401)" >&2
exit 1
`;

/** Accepts the good token from a header or the store; erases a rejected stored one, as git does. */
const FAKE_GIT = `#!/bin/sh
echo "git $*" >> "$FAKE_LOG"
good=$(cat "$FAKE_GOOD")
basic=$(printf 'x-access-token:%s' "$good" | base64)
case "$*" in
  *"Authorization: Basic $basic"*) exit 0 ;;
  *http.extraHeader=*) ;;
  *) grep -q ":$good@github.com" "$FAKE_STORE" 2>/dev/null && exit 0; : > "$FAKE_STORE" ;;
esac
echo "fatal: Authentication failed for 'https://github.com/acme/app.git/'" >&2
exit 128
`;

describe.skipIf(process.platform === 'win32')('GitHub sign-in copy', () => {
  const saved = { ...process.env };
  let root: string;
  // Each test deletes this folder. In a run that skipped test setup it is the person's gh login.
  const userDir = () => guardStoreDir(join(homedir(), '.config', 'gh'));

  /** `gh auth login`: a new keyring token and a rewritten hosts.yml. */
  function login(token: string, at = Date.now()): void {
    mkdirSync(userDir(), { recursive: true });
    writeFileSync(join(userDir(), 'fake-token'), `${token}\n`);
    writeFileSync(join(userDir(), 'hosts.yml'), 'github.com:\n    user: me\n');
    utimesSync(join(userDir(), 'hosts.yml'), at / 1000, at / 1000);
  }
  /** A login that predates everything Sideboard has read. */
  const oldLogin = (token: string) => login(token, Date.now() - 60_000);
  const accepts = (token: string) => writeFileSync(process.env.FAKE_GOOD!, token);
  const calls = (prefix: string) =>
    readFileSync(process.env.FAKE_LOG!, 'utf8')
      .split('\n')
      .filter((line) => line.startsWith(prefix)).length;
  const storeEnv = () => {
    const entries = githubCredentialHelperGitConfig();
    return Object.fromEntries([
      ['GIT_CONFIG_COUNT', String(entries.length)],
      ...entries.flatMap((entry, i) => [
        [`GIT_CONFIG_KEY_${i}`, entry.key],
        [`GIT_CONFIG_VALUE_${i}`, entry.value],
      ]),
    ]) as Record<string, string>;
  };

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'sideboard-sign-in-'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    for (const [name, body] of [['gh', FAKE_GH], ['git', FAKE_GIT]] as const) {
      writeFileSync(join(bin, name), body);
      chmodSync(join(bin, name), 0o755);
    }
    // Homebrew dirs are listed so ensureAgentPath does not put them ahead of the fakes.
    process.env.PATH = [bin, '/opt/homebrew/bin', '/usr/local/bin', saved.PATH].join(delimiter);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    rmSync(userDir(), { recursive: true, force: true });
    rmSync(join(root, 'auth'), { recursive: true, force: true });
    delete process.env.GH_CONFIG_DIR;
    process.env.SIDEBOARD_GIT_AUTH_DIR = join(root, 'auth');
    process.env.FAKE_LOG = join(root, 'calls.log');
    process.env.FAKE_GOOD = join(root, 'good');
    process.env.FAKE_STORE = githubCredentialStorePath();
    writeFileSync(process.env.FAKE_LOG, '');
    resetGithubAgentTokenMemo();
  });

  afterAll(() => {
    process.env = saved;
    resetGithubAgentTokenMemo();
    rmSync(root, { recursive: true, force: true });
  });

  it('reads the real login, even in a child whose GH_CONFIG_DIR is the copy', async () => {
    materializeGithubAgentAuth('gho_stale');
    oldLogin('gho_real');
    process.env.GH_CONFIG_DIR = githubGhConfigDir();
    await expect(resolveGhAuthToken(root)).resolves.toBe('gho_real');
  });

  it('replaces a stale copy from the real login on a forced warm', async () => {
    oldLogin('gho_real');
    materializeGithubAgentAuth('gho_stale');
    await warmGithubAgentAuth({ cwd: root, force: true });
    expect(readCachedGithubToken()).toBe('gho_real');
    expect(readFileSync(githubCredentialStorePath(), 'utf8')).toContain(':gho_real@');
  });

  /** A new MCP / CLI process: same files, no memo. */
  const newProcess = () => resetGithubAgentTokenMemo();
  /** The keyring answers again (or with another token); hosts.yml is untouched. */
  const keyring = (token: string | null) => {
    const file = join(userDir(), 'fake-token');
    if (token) writeFileSync(file, `${token}\n`);
    else rmSync(file, { force: true });
  };
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const HOUR = 60 * 60 * 1000;

  it('starts a new process from the copy without asking the keyring', async () => {
    oldLogin('gho_real');
    await warmGithubAgentAuth({ cwd: root, force: true });
    newProcess();
    await expect(resolveGithubAgentToken('auto', root)).resolves.toBe('gho_real');
    expect(calls('gh auth token')).toBe(1);
  });

  it('re-reads 12 hours after the last real read, however often the copy is rewritten', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    oldLogin('gho_first');
    await warmGithubAgentAuth({ cwd: root, force: true });
    keyring('gho_second');

    later(11 * HOUR);
    materializeGithubAgentAuth('gho_first'); // a spawn or a successful push
    newProcess();
    await expect(resolveGithubAgentToken('auto', root)).resolves.toBe('gho_first');

    later(2 * HOUR);
    materializeGithubAgentAuth('gho_first');
    await expect(resolveGithubAgentToken('auto', root)).resolves.toBe('gho_second');
  });

  it('follows `gh auth switch` in a new process even after the copy was rewritten', async () => {
    oldLogin('gho_first');
    await warmGithubAgentAuth({ cwd: root, force: true });
    login('gho_second', Date.now() + 5_000);
    materializeGithubAgentAuth('gho_first');
    utimesSync(githubCredentialStorePath(), Date.now() / 1000 + 10, Date.now() / 1000 + 10);
    newProcess();
    await expect(resolveGithubAgentToken('auto', root)).resolves.toBe('gho_second');
  });

  it('does not trust a copy that holds a token it did not read', async () => {
    oldLogin('gho_real');
    await warmGithubAgentAuth({ cwd: root, force: true });
    materializeGithubAgentAuth('ghp_from_elsewhere');
    newProcess();
    await expect(resolveGithubAgentToken('auto', root)).resolves.toBe('gho_real');
  });

  it('asks again after a minute when the keyring could not be read', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    oldLogin('gho_real');
    keyring(null); // locked
    await expect(resolveGithubAgentToken('auto', root)).resolves.toBeNull();
    keyring('gho_real');
    await expect(resolveGithubAgentToken('auto', root)).resolves.toBeNull();
    expect(calls('gh auth token')).toBe(1);
    later(61_000);
    await expect(resolveGithubAgentToken('auto', root)).resolves.toBe('gho_real');
  });

  it('keeps the old copy when the keyring cannot be read during a refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    oldLogin('gho_real');
    accepts('gho_real');
    materializeGithubAgentAuth('gho_revoked');
    keyring(null);
    const failed = await gh(['api', 'user'], root, { reject: false });
    expect(failed.stderr).toBe(GITHUB_SIGN_IN_NEEDED);
    expect(readCachedGithubToken()).toBe('gho_revoked');

    keyring('gho_real');
    later(61_000);
    await expect(gh(['api', 'user'], root)).resolves.toMatchObject({ stdout: 'me' });
  });

  it('follows a new `gh auth login` without waiting for a 401', async () => {
    oldLogin('gho_first');
    await expect(resolveGithubAgentToken('auto', root)).resolves.toBe('gho_first');
    await expect(resolveGithubAgentToken('auto', root)).resolves.toBe('gho_first');
    expect(calls('gh auth token')).toBe(1);
    login('gho_second', Date.now() + 5_000);
    await expect(resolveGithubAgentToken('auto', root)).resolves.toBe('gho_second');
  });

  it('drops the copy after `gh auth logout`', async () => {
    materializeGithubAgentAuth('gho_old');
    mkdirSync(userDir(), { recursive: true });
    writeFileSync(join(userDir(), 'hosts.yml'), '{}\n');
    await warmGithubAgentAuth({ cwd: root, force: true });
    expect(existsSync(githubCredentialStorePath())).toBe(false);
  });

  it('refreshes once and retries once on a 401', async () => {
    oldLogin('gho_real');
    accepts('gho_real');
    materializeGithubAgentAuth('gho_revoked');
    const result = await gh(['api', 'user'], root);
    expect(result.stdout).toBe('me');
    expect(calls('gh api')).toBe(2);
    expect(calls('gh auth token')).toBe(1);
    expect(readCachedGithubToken()).toBe('gho_real');
  });

  it('says sign-in is needed when the real login is bad too, without looping', async () => {
    oldLogin('gho_also_bad');
    accepts('gho_good');
    materializeGithubAgentAuth('gho_revoked');

    const error = await gh(['api', 'user'], root).catch((e: Error) => e);
    expect((error as Error).message).toContain(GITHUB_SIGN_IN_NEEDED);
    expect((error as Error).message).not.toContain('401');
    expect(formatGhLandError((error as Error).message)).toBe(GITHUB_SIGN_IN_NEEDED);
    expect(calls('gh api')).toBe(2);
    expect(calls('gh auth token')).toBe(1);

    const again = await gh(['api', 'user'], root, { reject: false });
    expect(again.stderr).toBe(GITHUB_SIGN_IN_NEEDED);
    expect(calls('gh api')).toBe(3);
    expect(calls('gh auth token')).toBe(1);

    // Signing in again recovers by itself.
    login('gho_good', Date.now() + 5_000);
    await expect(gh(['api', 'user'], root)).resolves.toMatchObject({ stdout: 'me' });
  });

  it('does not retry when there is no real login left', async () => {
    mkdirSync(userDir(), { recursive: true });
    writeFileSync(join(userDir(), 'hosts.yml'), '{}\n'); // `gh auth logout`
    materializeGithubAgentAuth('gho_revoked');
    accepts('gho_good');
    const result = await gh(['api', 'user'], root, { reject: false });
    expect(result.stderr).toBe(GITHUB_SIGN_IN_NEEDED);
    expect(calls('gh api')).toBe(1);
    expect(readCachedGithubToken()).toBeNull();
  });

  it('retries a git call that used the credential store', async () => {
    oldLogin('gho_real');
    accepts('gho_real');
    materializeGithubAgentAuth('gho_revoked');
    await expect(git(['push'], root, { env: storeEnv() })).resolves.toMatchObject({ exitCode: 0 });
    expect(calls('git ')).toBe(2);
    expect(calls('gh auth token')).toBe(1);
  });

  it('re-reads the real login after an agent’s own git was rejected', async () => {
    oldLogin('gho_revoked');
    await resolveGithubAgentToken('auto', root);
    materializeGithubAgentAuth('gho_revoked');
    oldLogin('gho_real');
    writeFileSync(githubCredentialStorePath(), ''); // git's store helper erased it
    await expect(resolveGithubAgentToken('auto', root)).resolves.toBe('gho_real');
  });

  it('retries a header push with the new token', async () => {
    oldLogin('gho_real');
    accepts('gho_real');
    materializeGithubAgentAuth('gho_revoked');
    const result = await gitWithGithubToken(['push'], root, 'gho_revoked');
    expect(result.exitCode).toBe(0);
    expect(calls('gh auth token')).toBe(1);
  });

  it('gives the clear git error for a header push when the real login is bad', async () => {
    oldLogin('gho_also_bad');
    accepts('gho_good');
    materializeGithubAgentAuth('gho_revoked');
    const result = await gitWithGithubToken(['push'], root, 'gho_revoked');
    expect(result.stderr).toBe(GITHUB_SIGN_IN_NEEDED);
    // bearer + Basic, then once more with what the real login gave.
    expect(calls('git ')).toBe(4);
    expect(calls('gh auth token')).toBe(1);
  });
});
