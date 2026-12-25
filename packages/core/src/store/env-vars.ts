import { listWorkspaces, type Workspace } from './workspaces.js';
import { loadAppSettings, updateAppEnvironment as writeAppEnvironment, type AppSettings, type EnvKeyOwner } from './app-settings.js';
import { stampEnvRevisions } from './env-revisions.js';

/** Every environment write: new local revisions first (env-revisions.ts), then the values. */
function updateAppEnvironment(patch: Record<string, string | null | undefined>, owners?: Record<string, EnvKeyOwner | null>): AppSettings {
  stampEnvRevisions(Object.keys(patch));
  return writeAppEnvironment(patch, owners);
}
import {
  envKeyOwner,
  envPrefixOwners,
  ownerFromKeyName,
  projectEnvPrefix,
  registeredRepoRoot,
  withRecordedOwners,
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
  /** Saved while several registered projects shared its prefix: no process gets it. */
  ambiguous?: boolean;
  projects?: string[];
  /** Its owner is no longer a registered project: no process gets it. */
  orphaned?: boolean;
  repoPath?: string;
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

function describeOwner(owner: EnvKeyOwner | undefined, workspaces: Workspace[]): Omit<EnvKeyInfo, 'key'> {
  if (!owner) return { scope: 'account' };
  const nameOf = (path: string) =>
    workspaces.find((w) => w.path.replace(/\/+$/, '') === path.replace(/\/+$/, ''))?.name.trim();
  if ('ambiguous' in owner) {
    return { scope: 'project', ambiguous: true, projects: owner.ambiguous.map((p) => nameOf(p) ?? p) };
  }
  const project = nameOf(owner.repo);
  if (!project) return { scope: 'project', orphaned: true, repoPath: owner.repo };
  return { scope: 'project', project, prefix: projectEnvPrefix(project), repoPath: owner.repo };
}

/** A saved key's recorded owner: shared (account), a project, ambiguous, or orphaned. */
export function classifyEnvKey(key: string): Omit<EnvKeyInfo, 'key'> {
  const workspaces = listWorkspaces();
  return describeOwner(withRecordedOwners(undefined, workspaces).environmentOwners[key], workspaces);
}

/** Refuse a project key whose name does not resolve back to `project`; returns its repo path. */
function assertKeyResolvesTo(key: string, project: string, owners: EnvPrefixOwner[]): string {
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
  return repo.path;
}

export function listEnvKeys(): EnvKeyInfo[] {
  const workspaces = listWorkspaces();
  const settings = withRecordedOwners(undefined, workspaces);
  return Object.keys(settings.environment)
    .sort((a, b) => a.localeCompare(b))
    .map((key) => ({ key, ...describeOwner(settings.environmentOwners[key], workspaces) }));
}

/**
 * Settings → Environment edits. A new key's owner is recorded from its name
 * now (a registered project's prefix, or ambiguous when several share it);
 * a replaced value keeps its owner.
 */
export function saveEnvironmentPatch(patch: Record<string, string | null | undefined>): AppSettings {
  const workspaces = listWorkspaces();
  const current = withRecordedOwners(undefined, workspaces);
  const owners: Record<string, EnvKeyOwner | null> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value && !(key in current.environment)) owners[key] = ownerFromKeyName(key, workspaces);
  }
  return updateAppEnvironment(patch, owners);
}

/**
 * The key `setEnvVar` would store, after every check it makes, without
 * writing: `set_env` asks the person only for a write that will succeed.
 * `repo` is the owner of a project key that gets a value.
 */
export function checkEnvWrite(
  input: { key: string; value: string; scope: EnvScope; projectName?: string | null },
  workspaces = listWorkspaces(),
): { key: string; prefix?: string; project?: string; repo?: string } {
  const blank = input.value.trim() === '';
  if (input.scope === 'account') {
    const key = assertEnvKey(input.key);
    if (blank) return { key };
    const hit = envKeyOwner(envPrefixOwners(workspaces), key);
    if (hit) {
      const names = [...new Set(hit.repos.map((r) => `"${r.name}"`))].join(', ');
      throw new Error(
        `${key} starts with ${hit.prefix}, the env prefix of project ${names}. Use scope=project for that project, or a name that does not start with ${hit.prefix}.`,
      );
    }
    return { key };
  }
  const project = input.projectName?.trim();
  if (!project) throw new Error('Project name required for scope=project.');
  const prefix = projectEnvPrefix(project);
  const key = qualifyProjectEnvKey(prefix, input.key);
  if (blank) return { key, prefix, project };
  return { key, prefix, project, repo: assertKeyResolvesTo(key, project, envPrefixOwners(workspaces)) };
}

export function setEnvVar(input: {
  key: string;
  value: string;
  scope: EnvScope;
  projectName?: string | null;
}): { key: string; scope: EnvScope; prefix?: string; project?: string } {
  const workspaces = listWorkspaces();
  withRecordedOwners(undefined, workspaces);
  const { key, prefix, project, repo } = checkEnvWrite(input, workspaces);
  if (input.value.trim() === '') updateAppEnvironment({ [key]: null });
  // An account key is shared; a project key's owner is its repo.
  else updateAppEnvironment({ [key]: input.value }, { [key]: repo ? { repo } : null });
  return input.scope === 'account' ? { key, scope: 'account' } : { key, scope: 'project', prefix, project };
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
      'Sideboard environment (Settings → Environment): list_env (names only), set_env, delete_env.',
      'scope=project prefixes the key with the project name (APPLE_ID in project sideboard is SIDEBOARD_APPLE_ID); scope=account is shared by every project.',
      'A value set here reaches later agent turns.',
    ].join(' ');
  }
  const prefix = projectEnvPrefix(projectName);
  return [
    'Sideboard environment (Settings → Environment): list_env (names only), set_env, delete_env.',
    `Project secrets use this project's prefix ${prefix}; set_env scope=project applies it (APPLE_ID becomes ${prefix}APPLE_ID). scope=account is only for variables every project shares.`,
    'A value set here reaches later agent turns.',
  ].join(' ');
}

export function formatEnvReminder(projectName: string | null): string {
  if (!projectName) {
    return 'Sideboard env: list_env / set_env / delete_env; scope=project prefixes the project name (SIDEBOARD_APPLE_ID), scope=account is shared.';
  }
  const prefix = projectEnvPrefix(projectName);
  return `Sideboard env: list_env / set_env / delete_env; scope=project stores ${prefix}<NAME>, scope=account is shared.`;
}
