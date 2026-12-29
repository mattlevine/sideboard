/**
 * The environment a command automation runs with: what Sideboard hands an agent
 * turn in the chat that receives its output (`spawnAgentTurn`), minus the
 * agent CLI's own variables. Settings → Environment keys added after the person
 * last saved the automation are left out, so a key stored later (by anyone)
 * cannot change what an unattended command does.
 */
import { ensureAgentPath } from '../agents/path.js';
import { mergeAgentGitAuthEnv, resolveAgentGitAuthEnv } from '../git/git-auth-mode.js';
import { resolveGithubRepoSlug } from '../git/worktree.js';
import { sanitizeAgentHostEnv } from '../hook/agent-host-env.js';
import { applyWorktreePkgCacheEnv } from '../hook/worktree-pkg-cache.js';
import { SIDEBOARD_THREAD_ID_ENV } from '../mcp/profile.js';
import { loadAppSettings } from '../store/app-settings.js';
import { threadChildEnv } from '../store/env-scope.js';
import { isOrchestratorThread } from '../store/global-workspace.js';
import type { Thread } from '../types/thread.js';

const GIT_TIMEOUT_MS = 8_000;

function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

export async function commandEnv(
  thread: Thread,
  cwd: string,
  approvedKeys: readonly string[],
): Promise<NodeJS.ProcessEnv> {
  const env = threadChildEnv(thread);
  sanitizeAgentHostEnv(env, cwd);
  env[SIDEBOARD_THREAD_ID_ENV] = thread.id;
  ensureAgentPath(env);
  const orchestrator = isOrchestratorThread(thread);
  if (!orchestrator && thread.worktreePath) applyWorktreePkgCacheEnv(env, thread.worktreePath);
  const auth = await within(resolveAgentGitAuthEnv(env, { cwd: thread.worktreePath }), GIT_TIMEOUT_MS);
  if (auth) mergeAgentGitAuthEnv(env, auth);
  if (!orchestrator && thread.worktreePath) {
    const slug = await within(resolveGithubRepoSlug(thread.worktreePath), GIT_TIMEOUT_MS);
    if (slug) env.GH_REPO = slug;
  }

  const { environment, integrations } = loadAppSettings();
  const approved = new Set(approvedKeys);
  const connected: Record<string, string | undefined> = {
    VERCEL_TOKEN: integrations.vercelToken?.trim(),
    SUPABASE_ACCESS_TOKEN: integrations.supabaseAccessToken?.trim(),
  };
  for (const [key, value] of Object.entries(environment)) {
    if (approved.has(key) || env[key] !== value || connected[key] === value) continue;
    delete env[key];
  }
  // Python holds piped output in memory, and a command stopped at its time limit would lose it.
  env.PYTHONUNBUFFERED ??= '1';
  return env;
}
