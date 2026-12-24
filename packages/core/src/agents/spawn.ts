import { rmSync } from 'node:fs';
import { execa } from 'execa';
import { resolveGithubRepoSlug } from '../git/worktree.js';
import { mergeAgentGitAuthEnv, resolveAgentGitAuthEnv } from '../git/git-auth-mode.js';
import { loadAppSettings } from '../store/app-settings.js';
import { threadChildEnv } from '../store/env-scope.js';
import {
  accountIdToPin,
  applyManagedAccountEnv,
  resolveAccountForThread,
} from '../store/managed-accounts.js';
import { updateThread } from '../store/thread-store.js';
import { isOrchestratorThread } from '../store/global-workspace.js';
import { isPidAlive, isSameAgentProcess, pidStartedAt } from '../orchestrator/agent-pid.js';
import { traceTurn, withTimeout } from './turn-trace.js';
import type { AgentEvent, AgentKind, Thread } from '../types/thread.js';
import { collectAgentTurn, type SpawnTurnHandle } from './stream-turn.js';
import { getAdapter } from './index.js';
import { assertOrchestratorCapableAgent } from './orchestrator-capable.js';
import { sanitizeAgentHostEnv } from '../hook/agent-host-env.js';
import { SIDEBOARD_THREAD_ID_ENV } from '../mcp/profile.js';
import { applyWorktreePkgCacheEnv } from '../hook/worktree-pkg-cache.js';
import { applyAgentRunnerHeapEnv } from './node-launch.js';
import { ensureAgentPath } from './path.js';
import type { AgentTurnInput } from './turn-input.js';

export {
  AGENT_RUNNER_MAX_OLD_SPACE_MB,
  applyAgentRunnerHeapEnv,
  withMaxOldSpaceSize,
} from './node-launch.js';

export type { SpawnTurnHandle } from './stream-turn.js';

/**
 * Opt into 1h prompt-cache TTL for desktop gaps (read a diff, Slack, schedules).
 * Claude Code / OpenCode default to 5m on API keys. Honor an explicit 5m force.
 *
 * Claude Code v2.1.242+ prefers `CLAUDE_CODE_PROMPT_CACHE_TTL` /
 * `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` over `ENABLE_PROMPT_CACHING_1H`
 * (and over `promptCacheTtl` in settings). Set both so a 5m settings default
 * does not silently win after a CLI upgrade. Older CLIs ignore the new keys.
 */
export function applyPromptCacheTtlEnv(
  agent: AgentKind,
  env: NodeJS.ProcessEnv,
): void {
  if (agent === 'claude' && env.FORCE_PROMPT_CACHING_5M !== '1') {
    env.ENABLE_PROMPT_CACHING_1H ??= '1';
    env.CLAUDE_CODE_PROMPT_CACHE_TTL ??= '1h';
    env.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL ??= '1h';
  }
  if (
    agent === 'opencode' &&
    env.OPENCODE_ANTHROPIC_FORCE_PROMPT_CACHING_5M !== '1'
  ) {
    env.OPENCODE_ANTHROPIC_PROMPT_CACHING_1H ??= '1';
  }
}

/** Start the agent CLI with exactly `env` (complete and filtered: no process.env merge). */
export function launchAgentProcess(
  cmd: { file: string; args: string[]; cwd: string; stdin?: string | null },
  env: NodeJS.ProcessEnv,
) {
  return execa(cmd.file, cmd.args, {
    cwd: cmd.cwd,
    env,
    // execa would otherwise merge process.env back in and restore filtered keys.
    extendEnv: false,
    reject: false,
    // readline consumes both streams. The default buffer (100 MB) keeps a
    // second copy and SIGTERMs the agent when a long stream-json turn exceeds it.
    buffer: false,
    stdout: 'pipe',
    stderr: 'pipe',
    // Own process group so Stop can signal MCP servers and shells the CLI spawned.
    detached: process.platform !== 'win32',
    // Claude stream-json turns write a user message to stdin; otherwise ignore
    // so Claude doesn't wait ~3s for an empty pipe.
    stdin: cmd.stdin != null ? 'pipe' : 'ignore',
  });
}

