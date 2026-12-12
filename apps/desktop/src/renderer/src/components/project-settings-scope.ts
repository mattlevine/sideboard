/**
 * Settings → Projects scope helpers: which project an env key belongs to, and
 * which of a project's settings differ from the default every project starts with.
 * Pure, so the Settings modal and the sidebar can share it.
 */
import type { ProjectProfileSettings, Workspace } from '@sideboard-ai/core';
import { GLOBAL_WORKSPACE_ID } from '../lib/global-workspace';
import { repoBasename } from '../lib/workspace-chrome';
import {
  DEFAULT_OUTBOUND_POLICY,
  outboundPolicyFor,
  type OutboundDraftKind,
  type OutboundPolicy,
} from '@sideboard/outbound-autonomy';

/**
 * Same rule as core `projectEnvPrefix` (`packages/core/src/store/env-vars.ts`):
 * `set_env scope=project` stores `APPLE_ID` for project `sideboard` as `SIDEBOARD_APPLE_ID`.
 */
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

/** Same key core `profileRepoKey` stores project profiles under (no trailing slash). */
function pathKey(path: string): string {
  return path.trim().replace(/\/+$/, '');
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

/**
 * Each env key's project, by name prefix (longest prefix wins, as in core
 * `classifyEnvKey`). Pass registered projects only: core stores `PREFIX_` keys
 * for those alone. Keys every project shares are absent from the map.
 */
export function envKeyOwners<T extends { name: string }>(keys: string[], projects: T[]): Map<string, T> {
  const prefixes = projects
    .filter((p) => p.name.trim())
    .map((project) => ({ project, prefix: projectEnvPrefix(project.name.trim()) }))
    .filter((p) => p.prefix !== 'PROJECT_')
    .sort((x, y) => y.prefix.length - x.prefix.length);
  const owners = new Map<string, T>();
  for (const key of keys) {
    const hit = prefixes.find((p) => key.startsWith(p.prefix));
    if (hit) owners.set(key, hit.project);
  }
  return owners;
}

export const OUTBOUND_DIAL_KINDS: OutboundDraftKind[] = ['merge', 'post', 'image'];

export const OUTBOUND_DIAL_LABELS: Record<OutboundDraftKind, string> = {
  merge: 'Merges',
  post: 'Posting to X',
  image: 'Image uploads',
};

export const OUTBOUND_POLICY_LABELS: Record<OutboundPolicy, string> = {
  ask: 'Ask first',
  allow: 'Allow',
  never: 'Never',
};

/** Autonomy-dial kinds this project sets away from the default (Ask first). */
export function projectDialOverrides(
  profile: ProjectProfileSettings | undefined,
): Array<{ kind: OutboundDraftKind; policy: OutboundPolicy }> {
  return OUTBOUND_DIAL_KINDS.map((kind) => ({
    kind,
    policy: outboundPolicyFor(profile?.outbound, kind),
  })).filter((row) => row.policy !== DEFAULT_OUTBOUND_POLICY);
}

/** One line for the project list: what differs from the default, or that nothing does. */
export function projectDialSummary(
  overrides: ReturnType<typeof projectDialOverrides>,
): string {
  if (overrides.length === 0) return `Autonomy: ${OUTBOUND_POLICY_LABELS[DEFAULT_OUTBOUND_POLICY]} for all`;
  return overrides
    .map((o) => `${OUTBOUND_DIAL_LABELS[o.kind]}: ${OUTBOUND_POLICY_LABELS[o.policy]}`)
    .join(' · ');
}
