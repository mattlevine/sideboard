/**
 * GitHub auth for agent children without putting a token in their environment.
 *
 * Warm once at app start (`gh auth token` may unlock the Keychain). After that,
 * agents get a git credential-store file + an isolated `GH_CONFIG_DIR` so
 * `git`/`gh` work and never call osxkeychain. Tokens stay on disk at 0600,
 * not in `GH_TOKEN` / `http.extraHeader` / the prompt.
 */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { guardStoreDir } from '../store/test-store-guard.js';

/** Override in tests. Default avoids spaces so git `credential.helper` argv stays one token. */
export function githubAgentAuthDir(): string {
  return guardStoreDir(process.env.SIDEBOARD_GIT_AUTH_DIR?.trim() || join(homedir(), '.sideboard-git-auth'));
}

export function githubCredentialStorePath(): string {
  return join(githubAgentAuthDir(), 'git-credentials');
}

export function githubGhConfigDir(): string {
  return join(githubAgentAuthDir(), 'gh');
}

function writePrivateFile(file: string, body: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try {
    chmodSync(dirname(file), 0o700);
  } catch {
    /* best-effort on platforms that ignore chmod */
  }
  writeFileSync(file, body, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    /* ignore */
  }
}

/** `git-credential-store` line. Token is URL-encoded so `@` / `:` cannot break the URL. */
export function gitCredentialStoreContents(token: string): string {
  return `https://x-access-token:${encodeURIComponent(token)}@github.com\n`;
}

/** Isolated gh hosts.yml so `gh` does not read the login Keychain. */
export function ghHostsYml(token: string, user = 'x-access-token'): string {
  const u = user.replace(/[^A-Za-z0-9._-]/g, '') || 'x-access-token';
  return [
    'github.com:',
    '    git_protocol: https',
    `    user: ${u}`,
    `    oauth_token: ${token}`,
    '    users:',
    `        ${u}:`,
    `            oauth_token: ${token}`,
    '',
  ].join('\n');
}

export function materializeGithubAgentAuth(token: string, user?: string): void {
  const trimmed = token.trim();
  if (!trimmed) return;
  const root = githubAgentAuthDir();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  try {
    chmodSync(root, 0o700);
  } catch {
    /* ignore */
  }
  writePrivateFile(githubCredentialStorePath(), gitCredentialStoreContents(trimmed));
  const ghDir = githubGhConfigDir();
  mkdirSync(ghDir, { recursive: true, mode: 0o700 });
  writePrivateFile(join(ghDir, 'hosts.yml'), ghHostsYml(trimmed, user));
  writePrivateFile(join(ghDir, 'config.yml'), 'git_protocol: https\nprompt: disabled\n');
}

export function githubAgentAuthReady(): boolean {
  return existsSync(githubCredentialStorePath()) && existsSync(join(githubGhConfigDir(), 'hosts.yml'));
}

/**
 * Indexed git-config entries: disable osxkeychain, then use our store file.
 * Does not embed the token in env.
 */
export function githubCredentialHelperGitConfig(): Array<{ key: string; value: string }> {
  const file = githubCredentialStorePath();
  return [
    { key: 'credential.helper', value: '' },
    { key: 'credential.helper', value: `store --file=${file}` },
  ];
}

/** Non-secret env so `gh` uses the warmed config dir. */
export function githubGhConfigEnv(): Record<string, string> {
  const own = process.env.GH_CONFIG_DIR?.trim();
  return {
    GH_CONFIG_DIR: githubGhConfigDir(),
    GH_PROMPT_DISABLED: '1',
    // A child (MCP) still has to find the person's own gh config dir.
    ...(own && resolve(own) !== resolve(githubGhConfigDir())
      ? { SIDEBOARD_USER_GH_CONFIG_DIR: own }
      : {}),
  };
}

/** The person's own gh config dir — never the copy above, even inside an agent child. */
export function userGhConfigDir(): string {
  const isolated = resolve(githubGhConfigDir());
  for (const value of [process.env.GH_CONFIG_DIR, process.env.SIDEBOARD_USER_GH_CONFIG_DIR]) {
    const dir = value?.trim();
    if (dir && resolve(dir) !== isolated) return dir;
  }
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  if (xdg) return join(xdg, 'gh');
  const appData = process.env.APPDATA?.trim();
  if (process.platform === 'win32' && appData) return join(appData, 'GitHub CLI');
  return join(homedir(), '.config', 'gh');
}

function userGhHostsPath(): string {
  return join(userGhConfigDir(), 'hosts.yml');
}

/** True when `gh auth login` / `logout` / `switch` wrote the person's config after `sinceMs`. */
export function userGhLoginChangedSince(sinceMs: number): boolean {
  try {
    return statSync(userGhHostsPath()).mtimeMs > sinceMs;
  } catch {
    return false;
  }
}

/** True when the person's gh config exists and no longer lists github.com. */
export function userGhSignedOut(): boolean {
  try {
    return !/^["']?github\.com["']?:/m.test(readFileSync(userGhHostsPath(), 'utf8'));
  } catch {
    return false;
  }
}

/** Token in Sideboard's copy, or null when there is no copy. */
export function readCachedGithubToken(): string | null {
  try {
    const hosts = readFileSync(join(githubGhConfigDir(), 'hosts.yml'), 'utf8');
    return hosts.match(/oauth_token:\s*(\S+)/)?.[1] ?? null;
  } catch {
    return null;
  }
}

function readStampPath(): string {
  return join(githubAgentAuthDir(), 'read-at');
}

function tokenDigest(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Record that `token` came from the person's real sign-in at `at`. The copy's
 * own mtime cannot say this: every spawn and successful push rewrites it.
 */
export function stampGithubAuthRead(token: string, at: number): void {
  writePrivateFile(readStampPath(), `${at} ${tokenDigest(token)}\n`);
}

/** Forget when the copy was read, so no process trusts it without asking again. */
export function forgetGithubAuthRead(): void {
  rmSync(readStampPath(), { force: true });
}

/** The copy's token and when it was read from the real sign-in; null if unknown. */
export function stampedGithubAuth(): { token: string; readAt: number } | null {
  const token = readCachedGithubToken();
  if (!token) return null;
  try {
    const [at, digest] = readFileSync(readStampPath(), 'utf8').trim().split(' ');
    const readAt = Number(at);
    return Number.isFinite(readAt) && digest === tokenDigest(token) ? { token, readAt } : null;
  } catch {
    return null;
  }
}

/**
 * git's `store` helper erases a credential GitHub rejected, so a store with no
 * github.com line means an agent's own `git` got a 401 with the copy.
 */
export function cachedGithubAuthRejected(): boolean {
  try {
    return !readFileSync(githubCredentialStorePath(), 'utf8').includes('@github.com');
  } catch {
    return false;
  }
}

/** True when a child with this env authenticates git from Sideboard's copy. */
export function envUsesGithubCredentialStore(env: Record<string, string | undefined>): boolean {
  const helper = `store --file=${githubCredentialStorePath()}`;
  return Object.entries(env).some(
    ([key, value]) => /^GIT_CONFIG_VALUE_\d+$/.test(key) && value === helper,
  );
}

/** Drop Sideboard's copy (never the person's own gh login). */
export function clearGithubAgentAuth(): void {
  for (const file of [githubCredentialStorePath(), join(githubGhConfigDir(), 'hosts.yml')]) {
    rmSync(file, { force: true });
  }
  forgetGithubAuthRead();
}

