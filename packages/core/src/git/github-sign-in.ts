/**
 * The GitHub token Sideboard uses: read from the person's real sign-in (or the
 * Settings PAT), memoized, copied to disk for children (github-agent-auth), and
 * re-read when GitHub rejects it.
 */
import { getGithubGitAuthMode, getGithubPat, type GithubGitAuthMode } from '../store/app-settings.js';
import { GITHUB_SIGN_IN_NEEDED, isGithubGitAuthError } from './gh-errors.js';
import {
  cachedGithubAuthRejected,
  clearGithubAgentAuth,
  forgetGithubAuthRead,
  materializeGithubAgentAuth,
  readCachedGithubToken,
  stampedGithubAuth,
  stampGithubAuthRead,
  userGhLoginChangedSince,
  userGhSignedOut,
} from './github-agent-auth.js';
import { git, resolveGhAuthToken } from './run.js';

const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
let tokenMemo: {
  mode: GithubGitAuthMode;
  value: string | null;
  /** When the real sign-in was asked. */
  at: number;
  /** Ask again after this. */
  until: number;
} | null = null;
/** When re-reading the real sign-in last failed to fix a 401. */
let signInFailedAt: number | null = null;
let refreshing: Promise<boolean> | null = null;
/** Do not hit the Keychain again this soon unless `gh auth login` ran. */
const FAILED_SIGN_IN_BACKOFF_MS = 60_000;

function signInRecentlyFailed(): boolean {
  return (
    signInFailedAt !== null &&
    Date.now() - signInFailedAt < FAILED_SIGN_IN_BACKOFF_MS &&
    !userGhLoginChangedSince(signInFailedAt)
  );
}

function memoize(mode: GithubGitAuthMode, value: string | null, at: number, forMs: number): void {
  tokenMemo = { mode, value, at, until: Date.now() + forMs };
}

/**
 * Ask the person's real sign-in and memoize the answer. `read` is false when it
 * could not be asked (locked Keychain, timeout): the old copy stays in use and
 * the next call after the backoff asks again.
 */
async function readRealSignIn(
  mode: GithubGitAuthMode,
  cwd: string,
): Promise<{ value: string | null; read: boolean }> {
  const at = Date.now();
  let value: string | null = null;
  try {
    value = await resolveGhAuthToken(cwd);
  } catch {
    value = null;
  }
  if (value) {
    stampGithubAuthRead(value, at);
    memoize(mode, value, at, TOKEN_TTL_MS);
    return { value, read: true };
  }
  if (userGhSignedOut()) {
    clearGithubAgentAuth();
    memoize(mode, null, at, TOKEN_TTL_MS);
    return { value: null, read: true };
  }
  value = readCachedGithubToken();
  memoize(mode, value, at, FAILED_SIGN_IN_BACKOFF_MS);
  return { value, read: false };
}

/**
 * PAT, or the person's `gh` sign-in, resolved in the Sideboard parent (not the
 * agent). SSH mode still returns a gh token so `gh pr` works; git remotes stay
 * SSH.
 *
 * The `gh` token is memoized so spawns do not prompt the Keychain, and a new
 * process (MCP, CLI) starts from Sideboard's copy. Both are skipped, and the
 * real sign-in re-read, on `fresh` (app start), when `gh auth login` / `logout`
 * ran since, when the copy was rejected, or {@link TOKEN_TTL_MS} after the last
 * real read. A read that failed is retried after the backoff.
 */
export async function resolveGithubAgentToken(
  mode: GithubGitAuthMode,
  cwd: string,
  opts?: { fresh?: boolean },
): Promise<string | null> {
  // A settings read: never stale, never prompts. The memo still records the mode,
  // so switching back to `gh` re-reads instead of taking the PAT from the copy.
  if (mode === 'token') {
    const pat = getGithubPat();
    memoize(mode, pat, Date.now(), TOKEN_TTL_MS);
    return pat;
  }

  const rejected = cachedGithubAuthRejected() && !signInRecentlyFailed();
  if (rejected) forgetGithubAuthRead();
  if (!opts?.fresh && !rejected) {
    if (tokenMemo) {
      const { at, until } = tokenMemo;
      if (tokenMemo.mode === mode && Date.now() < until && !userGhLoginChangedSince(at)) {
        return tokenMemo.value;
      }
    } else {
      const copy = stampedGithubAuth();
      if (
        copy &&
        Date.now() - copy.readAt < TOKEN_TTL_MS &&
        !userGhLoginChangedSince(copy.readAt)
      ) {
        memoize(mode, copy.token, copy.readAt, copy.readAt + TOKEN_TTL_MS - Date.now());
        return copy.token;
      }
    }
  }

  const { value, read } = await readRealSignIn(mode, cwd);
  // The store stays empty until something rewrites it; do not ask on every spawn.
  if (rejected && !read) signInFailedAt = Date.now();
  return value;
}

