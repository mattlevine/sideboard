/**
 * Which Settings → Environment keys a process gets (docs/system/safety.md, Secrets).
 *
 * A project key's owner (a registered repo path) is recorded when it is saved
 * and kept across project changes: registering or removing another project
 * never moves it. Only processes of that repo get it. A key whose owner is no
 * longer registered (orphaned), or that was saved while two registered repos
 * shared its prefix (ambiguous), reaches no process. A key with no owner is
 * shared. Each spawn resolves this from the current settings and project list,
 * and never trusts what an inherited env already holds: a saved value the
 * process may not have is removed, and a different value (the shell's) stays.
 */
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalizeRepoPath } from '../git/worktree.js';
import { matchRegisteredWorkspace } from '../mcp/viewer-context-tools.js';
import type { Thread } from '../types/thread.js';
import {
  applyAppEnvironment,
  childEnvWithAppSettings,
  loadAppSettings,
  saveAppSettings,
  type AppSettings,
  type EnvKeyOwner,
} from './app-settings.js';
import { listWorkspaces, primaryCheckoutFromLinkedWorktree, type Workspace } from './workspaces.js';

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

/** A prefix and the registered repos whose name gives it. More than one: ambiguous. */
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

/** The registered prefix `key` carries (longest wins); undefined when none. */
export function envKeyOwner(owners: EnvPrefixOwner[], key: string): EnvPrefixOwner | undefined {
  return owners.find((o) => key.startsWith(o.prefix));
}

/** The owner to record for a key saved now, from its name. Null: shared. */
export function ownerFromKeyName(key: string, workspaces: Workspace[] = listWorkspaces()): EnvKeyOwner | null {
  const hit = envKeyOwner(envPrefixOwners(workspaces), key);
  if (!hit) return null;
  if (hit.repos.length === 1) return { repo: hit.repos[0]!.path };
  return { ambiguous: hit.repos.map((r) => r.path) };
}

/**
 * Saved keys with their recorded owners. The first call after upgrading
 * records every existing key's owner from its name (as the prefix rule gave it
 * then) and saves that, so later project changes never move a key.
 */
export function withRecordedOwners(
  settings: AppSettings = loadAppSettings(),
  workspaces?: Workspace[],
): AppSettings & { environmentOwners: Record<string, EnvKeyOwner> } {
  if (settings.environmentOwners) {
    return settings as AppSettings & { environmentOwners: Record<string, EnvKeyOwner> };
  }
  const ws = workspaces ?? listWorkspaces();
  const environmentOwners: Record<string, EnvKeyOwner> = {};
  for (const key of Object.keys(settings.environment)) {
    const owner = ownerFromKeyName(key, ws);
    if (owner) environmentOwners[key] = owner;
  }
  saveAppSettings({ ...settings, environmentOwners });
  return { ...settings, environmentOwners };
}

function exactRegistered(path: string, workspaces: Workspace[]): string | null {
  const want = canonicalizeRepoPath(path);
  const hit = workspaces.find((w) => canonicalizeRepoPath(w.path) === want);
  return hit ? repoKey(hit.path) : null;
}

function isOwnCheckout(path: string): boolean {
  try {
    return statSync(join(path, '.git')).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The registered repo a path belongs to. A linked worktree belongs to the
 * checkout its `.git` file names (even when it sits inside another project's
 * folder); a registered path to itself; another repo's checkout to nothing.
 * Only a folder inside a checkout falls back to the registered repo containing it.
 */
export function registeredRepoRoot(
  path: string | null | undefined,
  workspaces: Workspace[] = listWorkspaces(),
): string | null {
  if (!path || !existsSync(path)) return path ? matchRegisteredWorkspace(path, workspaces) : null;
  const primary = primaryCheckoutFromLinkedWorktree(path);
  if (primary) return exactRegistered(primary, workspaces);
  const exact = exactRegistered(path, workspaces);
  if (exact || isOwnCheckout(path)) return exact;
  return matchRegisteredWorkspace(path, workspaces);
}

/** May a process of `repoRoot` (null: the app itself, a Global chat) get saved `key`? */
function savedKeyFilter(
  owners: Record<string, EnvKeyOwner>,
  repoRoot: string | null,
): (key: string) => boolean {
  return (key) => {
    const owner = owners[key];
    if (!owner) return true;
    return 'repo' in owner && repoRoot != null && repoKey(owner.repo) === repoRoot;
  };
}

interface SavedEnvScope {
  settings: AppSettings;
  allows: (key: string) => boolean;
}

/** Keys `applySharedAppEnvironment` filled per target, so a later call can take them back. */
const appFills = new WeakMap<NodeJS.ProcessEnv, Map<string, string>>();

/**
 * Sideboard.app's own env: shared keys only. Fills this call made earlier and
 * that are now deleted, changed, or owned are taken back first. Every spawn
 * calls it again, so the app env follows the current settings.
 */
export function applySharedAppEnvironment(
  target: NodeJS.ProcessEnv = process.env,
  settings?: AppSettings,
): NodeJS.ProcessEnv {
  const current = withRecordedOwners(settings);
  for (const [key, value] of appFills.get(target) ?? []) {
    if (target[key] === value) delete target[key];
  }
  const shared = savedKeyFilter(current.environmentOwners, null);
  const filled = new Map(
    Object.entries(current.environment).filter(
      ([key, value]) => value && shared(key) && !target[key],
    ),
  );
  applyAppEnvironment(target, current, (key) => !shared(key));
  appFills.set(target, filled);
  return target;
}

function savedEnvScope(
  path: string | null | undefined,
  settings?: AppSettings,
  workspaces: Workspace[] = listWorkspaces(),
): SavedEnvScope {
  const current = withRecordedOwners(settings, workspaces);
  if (appFills.has(process.env)) applySharedAppEnvironment(process.env, current);
  return {
    settings: current,
    allows: savedKeyFilter(current.environmentOwners, registeredRepoRoot(path, workspaces)),
  };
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
 * keys and its project's keys into gaps (a shell value wins). Same result in Sideboard.app and the CLI.
 * Launch the child with exactly this env (execa: `extendEnv: false`).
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
    if (value && scope.allows(key) && !env[key]) env[key] = value;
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
 * unregistered path gets shared keys only. Launch with exactly this env.
 */
export function projectChildEnv(
  path: string | null | undefined,
  extra?: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const scope = savedEnvScope(path);
  const base = stripSavedValues({ ...process.env }, scope);
  return childEnvWithAppSettings(extra, (key) => !scope.allows(key), base);
}

/** `projectChildEnv` for a thread: its repo path first, then its worktree. */
export function threadChildEnv(
  thread: Pick<Thread, 'repoPath' | 'worktreePath'>,
  extra?: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  return projectChildEnv(thread.repoPath || thread.worktreePath, extra);
}

/** Names of the saved keys a process at `path` gets. */
export function savedEnvKeysFor(path: string | null | undefined): string[] {
  const scope = savedEnvScope(path);
  return Object.entries(scope.settings.environment)
    .filter(([key, value]) => value && scope.allows(key))
    .map(([key]) => key)
    .sort();
}
