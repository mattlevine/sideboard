/**
 * Settings → Projects scope helpers: which project an env key is named for,
 * and a project's own stored profile. Pure, so the Settings modal and the
 * sidebar can share it.
 */
import type { EnvKeyOwner, ProjectProfileSettings, Workspace } from '@sideboard-ai/core';
import { GLOBAL_WORKSPACE_ID } from '../lib/global-workspace';
import { repoBasename } from '../lib/workspace-chrome';

/** The key project profiles are stored under (core `profileRepoKey`): the path without a trailing slash. */
const pathKey = (path: string | null | undefined): string => (path ?? '').trim().replace(/\/+$/, '');

/** Same rule as core `projectEnvSlug` (`packages/core/src/store/env-scope.ts`); empty when the name has no letters or digits. */
export function projectEnvSlug(projectName: string): string {
  return projectName
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .toUpperCase()
    .slice(0, 40);
}

/**
 * Same rule as core `projectEnvPrefix`: `set_env scope=project` stores
 * `APPLE_ID` for project `sideboard` as `SIDEBOARD_APPLE_ID`.
 */
export function projectEnvPrefix(projectName: string): string {
  return `${projectEnvSlug(projectName) || 'PROJECT'}_`;
}

export function samePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b);
}

/** A sidebar project row path, not the global chat group or a packaged-app cwd. */
export function isProjectPath(path: string | null | undefined): path is string {
  const p = path?.trim();
  return Boolean(p && p !== GLOBAL_WORKSPACE_ID && p !== '/' && p !== '.');
}

/** The project paths the sidebar shows from chats, for Settings → Projects (sorted, once each). */
export function settingsProjectPaths(repoPaths: Array<string | null | undefined>): string[] {
  return [...new Set(repoPaths.filter(isProjectPath))].sort();
}

/**
 * Settings → Projects rows: the registered projects, plus every other project the
 * sidebar shows (repos that only come from chats, or the launch repo). Profiles
 * are keyed by path, so an unregistered project saves the same way.
 */
export function withProjectPaths(
  projects: Workspace[],
  paths: Array<string | null | undefined>,
): Workspace[] {
  const out = [...projects];
  for (const raw of paths) {
    if (!raw?.trim() || out.some((p) => samePath(p.path, raw))) continue;
    const path = pathKey(raw);
    out.push({ path, name: repoBasename(path), addedAt: '' });
  }
  return out.length === projects.length ? projects : out;
}

/** What Settings shows for a saved key, from its recorded owner (core `env-scope.ts`). */
export type EnvKeyState<T> =
  | { kind: 'project'; project: T }
  | { kind: 'orphaned'; repo: string }
  | { kind: 'ambiguous'; repos: string[] };

/**
 * Each project key's state. `project`: only that registered project's agents
 * get it. `orphaned` (its project is no longer registered) and `ambiguous`
 * (saved while two projects shared its prefix): withheld from every agent.
 * Shared keys (no recorded owner) are absent.
 */
export function envKeyStates<T extends { path: string }>(
  keys: string[],
  owners: Record<string, EnvKeyOwner> | undefined,
  projects: T[],
): Map<string, EnvKeyState<T>> {
  const states = new Map<string, EnvKeyState<T>>();
  for (const key of keys) {
    const owner = owners?.[key];
    if (!owner) continue;
    if ('ambiguous' in owner) {
      states.set(key, { kind: 'ambiguous', repos: owner.ambiguous });
      continue;
    }
    const project = projects.find((p) => samePath(p.path, owner.repo));
    states.set(key, project ? { kind: 'project', project } : { kind: 'orphaned', repo: owner.repo });
  }
  return states;
}

/** Other registered projects whose name gives `project`'s env prefix (then no agent gets those keys). */
export function envPrefixSharers<T extends { name: string }>(project: T, projects: T[]): T[] {
  const slug = projectEnvSlug(project.name.trim());
  if (!slug) return [];
  return projects.filter((p) => p !== project && projectEnvSlug(p.name.trim()) === slug);
}

type Profiles = Record<string, ProjectProfileSettings>;

/** This project's own stored profile (not a parent's). */
export function ownProfile(projects: Profiles, path: string): ProjectProfileSettings | undefined {
  return projects[pathKey(path)];
}