/** Test helper — process-local token memo (avoids Keychain on every spawn). */
export function resetGithubAgentTokenMemo(): void {
  tokenMemo = null;
  signInFailedAt = null;
  refreshing = null;
}

/**
 * GitHub rejected `used`: read the real sign-in once and replace Sideboard's copy
 * with it (the old copy stays if it cannot be read). False when there is nothing
 * to retry with.
 */
async function refreshGithubSignIn(cwd: string, used: string | null): Promise<boolean> {
  const current = readCachedGithubToken();
  // Another call already replaced it.
  if (used && current && current !== used && !cachedGithubAuthRejected()) return true;

  let mode: GithubGitAuthMode;
  try {
    mode = getGithubGitAuthMode();
  } catch {
    mode = 'auto';
  }
  if (mode !== 'token' && signInRecentlyFailed()) return false;

  refreshing ??= (async () => {
    forgetGithubAuthRead();
    const { value, read } =
      mode === 'token'
        ? { value: getGithubPat(), read: true }
        : await readRealSignIn(mode, cwd);
    if (value && read) {
      materializeGithubAgentAuth(value);
      return true;
    }
    signInFailedAt = Date.now();
    return false;
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

type GithubCallResult = { stdout: string; stderr: string; exitCode: number };

/**
 * After a 401: re-read the real sign-in and run the call once more. A second
 * rejection becomes {@link GITHUB_SIGN_IN_NEEDED}; there is no further retry.
 */
export async function retryRejectedGithubSignIn(input: {
  cwd: string;
  /** Token the rejected call ran with. */
  used: string | null;
  first: GithubCallResult;
  again: () => Promise<GithubCallResult>;
  rejected: (stderr: string) => boolean;
}): Promise<GithubCallResult> {
  if (!(await refreshGithubSignIn(input.cwd, input.used))) {
    return { ...input.first, stderr: GITHUB_SIGN_IN_NEEDED };
  }
  const second = await input.again();
  if (second.exitCode === 0) {
    signInFailedAt = null;
    return second;
  }
  if (!input.rejected(second.stderr)) return second;
  signInFailedAt = Date.now();
  return { ...second, stderr: GITHUB_SIGN_IN_NEEDED };
}

/**
 * `git` over HTTPS with the token in a header: bearer, then Basic. When GitHub
 * rejects both, {@link retryRejectedGithubSignIn}.
 */
export async function gitWithGithubToken(
  args: string[],
  cwd: string,
  token: string,
  opts?: { env?: Record<string, string>; timeoutMs?: number },
): Promise<GithubCallResult> {
  const send = (header: string) =>
    git(args, cwd, {
      reject: false,
      env: opts?.env,
      timeoutMs: opts?.timeoutMs,
      config: { 'http.extraHeader': header },
    });
  const attempt = async (value: string) => {
    // AUTHORIZATION must be uppercase so git does not strip the header.
    const bearer = await send(`AUTHORIZATION: bearer ${value}`);
    if (bearer.exitCode === 0) return bearer;
    const basic = Buffer.from(`x-access-token:${value}`, 'utf8').toString('base64');
    const result = await send(`Authorization: Basic ${basic}`);
    return result.exitCode === 0
      ? result
      : { ...result, stderr: result.stderr || bearer.stderr || bearer.stdout };
  };

  const first = await attempt(token);
  if (first.exitCode === 0 || !isGithubGitAuthError(first.stderr)) return first;
  return retryRejectedGithubSignIn({
    cwd,
    used: token,
    first,
    again: () => attempt(readCachedGithubToken() ?? token),
    rejected: isGithubGitAuthError,
  });
}
