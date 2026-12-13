import { listWorkspaces } from './workspaces.js';
import { loadAppSettings, updateAppEnvironment } from './app-settings.js';
import {
  envKeyOwner,
  envPrefixOwners,
  projectEnvPrefix,
  registeredRepoRoot,
  type EnvPrefixOwner,
} from './env-scope.js';

export { projectEnvPrefix };

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type EnvScope = 'account' | 'project';

export interface EnvKeyInfo {
  key: string;
  scope: EnvScope;
  project?: string;
  prefix?: string;
  /** Several registered projects share this prefix, so no process gets the key. */
  ambiguous?: boolean;
  projects?: string[];
}

export function assertEnvKey(key: string): string {
  const k = key.trim();
  if (!ENV_KEY.test(k)) {
    throw new Error(
      `Invalid env key "${key}". Use letters, digits, and underscores, starting with a letter or underscore.`,
    );
  }
  return k;
}

/** Store `APPLE_ID` for project sideboard as `SIDEBOARD_APPLE_ID`. Do not double-prefix. */
export function qualifyProjectEnvKey(prefix: string, key: string): string {
  const k = assertEnvKey(key);
  if (k.toUpperCase().startsWith(prefix)) return prefix + k.slice(prefix.length);
  return prefix + k;
}

/** Project for a registered repo path, a path inside one, or a linked worktree of one. */
export function projectNameForRepoPath(
  repoPath?: string | null,
  workspaces = listWorkspaces(),
): string | null {
  const root = registeredRepoRoot(repoPath, workspaces);
  if (!root) return null;
  const found = workspaces.find((w) => w.path.replace(/\/+$/, '') === root);
  return found?.name?.trim() || null;
}

function ownerInfo(owner: EnvPrefixOwner): Omit<EnvKeyInfo, 'key'> {
  if (owner.repos.length === 1) {
    return { scope: 'project', project: owner.repos[0]!.name, prefix: owner.prefix };
  }
  return {
    scope: 'project',
    prefix: owner.prefix,
    ambiguous: true,
    projects: owner.repos.map((r) => r.name),
  };
}

export function classifyEnvKey(key: string): Omit<EnvKeyInfo, 'key'> {
  const owner = envKeyOwner(envPrefixOwners(), key);
  return owner ? ownerInfo(owner) : { scope: 'account' };
}

/** Refuse a project key that would not reach `project`'s agents (and only them). */
function assertKeyResolvesTo(key: string, project: string, owners: EnvPrefixOwner[]): void {
  const owner = envKeyOwner(owners, key);
  if (!owner) {
    throw new Error(
      `${key} would be shared by every project: "${project}" is not a registered project with a usable env prefix (its name needs a letter or digit). Use scope=account, or rename the project.`,
    );
  }
  if (owner.repos.length > 1) {
    const paths = owner.repos.map((r) => r.path).join(', ');
    throw new Error(
      `${key} would reach no agent: ${owner.repos.length} registered projects share the prefix ${owner.prefix} (${paths}). Rename one of them, then set the key again.`,
    );
  }
  const repo = owner.repos[0]!;
  if (repo.name !== project) {
    const ours = projectEnvPrefix(project);
    const avoid = owner.prefix.startsWith(ours) ? ` Pick a name that does not begin with ${owner.prefix.slice(ours.length)}.` : '';
    throw new Error(
      `${key} would belong to project "${repo.name}" (prefix ${owner.prefix}), not "${project}".${avoid}`,
    );
  }
}

export function listEnvKeys(): EnvKeyInfo[] {
  return Object.keys(loadAppSettings().environment)
    .sort((a, b) => a.localeCompare(b))
    .map((key) => ({ key, ...classifyEnvKey(key) }));
}

export function setEnvVar(input: {
  key: string;
  value: string;
  scope: EnvScope;
  projectName?: string | null;
}): { key: string; scope: EnvScope; prefix?: string; project?: string } {
  const value = input.value;
  if (input.scope === 'account') {
    const key = assertEnvKey(input.key);
    if (value.trim() === '') {
      updateAppEnvironment({ [key]: null });
      return { key, scope: 'account' };
    }
    updateAppEnvironment({ [key]: value });
    return { key, scope: 'account' };
  }
  const project = input.projectName?.trim();
  if (!project) throw new Error('Project name required for scope=project.');
  const prefix = projectEnvPrefix(project);
  const key = qualifyProjectEnvKey(prefix, input.key);
  if (value.trim() === '') {
    updateAppEnvironment({ [key]: null });
  } else {
    assertKeyResolvesTo(key, project, envPrefixOwners());
    updateAppEnvironment({ [key]: value });
  }
  return { key, scope: 'project', prefix, project };
}

export function deleteEnvVar(input: {
  key: string;
  scope: EnvScope;
  projectName?: string | null;
}): { key: string; scope: EnvScope; deleted: boolean; prefix?: string; project?: string } {
  const current = loadAppSettings().environment;
  if (input.scope === 'account') {
    const key = assertEnvKey(input.key);
    const deleted = Object.prototype.hasOwnProperty.call(current, key);
    updateAppEnvironment({ [key]: null });
    return { key, scope: 'account', deleted };
  }
  const project = input.projectName?.trim();
  if (!project) throw new Error('Project name required for scope=project.');
  const prefix = projectEnvPrefix(project);
  const key = qualifyProjectEnvKey(prefix, input.key);
  const deleted = Object.prototype.hasOwnProperty.call(current, key);
  updateAppEnvironment({ [key]: null });
  return { key, scope: 'project', deleted, prefix, project };
}

export function formatEnvDirective(projectName: string | null): string {
  if (!projectName) {
    return [
      'Sideboard environment (Settings → Environment): list_env, set_env, delete_env.',
      'scope=project prefixes the key with the registered project name (uppercased, then _). APPLE_ID for a project named sideboard is stored as SIDEBOARD_APPLE_ID.',
      'scope=account is shared by every project and is not prefixed.',
      'list_env returns names only. A value is injected into later agent turns.',
    ].join(' ');
  }
  const prefix = projectEnvPrefix(projectName);
  return [
    'Sideboard environment (Settings → Environment): list_env, set_env, delete_env.',
    `This project's prefix is ${prefix}. Project secrets must use that prefix — set_env scope=project applies it (APPLE_ID becomes ${prefix}APPLE_ID).`,
    'scope=account is only for variables shared by every project.',
    'list_env returns names only. A value set here is injected into later agent turns.',
  ].join(' ');
}

export function formatEnvReminder(projectName: string | null): string {
  if (!projectName) {
    return 'Sideboard env: list_env / set_env / delete_env. scope=project prefixes the key with the project name (SIDEBOARD_APPLE_ID). scope=account is shared by every project.';
  }
  const prefix = projectEnvPrefix(projectName);
  return `Sideboard env: list_env / set_env / delete_env. This project's prefix is ${prefix}. scope=project stores ${prefix}<NAME>. scope=account is shared by every project.`;
}
