/**
 * Settings → Projects scope helpers: which project an env key belongs to, and
 * which of a project's settings differ from the default every project starts with.
 * Pure, so the Settings modal and the sidebar can share it.
 */
import type { ProjectProfileSettings } from '@sideboard-ai/core';
import { GLOBAL_WORKSPACE_ID } from '../lib/global-workspace';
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

type NamedProject = { name: string; path: string };

export function samePath(a: string, b: string): boolean {
  return a.replace(/\/+$/, '') === b.replace(/\/+$/, '');
}

/** A sidebar project row path, not the global chat group or a packaged-app cwd. */
export function isSettingsProjectPath(path: string | null | undefined): boolean {
  const p = path?.trim();
  return Boolean(p && p !== GLOBAL_WORKSPACE_ID && p !== '/' && p !== '.');
}

/** The project paths the sidebar shows from chats, for Settings → Projects (sorted, once each). */
export function settingsProjectPaths(repoPaths: Array<string | null | undefined>): string[] {
  return [...new Set(repoPaths.filter(isSettingsProjectPath) as string[])].sort();
}

/**
 * Settings → Projects rows: the registered projects, plus every other project the
 * sidebar shows (repos that only come from chats, or the launch repo). Profiles
 * are keyed by path, so an unregistered project saves the same way.
 */
export function withProjectPaths<T extends NamedProject>(
  projects: T[],
  paths: Array<string | null | undefined>,
  make: (path: string, name: string) => T,
): T[] {
  let out = projects;
  for (const raw of paths) {
    const path = raw?.trim();
    if (!path || out.some((p) => samePath(p.path, path))) continue;
    const name = path.replace(/\/+$/, '').split('/').pop() || path;
    out = [...out, make(path, name)];
  }
  return out;
}

/**
 * The project an env key was stored for, by prefix (longest prefix wins, as in
 * core `classifyEnvKey`). Null for an account key every project shares.
 */
export function envKeyProject<T extends NamedProject>(key: string, projects: T[]): T | null {
  let best: T | null = null;
  let bestLen = 0;
  for (const project of projects) {
    const name = project.name.trim();
    if (!name) continue;
    const prefix = projectEnvPrefix(name);
    if (prefix === 'PROJECT_') continue;
    if (key.startsWith(prefix) && prefix.length > bestLen) {
      best = project;
      bestLen = prefix.length;
    }
  }
  return best;
}

/** Env keys stored for this project (its `PREFIX_` keys). */
export function projectEnvKeys(keys: string[], project: NamedProject, projects: NamedProject[]): string[] {
  return keys.filter((key) => envKeyProject(key, projects)?.path === project.path);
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
export function projectDialSummary(profile: ProjectProfileSettings | undefined): string {
  const overrides = projectDialOverrides(profile);
  if (overrides.length === 0) return `Autonomy: ${OUTBOUND_POLICY_LABELS[DEFAULT_OUTBOUND_POLICY]} for all`;
  return overrides
    .map((o) => `${OUTBOUND_DIAL_LABELS[o.kind]}: ${OUTBOUND_POLICY_LABELS[o.policy]}`)
    .join(' · ');
}
