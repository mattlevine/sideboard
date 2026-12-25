import { execa, type ExecaError } from 'execa';
import { ensureAgentPath } from '../agents/path.js';
import { stripNestedElectronEnv } from '../hook/nested-electron-env.js';
import { isGithubBadCredentials, isGithubGitAuthError } from './gh-errors.js';
import {
  envUsesGithubCredentialStore,
  githubAgentAuthReady,
  githubGhConfigEnv,
  readCachedGithubToken,
  userGhConfigDir,
} from './github-agent-auth.js';
import { clearStaleIndexLocks, isIndexLockError } from './stale-lock.js';

export async function run(
  file: string,
  args: string[],
  opts?: {
    cwd?: string;
    reject?: boolean;
    env?: Record<string, string>;
    /** Kill the child after this many ms (execa `timeout`). */
    timeoutMs?: number;
  },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  // GUI Electron often starts without Homebrew — ensure git/gh resolve.
  ensureAgentPath();
  try {
    const result = await execa(file, args, {
      cwd: opts?.cwd,
      env: { ...stripNestedElectronEnv(process.env), ...opts?.env },
      reject: opts?.reject ?? true,
      ...(opts?.timeoutMs != null ? { timeout: opts.timeoutMs } : {}),
    });
    return {
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      exitCode: result.exitCode ?? 0,
    };
  } catch (err) {
    const e = err as ExecaError;
    if (opts?.reject === false) {
      return {
        stdout: String(e.stdout ?? ''),
        stderr: String(e.stderr ?? ''),
        exitCode: e.exitCode ?? 1,
      };
    }
    throw err;
  }
}

/** Resolve gitdir + git-common-dir so a stale `index.lock` can be found and removed. */
export async function resolveGitDirsForLockRecovery(
  cwd: string,
  env: Record<string, string> = {},
): Promise<string[]> {
  const dirs = new Set<string>();
  const [gitDir, commonDir] = await Promise.all([
    run('git', ['rev-parse', '--absolute-git-dir'], { cwd, reject: false, env, timeoutMs: 5_000 }),
    run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd,
      reject: false,
      env,
      timeoutMs: 5_000,
    }),
  ]);
  if (gitDir.exitCode === 0 && gitDir.stdout.trim()) dirs.add(gitDir.stdout.trim());
  if (commonDir.exitCode === 0 && commonDir.stdout.trim()) dirs.add(commonDir.stdout.trim());
  return [...dirs];
}

export async function git(
  args: string[],
  cwd: string,
  opts?: {
    reject?: boolean;
    env?: Record<string, string>;
    /** Passed as `git -c key=value` (e.g. authenticated HTTPS via http.extraHeader). */
    config?: Record<string, string>;
    /** Kill after this many ms — critical for MCP so a stuck fetch cannot pin the stdio server. */
    timeoutMs?: number;
  },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const prefix: string[] = [];
  if (opts?.config) {
    for (const [key, value] of Object.entries(opts.config)) {
      if (!key) continue;
      prefix.push('-c', `${key}=${value}`);
    }
  }
  // An auth header stands alone: with a credential helper still set, git would
  // erase the stored copy when GitHub rejects the header.
  if (opts?.config?.['http.extraHeader']) prefix.push('-c', 'credential.helper=');
  const gitArgs = ['--no-pager', ...prefix, ...args];
  const env = {
    // Never block forever on a credential/SSH prompt inside MCP / Electron.
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: process.env.GIT_ASKPASS || 'echo',
    SSH_ASKPASS: process.env.SSH_ASKPASS || 'echo',
    GIT_SSH_COMMAND:
      process.env.GIT_SSH_COMMAND ||
      'ssh -o BatchMode=yes -o ConnectTimeout=15',
    GCM_INTERACTIVE: 'never',
    GH_PROMPT_DISABLED: '1',
    ...opts?.env,
  };

  const attempt = () => gitWithLockRecovery(gitArgs, cwd, env, opts?.timeoutMs);
  // Explicit-header calls handle their own 401 (github-sign-in `gitWithGithubToken`).
  const fromCopy =
    !opts?.config?.['http.extraHeader'] &&
    envUsesGithubCredentialStore({ ...process.env, ...env });
  const used = fromCopy ? readCachedGithubToken() : null;
  let result = await attempt();
  if (fromCopy && result.exitCode !== 0 && isGithubGitAuthError(result.stderr)) {
    const { retryRejectedGithubSignIn } = await import('./github-sign-in.js');
    result = await retryRejectedGithubSignIn({
      cwd,
      used,
      first: result,
      again: attempt,
      rejected: isGithubGitAuthError,
    });
  }

  if ((opts?.reject ?? true) && result.exitCode !== 0) {
    throw new Error(
      `Command failed with exit code ${result.exitCode}: git ${gitArgs.join(' ')}\n${result.stderr}`,
    );
  }
  return result;
}

