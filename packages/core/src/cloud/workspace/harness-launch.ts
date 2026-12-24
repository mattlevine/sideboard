import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { BASE_ALLOWED_TOOLS, mcpAllowToolsFromNames } from '../../agents/claude-mcp.js';
import { permissionMode } from '../../agents/types.js';
import { codexUnattendedGitConfigArgs } from '../../git/git-auth-mode.js';
import type { Autonomy } from '../../types/thread.js';
import { isConnectorRoute } from '../sprites/connectors.js';
import type { WorkspaceBoot } from './wire.js';

/**
 * How a cloud workspace starts its harness
 * (docs/system/self-hosted-cloud.md §22.3, §22.5, slices SL0 and SL1).
 * The agent gets the permission settings the same chat would get on the Mac
 * ({@link permissionMode}); nothing here narrows them.
 */

export type HarnessContext = {
  boot: Pick<WorkspaceBoot, 'autonomy'>;
  /** The launch's env, already shaped by {@link harnessEnv}. */
  env: Record<string, string>;
  checkoutDir: string;
  /** The harness's MCP flags for this launch, and the servers they name (harness-mcp.ts). */
  mcpArgs: string[];
  mcpNames: string[];
};

export type HarnessCommand = (prompt: string, ctx: HarnessContext) => string[];

/**
 * A cloud chat's mode, mapped as the Mac maps it. A workspace created before
 * the boot carried autonomy gets Default permissions, never more. Plan mode is refused at
 * create (cloud-create.ts), and a cloud chat is never an orchestrator.
 */
export function cloudPermissionMode(boot: { autonomy?: Autonomy }): ReturnType<typeof permissionMode> {
  return permissionMode({ autonomy: boot.autonomy ?? 'default', planMode: false, sourceType: 'branch' });
}

/** A subscription sign-in loses to any of these (§22.5 row 2): the harness would send or route with them instead. */
const COMPETES_WITH_SUBSCRIPTION = /^(ANTHROPIC_|OPENAI_|CLAUDE_CODE_USE_|CODEX_API_KEY$)/;

export function harnessEnv(harness: string, env: Record<string, string>): Record<string, string> {
  const out = { ...env };
  if (harness === 'claude') {
    // A repo's settings file must not choose where the credential is sent (§22.3).
    out.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = '1';
    if (out.CLAUDE_CODE_OAUTH_TOKEN) {
      for (const name of Object.keys(out)) if (COMPETES_WITH_SUBSCRIPTION.test(name)) delete out[name];
    }
  }
  // Codex does not read OPENAI_API_KEY: without this it answers "Not logged in". A key that goes with a
  // base URL Codex is not given (below) stays unnamed, so it is never sent to OpenAI instead.
  if (harness === 'codex' && out.OPENAI_API_KEY && !out.CODEX_API_KEY && (!out.OPENAI_BASE_URL || isConnectorRoute('openai', out.OPENAI_BASE_URL))) out.CODEX_API_KEY = out.OPENAI_API_KEY;
  return out;
}

export const HARNESS_COMMANDS: Record<'claude' | 'codex', HarnessCommand> = {
  claude: (prompt, { boot, mcpArgs, mcpNames }) => {
    const mode = cloudPermissionMode(boot).claude;
    return [
      'claude',
      '-p',
      prompt,
      '--output-format',
      'text',
      '--permission-mode',
      mode,
      ...(mode === 'bypassPermissions' ? ['--dangerously-skip-permissions'] : []),
      ...[...BASE_ALLOWED_TOOLS, ...mcpAllowToolsFromNames(mcpNames)].flatMap((tool) => ['--allowedTools', tool]),
      ...mcpArgs,
    ];
  },
  // No launch value goes on the command line (§16 S2): only a Connector's route, which is no secret.
  codex: (prompt, { boot, env, checkoutDir, mcpArgs }) => {
    const sandbox = cloudPermissionMode(boot).codexSandbox;
    const gitDir = join(checkoutDir, '.git');
    return [
      'codex',
      'exec',
      '--skip-git-repo-check',
      '--sandbox',
      sandbox,
      '-c',
      'approval_policy="never"',
      // As on the Mac: network in workspace-write, and the git directory writable so the agent can commit.
      ...codexUnattendedGitConfigArgs(sandbox, { writableRoots: existsSync(gitDir) ? [gitDir] : [] }),
      // Codex does not read OPENAI_BASE_URL (a Connector's gateway address).
      ...(env.OPENAI_BASE_URL && isConnectorRoute('openai', env.OPENAI_BASE_URL) ? ['-c', `openai_base_url=${JSON.stringify(env.OPENAI_BASE_URL)}`] : []),
      ...mcpArgs,
      prompt,
    ];
  },
};
