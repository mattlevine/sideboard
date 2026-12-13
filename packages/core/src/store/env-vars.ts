import { listWorkspaces, primaryCheckoutFromLinkedWorktree } from './workspaces.js';
import {
  applyAppEnvironment,
  childEnvWithAppSettings,
  loadAppSettings,
  updateAppEnvironment,
  type AppSettings,
} from './app-settings.js';
import { matchRegisteredWorkspace } from '../mcp/viewer-context-tools.js';

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type EnvScope = 'account' | 'project';

export interface EnvKeyInfo {
  key: string;
  scope: EnvScope;
  project?: string;
  prefix?: string;
}

/** Uppercase project name plus `_`, used so project secrets do not clobber account env. */
export function projectEnvPrefix(projectName: string): string {
  const slug = projectName
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .toUpperCase()
    .slice(0, 40);
  return `${slug || 'PROJECT'}_`;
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

type Workspaces = ReturnType<typeof listWorkspaces>;

function registeredProjectName(workspaces: Workspaces, path?: string | null): string | null {
  const matched = matchRegisteredWorkspace(path, workspaces);
  if (!matched) return null;
  const found = workspaces.find((w) => w.path.replace(/\/+$/, '') === matched);
  return found?.name?.trim() || null;
}

/** Project for a registered repo path, a path inside one, or a linked worktree of one. */
export function projectNameForRepoPath(
  repoPath?: string | null,
  workspaces: Workspaces = listWorkspaces(),
): string | null {
  if (!repoPath) return null;
  return (
    registeredProjectName(workspaces, repoPath) ??
    registeredProjectName(workspaces, primaryCheckoutFromLinkedWorktree(repoPath))
  );
}

type ProjectPrefix = { name: string; prefix: string };

function projectPrefixes(workspaces: Workspaces = listWorkspaces()): ProjectPrefix[] {
  return workspaces
    .map((w) => ({ name: w.name.trim(), prefix: projectEnvPrefix(w.name) }))
    .filter((p) => p.name && p.prefix !== 'PROJECT_')
    .sort((a, b) => b.prefix.length - a.prefix.length);
}

/** The project whose prefix `key` carries (longest prefix wins); undefined for a shared key. */
function envKeyOwner(prefixes: ProjectPrefix[], key: string): ProjectPrefix | undefined {
  return prefixes.find((p) => key.startsWith(p.prefix));
}

export function classifyEnvKey(key: string): Omit<EnvKeyInfo, 'key'> {
  const hit = envKeyOwner(projectPrefixes(), key);
  if (!hit) return { scope: 'account' };
  return { scope: 'project', project: hit.name, prefix: hit.prefix };
}

/** True for a key prefixed for any registered project. */
function projectKeyFilter(workspaces?: Workspaces): (key: string) => boolean {
  const prefixes = projectPrefixes(workspaces);
  return (key) => Boolean(envKeyOwner(prefixes, key));
}

/** Keys `applySharedAppEnvironment` filled per target, so a later call can take them back. */
const sharedFills = new WeakMap<NodeJS.ProcessEnv, Map<string, string>>();

/**
 * Sideboard.app's own env: shared Settings → Environment keys only. Project
 * keys are added per spawn, so a child that inherits the app env does not get
 * them. A key this call filled earlier and that is now deleted or
 * project-scoped is removed (unless something else changed it).
 */
export function applySharedAppEnvironment(
  target: NodeJS.ProcessEnv = process.env,
  settings: AppSettings = loadAppSettings(),
): NodeJS.ProcessEnv {
  for (const [key, value] of sharedFills.get(target) ?? []) {
    if (target[key] === value) delete target[key];
  }
  const isProjectKey = projectKeyFilter();
  const filled = new Map(
    Object.entries(settings.environment).filter(
      ([key, value]) => value && !isProjectKey(key) && !target[key],
    ),
  );
  applyAppEnvironment(target, settings, isProjectKey);
  sharedFills.set(target, filled);
  return target;
}

/**
 * Fill the keys prefixed for `path`'s project (a repo path, or a linked
 * worktree of one) into an env that already has the shared keys. Gaps only:
 * a shell value wins. Other projects' keys are never added.
 */
export function applyProjectEnvironment(
  target: NodeJS.ProcessEnv,
  path: string | null | undefined,
  settings: AppSettings = loadAppSettings(),
  workspaces: Workspaces = listWorkspaces(),
): NodeJS.ProcessEnv {
  const name = projectNameForRepoPath(path, workspaces);
  if (!name) return target;
  const prefixes = projectPrefixes(workspaces);
  for (const [key, value] of Object.entries(settings.environment)) {
    if (!value || envKeyOwner(prefixes, key)?.name !== name || target[key]) continue;
    target[key] = value;
  }
  return target;
}

/**
 * Env for an agent whose worktree is `path`: host env, shared keys, and that
 * path's project keys. A Global chat or an unregistered path gets shared keys only.
 */
export function projectChildEnv(
  path: string | null | undefined,
  extra?: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const workspaces = listWorkspaces();
  const env = childEnvWithAppSettings(extra, projectKeyFilter(workspaces));
  return applyProjectEnvironment(env, path, loadAppSettings(), workspaces);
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