async function gitWithLockRecovery(
  gitArgs: string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number | undefined,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const result = await run('git', gitArgs, { cwd, reject: false, timeoutMs, env });

  // A crashed/OOM-killed git child (agent commit, Sideboard push/land) can leave
  // index.lock behind, which blocks every further git command — Sideboard's own
  // actions and the user's own terminal git alike. If the lock is old enough to
  // be abandoned rather than in active use, clear it and retry once.
  if (result.exitCode !== 0 && isIndexLockError(result.stderr)) {
    const gitDirs = await resolveGitDirsForLockRecovery(cwd, env);
    const cleared = clearStaleIndexLocks(gitDirs);
    if (cleared.length > 0) {
      return run('git', gitArgs, { cwd, reject: false, timeoutMs, env });
    }
  }
  return result;
}

/** Origin CLI (`origin`). Non-interactive; Cursor repos use this instead of `gh`. */
export async function originCli(
  args: string[],
  cwd: string,
  opts?: { reject?: boolean; timeoutMs?: number },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return run('origin', args, {
    cwd,
    reject: opts?.reject,
    timeoutMs: opts?.timeoutMs,
    env: {
      GIT_TERMINAL_PROMPT: '0',
      NO_COLOR: '1',
    },
  });
}

export async function gh(
  args: string[],
  cwd: string,
  opts?: { reject?: boolean; timeoutMs?: number },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const fromCopy = githubAgentAuthReady();
  // Isolated hosts.yml uses git_protocol: https so `gh pr create` does not
  // shell out over SSH when Settings → Git is SSH (ask_git in Electron).
  const env = {
    GH_PROMPT_DISABLED: '1',
    GIT_TERMINAL_PROMPT: '0',
    ...(fromCopy ? githubGhConfigEnv() : {}),
  };
  let thrown: unknown;
  const attempt = async () => {
    thrown = undefined;
    try {
      return await run('gh', args, { cwd, reject: opts?.reject, timeoutMs: opts?.timeoutMs, env });
    } catch (error) {
      thrown = error;
      const e = error as ExecaError;
      return {
        stdout: String(e.stdout ?? ''),
        stderr: String(e.stderr ?? ''),
        exitCode: e.exitCode ?? 1,
      };
    }
  };
  const used = fromCopy ? readCachedGithubToken() : null;
  let result = await attempt();
  if (fromCopy && result.exitCode !== 0 && isGithubBadCredentials(result.stderr)) {
    const { retryRejectedGithubSignIn } = await import('./github-sign-in.js');
    result = await retryRejectedGithubSignIn({
      cwd,
      used,
      first: result,
      again: attempt,
      rejected: isGithubBadCredentials,
    });
    if (result.exitCode !== 0 && (opts?.reject ?? true)) {
      throw new Error(
        `Command failed with exit code ${result.exitCode}: gh ${args.join(' ')}\n${result.stderr}`,
      );
    }
    return result;
  }
  if (thrown) throw thrown;
  return result;
}

/**
 * The person's real `gh` sign-in (their config dir / keyring), for HTTPS git.
 * Never Sideboard's copy: reading that back kept a revoked token alive forever.
 * May unlock the Keychain — spawns go through the memo in github-sign-in.
 */
export async function resolveGhAuthToken(cwd: string): Promise<string | null> {
  const result = await run('gh', ['auth', 'token'], {
    cwd,
    reject: false,
    timeoutMs: 8_000,
    env: { GH_PROMPT_DISABLED: '1', GH_CONFIG_DIR: userGhConfigDir() },
  });
  if (result.exitCode !== 0) return null;
  const token = result.stdout.trim();
  return token || null;
}
