/**
 * Per-repo settings (Settings → Projects): context notes and the
 * ready-for-review label. Pure; `app-settings.ts` loads and saves them. A
 * stored `outbound` (the removed autonomy dial) is dropped on read.
 */
import { foldLegacyRolesIntoNotes, normalizeProfileNotes } from './account-profile.js';

/** The key project profiles are stored under: the repo path without a trailing slash. */
export function profileRepoKey(path: string | null | undefined): string {
  return (path ?? '').trim().replace(/\/+$/, '');
}

/**
 * The stored project keys that govern a repo path, nearest first: its own and
 * every stored ancestor (a worktree or a nested repo). A stored path below the
 * repo never matches, or `/Users/me` would take the first project's settings.
 */
export function matchingProfileKeys(projects: Record<string, unknown> | undefined, repoPath: string | null | undefined): string[] {
  const want = profileRepoKey(repoPath);
  if (!want || !projects) return [];
  return Object.keys(projects)
    .map((key) => ({ key, stored: profileRepoKey(key) }))
    .filter(({ stored }) => stored && (stored === want || want.startsWith(`${stored}/`)))
    .sort((a, b) => b.stored.length - a.stored.length)
    .map(({ key }) => key);
}

/** Per-repo context (Settings → Projects). Adds to account context. */
export interface ProjectProfileSettings {
  notes?: string;
  /**
   * GitHub label that means this PR is ready for coworkers to review
   * (e.g. `eng-review`). Empty = no special ready-for-review tag.
   */
  reviewLabel?: string;
  /** @deprecated Folded into {@link ProjectProfileSettings.notes} on read. */
  roles?: string[];
  /** @deprecated Folded into {@link ProjectProfileSettings.notes} on read. */
  role?: string;
}

/** Settings → Projects edit. Omitted fields are left as they are. */
export interface ProjectProfilePatch {
  notes?: string | null;
  reviewLabel?: string | null;
}

/** GitHub label max length. */
export const REVIEW_LABEL_MAX = 50;

/** Trim a GitHub workflow label used as ready-for-review (e.g. `eng-review`). */
export function normalizeReviewLabel(value?: string | null): string {
  const label = (value ?? '').trim().replace(/^:+/, '').slice(0, REVIEW_LABEL_MAX);
  if (!label || /[,|]/.test(label)) return '';
  return label;
}

function projectProfileHasFields(profile: ProjectProfileSettings): boolean {
  return Boolean(profile.notes || profile.reviewLabel);
}

function normalizeProjectProfile(raw: unknown): ProjectProfileSettings | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const source = raw as Record<string, unknown>;
  const out: ProjectProfileSettings = {};
  const notes = foldLegacyRolesIntoNotes(source.roles, source.role, source.notes);
  if (notes) out.notes = notes;
  const reviewLabel = normalizeReviewLabel(
    typeof source.reviewLabel === 'string' ? source.reviewLabel : null,
  );
  if (reviewLabel) out.reviewLabel = reviewLabel;
  return projectProfileHasFields(out) ? out : undefined;
}

export function normalizeProjects(raw: unknown): Record<string, ProjectProfileSettings> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, ProjectProfileSettings> = {};
  for (const [path, value] of Object.entries(raw as Record<string, unknown>)) {
    const key = profileRepoKey(path);
    if (!key) continue;
    const profile = normalizeProjectProfile(value);
    if (profile) out[key] = profile;
  }
  return out;
}

/** Match a repo or worktree path to its stored project profile key (its own, else the nearest parent's). */
export function findProjectProfileKey(
  projects: Record<string, ProjectProfileSettings>,
  repoPath?: string | null,
): string | undefined {
  return matchingProfileKeys(projects, repoPath)[0];
}

/** Apply a Settings → Projects edit. Undefined when nothing is left to store. */
export function applyProjectProfilePatch(
  existing: ProjectProfileSettings | undefined,
  patch: ProjectProfilePatch,
): ProjectProfileSettings | undefined {
  const next: ProjectProfileSettings = { ...existing };
  if ('notes' in patch) {
    const notes = normalizeProfileNotes(patch.notes);
    if (!notes) delete next.notes;
    else next.notes = notes;
  }
  if ('reviewLabel' in patch) {
    const reviewLabel = normalizeReviewLabel(patch.reviewLabel);
    if (!reviewLabel) delete next.reviewLabel;
    else next.reviewLabel = reviewLabel;
  }
  delete next.roles;
  delete next.role;
  return projectProfileHasFields(next) ? next : undefined;
}

/** Ready-for-review GitHub label from Settings → Projects (empty if unset). */
export function resolveProjectReviewLabel(
  settings: { projects: Record<string, ProjectProfileSettings> },
  repoPath?: string | null,
): string {
  const key = findProjectProfileKey(settings.projects, repoPath);
  if (!key) return '';
  return settings.projects[key]?.reviewLabel?.trim() || '';
}
