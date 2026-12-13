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

export function projectNameForRepoPath(repoPath?: string | null): string | null {
  const matched = matchRegisteredWorkspace(repoPath);
  if (!matched) return null;
  const found = listWorkspaces().find((w) => w.path.replace(/\/+$/, '') === matched);
  return found?.name?.trim() || null;
}

/** Project for a registered repo path, or for a linked worktree of one. */
export function projectNameForPath(path?: string | null): string | null {
  if (!path) return null;
  return (
    projectNameForRepoPath(path) ??
    projectNameForRepoPath(primaryCheckoutFromLinkedWorktree(path))
  );
}

function projectPrefixes(): Array<{ name: string; prefix: string }> {
  return listWorkspaces()
    .map((w) => ({ name: w.name.trim(), prefix: projectEnvPrefix(w.name) }))
    .filter((p) => p.name && p.prefix !== 'PROJECT_')
    .sort((a, b) => b.prefix.length - a.prefix.length);
}

export function classifyEnvKey(key: string): Omit<EnvKeyInfo, 'key'> {
  const hit = projectPrefixes().find((p) => key.startsWith(p.prefix));
  if (!hit) return { scope: 'account' };
  return { scope: 'project', project: hit.name, prefix: hit.prefix };
}

/**
 * True for a saved key prefixed for a registered project other than
 * `projectName`. `null` (the app itself, Global chats) omits every project's keys.
 */
export function otherProjectKeyFilter(projectName: string | null): (key: string) => boolean {
  const prefixes = projectPrefixes();
  return (key) => {
    const hit = prefixes.find((p) => key.startsWith(p.prefix));
    return Boolean(hit && hit.name !== projectName);
  };
}

/** Keys `applySharedAppEnvironment` filled per target, so a later call can take them back. */
const sharedFills = new WeakMap<NodeJS.ProcessEnv, Map<string, string>>();

/**
 * Sideboard.app's own env: shared Settings → Environment keys only. Project
 * keys are added per spawn (`projectChildEnv`), so a child that inherits the
 * app env does not get them. A key this call filled earlier and that is now
 * deleted or project-scoped is removed (unless something else changed it).
 */
export function applySharedAppEnvironment(
  target: NodeJS.ProcessEnv = process.env,
  settings: AppSettings = loadAppSettings(),
): NodeJS.ProcessEnv {
  for (const [key, value] of sharedFills.get(target) ?? []) {
    if (target[key] === value) delete target[key];
  }
  const omit = otherProjectKeyFilter(null);
  const gaps = Object.keys(settings.environment).filter(
    (key) => !omit(key) && !target[key],
  );
  applyAppEnvironment(target, settings, omit);
  const filled = new Map<string, string>();
  for (const key of gaps) {
    const value = target[key];
    if (value) filled.set(key, value);
  }
  sharedFills.set(target, filled);
  return target;
}

/**
 * Env for an agent, run script, or terminal whose worktree is `path`: host env,
 * shared keys, and the keys prefixed for that path's project. Other projects'
 * keys are left out. An unregistered path or a Global chat gets shared keys only.
 */
export function projectChildEnv(
  path: string | null | undefined,
  extra?: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  return childEnvWithAppSettings(extra, otherProjectKeyFilter(projectNameForPath(path)));
}

/**
 * Fill the keys prefixed for `path`'s project into an env built from the app
 * env (which already has the shared keys). Gaps only: a shell value wins.
 */
export function applyProjectEnvironment(
  target: NodeJS.ProcessEnv,
  path: string | null | undefined,
  settings: AppSettings = loadAppSettings(),
): NodeJS.ProcessEnv {
  const name = projectNameForPath(path);
  if (!name) return target;
  const prefix = projectEnvPrefix(name);
  const omit = otherProjectKeyFilter(name);
  for (const [key, value] of Object.entries(settings.environment)) {
    if (!value || !key.startsWith(prefix) || omit(key)) continue;
    if (!target[key]) target[key] = value;
  }
  return target;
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
