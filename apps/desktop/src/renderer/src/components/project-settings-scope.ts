/**
 * Settings → Projects scope helpers: which project an env key is named for, and
 * the autonomy dial as core enforces it (own value, a parent's, all projects', or Ask).
 * Pure, so the Settings modal and the sidebar can share it.
 */
import type { EnvKeyOwner, ProjectProfileSettings, Workspace } from '@sideboard-ai/core';
import { GLOBAL_WORKSPACE_ID } from '../lib/global-workspace';
import { repoBasename } from '../lib/workspace-chrome';
import {
  DEFAULT_OUTBOUND_POLICY,
  patchOutboundPolicies,
  profileRepoKey as pathKey,
  resolveOutboundPolicy,
  type OutboundKind,
  type OutboundPolicies,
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

/** The kinds with a control in Settings (deploy is stored but not enforced yet). */
export type DialKind = Extract<OutboundKind, 'merge' | 'announce' | 'comment' | 'image'>;

export const OUTBOUND_DIAL_KINDS: DialKind[] = ['merge', 'announce', 'comment', 'image'];

export const OUTBOUND_DIAL_LABELS: Record<DialKind, string> = {
  merge: 'Merges',
  announce: 'Public posts (X)',
  comment: 'PR, issue and ticket comments',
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
 * Where a row's value comes from: this project (`own`), a parent project
 * (`from`), the all-projects default (`all`), or Ask (`default`).
 */
export type DialSource = 'own' | 'parent' | 'all' | 'default';

/** One dial row as core enforces it. */
export type DialRow = { kind: DialKind; policy: OutboundPolicy; source: DialSource; from: string | null };

/** This project's own stored profile (not a parent's). */
export function ownProfile(projects: Profiles, path: string): ProjectProfileSettings | undefined {
  return projects[pathKey(path)];
}

/**
 * The dial for one project, resolved by core `resolveOutboundPolicy` (which the
 * gates and `scripts/outbound-gate.mjs` follow): own, parent, all projects, Ask.
 */
export function projectDial(projects: Profiles, path: string, defaults?: OutboundPolicies): DialRow[] {
  return OUTBOUND_DIAL_KINDS.map((kind) => dialRow(projects, path, kind, defaults));
}

function dialRow(projects: Profiles, path: string, kind: DialKind, defaults?: OutboundPolicies): DialRow {
  const { policy, source, key } = resolveOutboundPolicy(projects, defaults, path, kind);
  if (source !== 'project' || !key) return { kind, policy, source: source === 'all' ? 'all' : 'default', from: null };
  return samePath(key, path)
    ? { kind, policy, source: 'own', from: null }
    : { kind, policy, source: 'parent', from: key };
}

/** The all-projects dial: each kind's default, or Ask (no project applies). */
export function allProjectsDial(defaults?: OutboundPolicies): DialRow[] {
  return OUTBOUND_DIAL_KINDS.map((kind) => dialRow({}, '', kind, defaults));
}

/** What one all-projects kind falls back to when reset. */
export function allProjectsReset(defaults: OutboundPolicies | undefined, kind: DialKind): DialRow {
  return dialRow({}, '', kind, patchOutboundPolicies(defaults, { [kind]: null }, { dropAsk: true }));
}

/** The profiles after a dial edit on this project, as core `applyProjectProfilePatch` stores it. */
export function withDialPatch(projects: Profiles, path: string, patch: DialPatch): Profiles {
  const key = pathKey(path);
  const next: ProjectProfileSettings = { ...projects[key] };
  const outbound = patchOutboundPolicies(next.outbound, patch);
  if (outbound) next.outbound = outbound;
  else delete next.outbound;
  const out = { ...projects };
  if (next.notes || next.reviewLabel || next.outbound) out[key] = next;
  else delete out[key];
  return out;
}

/** What one kind would resolve to after this patch. */
export function dialAfter(
  projects: Profiles,
  path: string,
  patch: DialPatch,
  kind: DialKind,
  defaults?: OutboundPolicies,
): DialRow {
  return dialRow(withDialPatch(projects, path, patch), path, kind, defaults);
}

/** True when this project or a parent sets any kind, so it may differ from All projects. */
export function projectSetsDial(rows: DialRow[]): boolean {
  return rows.some((r) => r.source === 'own' || r.source === 'parent');
}

/** The page a dial card edits: one project (`own`) or all projects (`all`). */
export type DialLevel = Extract<DialSource, 'own' | 'all'>;

/** The select value that follows the level above (a parent project, or all projects). */
export const FOLLOW = 'follow';
export type DialChoice = OutboundPolicy | typeof FOLLOW;

/**
 * What a row's select shows. A project row that inherits shows Follow, so
 * picking Ask first (or the inherited value) stores a choice of its own. The
 * all-projects card has no Follow: Ask first is its floor.
 */
export function dialChoice(row: DialRow, level: DialLevel): DialChoice {
  return level === 'own' && row.source !== 'own' ? FOLLOW : row.policy;
}

/** The save for a select change: Follow clears this page's choice; a policy stores it, Ask included. */
export function choicePatch(kind: DialKind, choice: DialChoice): DialPatch {
  return { [kind]: choice === FOLLOW ? null : choice };
}

/** The Follow option: what clearing this project's choice resolves to ("Follow mono (Allow)"). */
export function followLabel(inherited: DialRow, nameOf: (key: string) => string): string {
  const from = inherited.source === 'parent' && inherited.from ? nameOf(inherited.from) : 'all projects';
  return `Follow ${from} (${OUTBOUND_POLICY_LABELS[inherited.policy]})`;
}

/** "from all projects", "from mono", or '' for this project's own value or the default. */
export function dialOrigin(row: DialRow, nameOf: (key: string) => string): string {
  if (row.source === 'all') return 'from all projects';
  if (row.source === 'parent' && row.from) return `from ${nameOf(row.from)}`;
  return '';
}

/**
 * One line for the project list: each kind not on Ask and where it comes from
 * (once at the end when every kind shares it), or that every kind asks.
 */
export function projectDialSummary(rows: DialRow[], nameOf: (key: string) => string): string {
  const changed = rows.filter((r) => r.policy !== DEFAULT_OUTBOUND_POLICY);
  if (changed.length === 0) return `Autonomy: ${OUTBOUND_POLICY_LABELS[DEFAULT_OUTBOUND_POLICY]} for all`;
  const label = (r: DialRow) => `${OUTBOUND_DIAL_LABELS[r.kind]}: ${OUTBOUND_POLICY_LABELS[r.policy]}`;
  const origins = new Set(changed.map((r) => dialOrigin(r, nameOf)));
  if (origins.size === 1) {
    const [origin] = origins;
    return changed.map(label).join(' · ') + (origin ? ` (${origin})` : '');
  }
  return changed
    .map((r) => {
      const origin = dialOrigin(r, nameOf);
      return origin ? `${label(r)} (${origin})` : label(r);
    })
    .join(' · ');
}