export async function spawnAgentTurn(
  thread: Thread,
  input: string | AgentTurnInput,
  onEvent: (event: AgentEvent) => void,
): Promise<SpawnTurnHandle> {
  ensureAgentPath();
  if (!thread.worktreePath?.trim()) {
    throw new Error(
      `Cannot spawn ${thread.agent}: thread ${thread.id} has no worktreePath`,
    );
  }
  // Global orchestration chats use a synthetic empty cwd (not a git worktree).
  // Keep CLAUDE.md / AGENTS.md identity files fresh so Claude resume still knows its role.
  const { isGlobalThread } = await import('../store/global-workspace.js');
  if (isGlobalThread(thread)) {
    const { ensureGlobalCoordinatorCwd } = await import(
      '../orchestrator/coordinator-prompt.js'
    );
    ensureGlobalCoordinatorCwd(
      isOrchestratorThread(thread)
        ? { orchestratorThreadId: thread.id }
        : undefined,
    );
  }
  if (isOrchestratorThread(thread)) {
    assertOrchestratorCapableAgent(thread.agent);
  }
  const adapter = getAdapter(thread.agent);
  const orch = isOrchestratorThread(thread);
  traceTurn('spawn.buildTurn.start', {
    threadId: thread.id,
    agent: thread.agent,
    orch,
    cwd: thread.worktreePath,
  });
  // `pnpm dev` worktree turns were hanging forever in buildTurn / git auth
  // (no Claude child, status=running, no agentPid). Fail instead of wedging.
  const cmd = await withTimeout(
    adapter.buildTurn(thread, input),
    20_000,
    'buildTurn',
  );
  traceTurn('spawn.buildTurn.done', { file: cmd.file, cwd: cmd.cwd });
  if (cmd.cwd !== thread.worktreePath) {
    throw new Error(
      `Agent cwd must be the thread worktree (got ${cmd.cwd}, expected ${thread.worktreePath})`,
    );
  }

  // Pin bare `gh` to this worktree's origin (not upstream) for dual-remote repos.
  // GitHub auth is a warmed credential store + GH_CONFIG_DIR — not GH_TOKEN in env.
  // Settings → Environment: shared keys + this project's prefixed keys only.
  const env = threadChildEnv(thread, cmd.env);
  const accounts = loadAppSettings().accounts;
  const pin = accountIdToPin(thread, accounts);
  if (pin !== undefined && thread.accountId !== pin) {
    try {
      updateThread(thread.id, { accountId: pin });
      thread = { ...thread, accountId: pin };
    } catch {
      thread = { ...thread, accountId: pin };
    }
  }
  applyManagedAccountEnv(env, thread.agent, resolveAccountForThread(thread, accounts));
  // `pnpm --filter desktop dev` from a Sideboard worktree leaks NODE_PATH,
  // INIT_CWD, host node_modules/.bin, and SIDEBOARD_WORKSPACE_* into Claude.
  // Packaged builds do not set those — worktree agents only hang in local Electron.
  sanitizeAgentHostEnv(env, cmd.cwd);
  env[SIDEBOARD_THREAD_ID_ENV] = thread.id;
  ensureAgentPath(env);
  applyPromptCacheTtlEnv(thread.agent, env);
  applyAgentRunnerHeapEnv(env);
  if (!orch) {
    applyWorktreePkgCacheEnv(env, thread.worktreePath);
  }
  try {
    // Same warmed helper as orchestration — do not call `gh repo set-default`
    // here (that hung worktree turns under local Electron). GH_REPO is a
    // timeout-bounded git-remote read.
    traceTurn('spawn.gitAuth.start');
    mergeAgentGitAuthEnv(
      env,
      await withTimeout(
        resolveAgentGitAuthEnv(env, { cwd: thread.worktreePath }),
        8_000,
        'gitAuth',
      ),
    );
    if (!orch) {
      const slug = await withTimeout(
        resolveGithubRepoSlug(thread.worktreePath),
        8_000,
        'resolveGithubRepoSlug',
      );
      if (slug) env.GH_REPO = slug;
    }
    traceTurn('spawn.gitAuth.done', { ghRepo: env.GH_REPO ?? null });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    traceTurn('spawn.gitAuth.fail', { detail });
    console.warn(`[sideboard] git auth env failed (${thread.worktreePath}): ${detail}`);
  }

  const child = launchAgentProcess(cmd, env);
  traceTurn('spawn.execa', { pid: child.pid ?? null, file: cmd.file });

  if (cmd.stdin != null && child.stdin) {
    child.stdin.write(cmd.stdin);
    child.stdin.end();
  }

  const finish = collectAgentTurn(thread, child, (line) => adapter.parseEvent(line), onEvent);

  const done = child.then((result) => finish(result.exitCode ?? null)).finally(() => {
    for (const dir of cmd.cleanupDirs ?? []) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // temp MCP config is best-effort
      }
    }
    try {
      cmd.onExit?.();
    } catch {
      // best-effort
    }
  });

  return {
    pid: child.pid,
    kill: () => {
      const pid = child.pid;
      const startedAt = typeof pid === 'number' && pid > 0 ? pidStartedAt(pid) : null;
      const signal = (sig: NodeJS.Signals) => {
        // SIGKILL runs 5s later. Skip it if this pid has exited or been reused.
        if (
          sig === 'SIGKILL' &&
          typeof pid === 'number' &&
          pid > 0 &&
          !isSameAgentProcess(pid, startedAt, isPidAlive(pid))
        ) {
          return;
        }
        if (pid && process.platform !== 'win32') {
          try {
            process.kill(-pid, sig);
            return;
          } catch {
            // not a process-group leader
          }
        }
        try {
          child.kill(sig);
        } catch {
          // ignore
        }
      };
      signal('SIGTERM');
      const timer = setTimeout(() => signal('SIGKILL'), 5_000);
      timer.unref?.();
      child.once('exit', () => clearTimeout(timer));
    },
    done,
  };
}
