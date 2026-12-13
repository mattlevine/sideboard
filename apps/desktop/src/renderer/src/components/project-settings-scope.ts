/**
 * Settings → Projects scope helpers: which project an env key is named for, and
 * the autonomy dial as core enforces it (own value, a parent's, or the default).
 * Pure, so the Settings modal and the sidebar can share it.
 */
import type { EnvKeyOwner, ProjectProfileSettings, Workspace } from '@sideboard-ai/core';
import { GLOBAL_WORKSPACE_ID } from '../lib/global-workspace';
import { repoBasename } from '../lib/workspace-chrome';
import {
  DEFAULT_OUTBOUND_POLICY,
  outboundPolicyFor,
  type OutboundKind,
  type OutboundPolicy,
} from '@sideboard/outbound-autonomy';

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

/** The kinds with a control in Settings (deploy is stored but not enforced yet; comments follow post). */
export type DialKind = Extract<OutboundKind, 'merge' | 'post' | 'image'>;

export const OUTBOUND_DIAL_KINDS: DialKind[] = ['merge', 'post', 'image'];

export const OUTBOUND_DIAL_LABELS: Record<DialKind, string> = {
  merge: 'Merges',
  post: 'Posts and comments',
  image: 'Image uploads',
};

export const OUTBOUND_POLICY_LABELS: Record<OutboundPolicy, string> = {
  ask: 'Ask first',
  allow: 'Allow',
  never: 'Never',
};

type Profiles = Record<string, ProjectProfileSettings>;
type DialPatch = Partial<Record<DialKind, OutboundPolicy | null>>;

/**
 * The stored profile that governs a repo path: its own, else the longest stored
 * ancestor. Same rule as core `findProjectProfileKey` (`project-profile.ts`) and
 * `outboundPolicyFrom` in `scripts/outbound-gate.mjs`, which enforce the dial.
 */
function governingKey(projects: Profiles, path: string): string | undefined {
  const want = pathKey(path);
  if (!want) return undefined;
  if (projects[want]) return want;
  let best: string | undefined;
  let bestLen = 0;
  for (const key of Object.keys(projects)) {
    const stored = pathKey(key);
    if (stored && (stored === want || want.startsWith(`${stored}/`)) && stored.length > bestLen) {
      best = key;
      bestLen = stored.length;
    }
  }
  return best;
}

/** This project's own stored profile (not a parent's). */
export function ownProfile(projects: Profiles, path: string): ProjectProfileSettings | undefined {
  return projects[pathKey(path)];
}

/** One dial row as core enforces it: the policy, whether this project set it, and the parent it comes from. */
export type DialRow = { kind: DialKind; policy: OutboundPolicy; own: boolean; from: string | null };

export function projectDial(projects: Profiles, path: string): DialRow[] {
  const key = governingKey(projects, path);
  const from = key && pathKey(key) !== pathKey(path) ? key : null;
  const outbound = key ? projects[key]?.outbound : undefined;
  return OUTBOUND_DIAL_KINDS.map((kind) => ({
    kind,
    policy: outboundPolicyFor(outbound, kind),
    own: !from && outbound?.[kind] != null,
    from,
  }));
}

/**
 * The profiles after a dial edit on this project, as core `applyProjectProfilePatch`
 * stores it: Ask is not written, and a profile left with nothing is removed (so the
 * project falls back to a parent's profile again).
 */
export function withDialPatch(projects: Profiles, path: string, patch: DialPatch): Profiles {
  const key = pathKey(path);
  const own = projects[key];
  const outbound: Record<string, OutboundPolicy> = { ...own?.outbound };
  for (const [kind, policy] of Object.entries(patch)) {
    if (policy == null || policy === DEFAULT_OUTBOUND_POLICY) delete outbound[kind];
    else outbound[kind] = policy;
  }
  const next: ProjectProfileSettings = { ...own, outbound: Object.keys(outbound).length ? outbound : undefined };
  const out = { ...projects };
  if (next.notes || next.reviewLabel || next.outbound) out[key] = next;
  else delete out[key];
  return out;
}

/** What one kind would resolve to after this patch. */
export function dialAfter(projects: Profiles, path: string, patch: DialPatch, kind: DialKind): DialRow {
  return projectDial(withDialPatch(projects, path, patch), path).find((r) => r.kind === kind)!;
}

/** One line for the project list: what differs from the default, or that nothing does. */
export function projectDialSummary(rows: DialRow[], nameOf: (key: string) => string): string {
  const changed = rows.filter((r) => r.policy !== DEFAULT_OUTBOUND_POLICY);
  if (changed.length === 0) return `Autonomy: ${OUTBOUND_POLICY_LABELS[DEFAULT_OUTBOUND_POLICY]} for all`;
  const from = changed[0].from;
  return (
    changed.map((r) => `${OUTBOUND_DIAL_LABELS[r.kind]}: ${OUTBOUND_POLICY_LABELS[r.policy]}`).join(' · ') +
    (from ? ` (from ${nameOf(from)})` : '')
  );
}
