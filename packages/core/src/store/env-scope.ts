/**
 * Which Settings → Environment keys a process gets (docs/system/safety.md, Secrets).
 *
 * A key named with a registered project's prefix (`SIDEBOARD_…`) belongs to
 * that repo, by path. A prefix two registered repos share (same name, or names
 * that slug the same) belongs to neither, so its keys reach no process. Every
 * other key is shared. Each spawn resolves this from the current settings and
 * project list. It never trusts what an inherited env already holds: a saved
 * value the process may not have is removed, and a different value (the
 * person's shell) is kept.
 */
import { listWorkspaces, primaryCheckoutFromLinkedWorktree, type Workspace } from './workspaces.js';
import {
  applyAppEnvironment,
  childEnvWithAppSettings,
  isAgentScrubbedEnvKey,
  loadAppSettings,
  type AppSettings,
} from './app-settings.js';
import { matchRegisteredWorkspace } from '../mcp/viewer-context-tools.js';

/** `MY_APP` for "My App"; empty when the name has no letters or digits. */
export function projectEnvSlug(projectName: string): string {
  return projectName
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .toUpperCase()
    .slice(0, 40);
}

/** Uppercase project name plus `_` (`PROJECT_` when the name has no letters or digits). */
export function projectEnvPrefix(projectName: string): string {
  return `${projectEnvSlug(projectName) || 'PROJECT'}_`;
}

/** A prefix and the registered repos whose name gives it. More than one: its keys reach no one. */
export interface EnvPrefixOwner {
  prefix: string;
  repos: Array<{ name: string; path: string }>;
}

const repoKey = (path: string) => path.trim().replace(/\/+$/, '');

/** Prefixes of the registered projects, longest first. A name with no letters or digits has none. */
export function envPrefixOwners(workspaces: Workspace[] = listWorkspaces()): EnvPrefixOwner[] {
  const byPrefix = new Map<string, EnvPrefixOwner>();
  for (const w of workspaces) {
    const name = w.name.trim();
    const slug = projectEnvSlug(name);
    if (!slug) continue;
    const prefix = `${slug}_`;
    const owner = byPrefix.get(prefix) ?? { prefix, repos: [] };
    owner.repos.push({ name, path: repoKey(w.path) });
    byPrefix.set(prefix, owner);
  }
  return [...byPrefix.values()].sort((a, b) => b.prefix.length - a.prefix.length);
}

/** The prefix `key` carries (longest wins); undefined for a shared key. */
export function envKeyOwner(owners: EnvPrefixOwner[], key: string): EnvPrefixOwner | undefined {
  return owners.find((o) => key.startsWith(o.prefix));
}

/** Registered repo for a repo path, a path inside one, or a linked worktree of one. */
export function registeredRepoRoot(
  path: string | null | undefined,
  workspaces: Workspace[] = listWorkspaces(),
): string | null {
  if (!path) return null;
  return (
    matchRegisteredWorkspace(path, workspaces) ??
    matchRegisteredWorkspace(primaryCheckoutFromLinkedWorktree(path), workspaces)
  );
}

/** May a process of `repoRoot` (null: the app itself, a Global chat) get saved `key`? */
function savedKeyFilter(owners: EnvPrefixOwner[], repoRoot: string | null): (key: string) => boolean {
  return (key) => {
    const owner = envKeyOwner(owners, key);
    return !owner || (owner.repos.length === 1 && owner.repos[0]!.path === repoRoot);
  };
}

interface SavedEnvScope {
  settings: AppSettings;
  allows: (key: string) => boolean;
}

/** Keys `applySharedAppEnvironment` filled per target, so a later call can take them back. */
const appFills = new WeakMap<NodeJS.ProcessEnv, Map<string, string>>();

/**
 * Sideboard.app's own env: shared keys only, from the current project list.
 * Fills this call made earlier and that are now deleted, changed, or
 * project-scoped are taken back first. Every spawn calls it again, so a
 * project registered later (here or by another process) stops its keys at once.
 */
export function applySharedAppEnvironment(
  target: NodeJS.ProcessEnv = process.env,
  settings: AppSettings = loadAppSettings(),
  owners: EnvPrefixOwner[] = envPrefixOwners(),
): NodeJS.ProcessEnv {
  for (const [key, value] of appFills.get(target) ?? []) {
    if (target[key] === value) delete target[key];
  }
  const shared = savedKeyFilter(owners, null);
  const filled = new Map(
    Object.entries(settings.environment).filter(
      ([key, value]) => value && shared(key) && !target[key],
    ),
  );
  applyAppEnvironment(target, settings, (key) => !shared(key));
  appFills.set(target, filled);
  return target;
}

function savedEnvScope(
  path: string | null | undefined,
  settings: AppSettings = loadAppSettings(),
  workspaces: Workspace[] = listWorkspaces(),
): SavedEnvScope {
  const owners = envPrefixOwners(workspaces);
  if (appFills.has(process.env)) applySharedAppEnvironment(process.env, settings, owners);
  return { settings, allows: savedKeyFilter(owners, registeredRepoRoot(path, workspaces)) };
}

/** Remove saved values `env` holds that the scope does not allow. A different value is the shell's and stays. */
function stripSavedValues(env: NodeJS.ProcessEnv, scope: SavedEnvScope): NodeJS.ProcessEnv {
  for (const [key, value] of Object.entries(scope.settings.environment)) {
    if (value && !scope.allows(key) && env[key] === value) delete env[key];
  }
  return env;
}

/**
 * Saved keys for a process whose repo or worktree is `path`, on an env built
 * from the host or a login shell: strip what it may not have, then fill shared
 * keys and its project's keys into gaps (a shell value wins). PostHog
 * credentials are never filled. Same result in Sideboard.app and the CLI.
 */
export function applySavedEnvironment(
  env: NodeJS.ProcessEnv,
  path: string | null | undefined,
  settings?: AppSettings,
  workspaces?: Workspace[],
): NodeJS.ProcessEnv {
  const scope = savedEnvScope(path, settings, workspaces);
  stripSavedValues(env, scope);
  for (const [key, value] of Object.entries(scope.settings.environment)) {
    if (value && scope.allows(key) && !env[key] && !isAgentScrubbedEnvKey(key)) env[key] = value;
  }
  return env;
}

/** A copy of `env` with every saved value removed (a base the login-shell cache can keep). */
export function withoutSavedValues(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return stripSavedValues({ ...env }, { settings: loadAppSettings(), allows: () => false });
}

/**
 * Env for an agent or terminal whose repo or worktree is `path`: host env,
 * connector tokens, shared keys, and that project's keys. A Global chat or an
 * unregistered path gets shared keys only.
 */
export function projectChildEnv(
  path: string | null | undefined,
  extra?: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const scope = savedEnvScope(path);
  const base = stripSavedValues({ ...process.env }, scope);
  return childEnvWithAppSettings(extra, (key) => !scope.allows(key), base);
}
