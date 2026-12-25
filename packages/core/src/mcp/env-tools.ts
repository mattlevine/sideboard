import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  assertEnvKey,
  checkEnvWrite,
  deleteEnvVar,
  listEnvKeys,
  projectEnvPrefix,
  projectNameForRepoPath,
  qualifyProjectEnvKey,
  setEnvVar,
  type EnvScope,
} from '../store/env-vars.js';
import { askEnvChange, type EnvApprovalDeps, type EnvChange } from './env-approval.js';
import { mcpJson } from './issue-list.js';

function text(payload: unknown, isError = false) {
  return mcpJson(payload, isError);
}

const PROJECT_PATH_HINT =
  'Pass repoPath from list_projects. Orchestration cwd is synthetic — do not omit repoPath for scope=project. Worktree turns may omit it (uses cwd).';

async function projectFor(repoPath?: string): Promise<{ name: string; prefix: string } | null> {
  const hint = repoPath?.trim() || process.cwd();
  const name = projectNameForRepoPath(hint);
  if (!name) return null;
  return { name, prefix: projectEnvPrefix(name) };
}

export const ENV_MCP_TOOLS = ['list_env', 'set_env', 'delete_env'] as const;

/**
 * Ask first, naming the key as it will be stored. A write that would fail
 * throws before the ask: the person never allows a change that is not made.
 * Null when allowed; else the refusal.
 */
async function refusal(change: EnvChange, project: { name: string; prefix: string } | null, deps: EnvApprovalDeps) {
  const key =
    change.tool === 'set_env'
      ? checkEnvWrite({ key: change.key, value: change.value ?? '', scope: change.scope, projectName: project?.name }).key
      : project
        ? qualifyProjectEnvKey(project.prefix, change.key)
        : assertEnvKey(change.key);
  const verdict = await askEnvChange({ ...change, key }, deps);
  return verdict.allowed ? null : text({ ok: false, key, scope: change.scope, error: verdict.message }, true);
}

export function registerEnvTools(server: McpServer, deps: EnvApprovalDeps = {}): void {
  server.tool(
    'list_env',
    'List Settings → Environment variable names (not values) and this project\'s key prefix.',
    {
      repoPath: z
        .string()
        .optional()
        .describe(
          'Project path; required from orchestration',
        ),
    },
    async ({ repoPath }) => {
      try {
        const project = await projectFor(repoPath);
        return text({
          project: project?.name ?? null,
          prefix: project?.prefix ?? null,
          keys: listEnvKeys(),
        });
      } catch (err) {
        return text({ error: err instanceof Error ? err.message : String(err) }, true);
      }
    },
  );

  server.tool(
    'set_env',
    'Set a Settings → Environment variable for later agent turns. Asks the person first (refused in Plan mode). scope=project prefixes the key with the project name; scope=account is shared. Returns the key, not the value.',
    {
      key: z.string().describe('Bare or already-prefixed name.'),
      value: z.string().describe('Empty deletes the key.'),
      scope: z
        .enum(['account', 'project']),
      repoPath: z
        .string()
        .optional()
        .describe(
          'Project path; required for scope=project from orchestration',
        ),
    },
    async ({ key, value, scope, repoPath }, extra) => {
      try {
        const envScope = scope as EnvScope;
        if (envScope === 'project') {
          const project = await projectFor(repoPath);
          if (!project) return text({ ok: false, error: 'repoPath required', message: PROJECT_PATH_HINT }, true);
          const refused = await refusal({ tool: 'set_env', key, scope, value }, project, { ...deps, signal: extra.signal });
          if (refused) return refused;
          const saved = setEnvVar({
            key,
            value,
            scope: 'project',
            projectName: project.name,
          });
          return text({ ok: true, ...saved });
        }
        const refused = await refusal({ tool: 'set_env', key, scope, value }, null, { ...deps, signal: extra.signal });
        if (refused) return refused;
        const saved = setEnvVar({ key, value, scope: 'account' });
        return text({ ok: true, ...saved });
      } catch (err) {
        return text({ error: err instanceof Error ? err.message : String(err) }, true);
      }
    },
  );

  server.tool(
    'delete_env',
    'Delete a Settings → Environment variable. Asks the person first (refused in Plan mode).',
    {
      key: z.string().describe('Bare or already-prefixed name.'),
      scope: z.enum(['account', 'project']),
      repoPath: z
        .string()
        .optional()
        .describe(
          'Project path; required for scope=project from orchestration',
        ),
    },
    async ({ key, scope, repoPath }, extra) => {
      try {
        const envScope = scope as EnvScope;
        if (envScope === 'project') {
          const project = await projectFor(repoPath);
          if (!project) return text({ ok: false, error: 'repoPath required', message: PROJECT_PATH_HINT }, true);
          const refused = await refusal({ tool: 'delete_env', key, scope }, project, { ...deps, signal: extra.signal });
          if (refused) return refused;
          const removed = deleteEnvVar({
            key,
            scope: 'project',
            projectName: project.name,
          });
          return text({ ok: true, ...removed });
        }
        const refused = await refusal({ tool: 'delete_env', key, scope }, null, { ...deps, signal: extra.signal });
        if (refused) return refused;
        const removed = deleteEnvVar({ key, scope: 'account' });
        return text({ ok: true, ...removed });
      } catch (err) {
        return text({ error: err instanceof Error ? err.message : String(err) }, true);
      }
    },
  );
}
