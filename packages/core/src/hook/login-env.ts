import { execa } from 'execa';
import { withoutSavedValues } from '../store/env-scope.js';

/**
 * Capture a login-shell environment (Conductor-style) so non-interactive
 * scripts see PATH / nvm / asdf / etc. Falls back to `process.env`. Saved
 * Settings → Environment values are kept out of the shell and the cache;
 * `buildWorkspaceScriptEnv` resolves them per spawn.
 */
let cachedLoginEnv: NodeJS.ProcessEnv | null = null;

export async function captureLoginEnv(): Promise<NodeJS.ProcessEnv> {
  if (cachedLoginEnv) return { ...cachedLoginEnv };
  const base = withoutSavedValues(process.env);
  const shell =
    process.env.SHELL?.trim() ||
    (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
  try {
    const result = await execa(shell, ['-l', '-c', 'env -0'], {
      env: base,
      extendEnv: false,
      reject: false,
      timeout: 5_000,
    });
    if (result.exitCode === 0 && result.stdout) {
      const env: NodeJS.ProcessEnv = { ...base };
      for (const entry of result.stdout.split('\0')) {
        if (!entry) continue;
        const eq = entry.indexOf('=');
        if (eq <= 0) continue;
        const key = entry.slice(0, eq);
        const value = entry.slice(eq + 1);
        if (key) env[key] = value;
      }
      cachedLoginEnv = env;
      return { ...env };
    }
  } catch {
    // fall through
  }
  cachedLoginEnv = base;
  return { ...cachedLoginEnv };
}
