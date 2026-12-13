/**
 * Per-repo settings (Settings → Projects): context notes, the ready-for-review
 * label, and the autonomy dial. Pure; `app-settings.ts` loads and saves them.
 */
import { foldLegacyRolesIntoNotes, normalizeProfileNotes } from './account-profile.js';
import {
  matchingProfileKeys,
  normalizeOutboundPolicies,
  patchOutboundPolicies,
  profileRepoKey,
  type OutboundPoliciesPatch,
  type OutboundPolicies,
} from './outbound-autonomy.js';

export { profileRepoKey };

/** Per-repo context (Settings → Projects). Adds to account context. */
export interface ProjectProfileSettings {
  notes?: string;
  /**
   * GitHub label that means this PR is ready for coworkers to review
   * (e.g. `eng-review`). Empty = no special ready-for-review tag.
   */
  reviewLabel?: string;
  /**
   * The autonomy dial: ask, allow, or never per kind of action that leaves
   * this Mac. An omitted kind follows a parent project, then all projects
   * (`resolveOutboundPolicy`). Ask is stored, so it holds under an Allow above.
   */
  outbound?: OutboundPolicies;
  /** @deprecated Folded into {@link ProjectProfileSettings.notes} on read. */
  roles?: string[];
  /** @deprecated Folded into {@link ProjectProfileSettings.notes} on read. */
  role?: string;
}

/** Settings → Projects edit. Omitted fields are left as they are. */
export interface ProjectProfilePatch {
  notes?: string | null;
  reviewLabel?: string | null;
  /** A policy sets that kind; `null` clears it (it follows a parent or all projects again). */
  outbound?: OutboundPoliciesPatch;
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
  return Boolean(profile.notes || profile.reviewLabel || profile.outbound);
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
  const outbound = normalizeOutboundPolicies(source.outbound);
  if (outbound) out.outbound = outbound;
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
  if (patch.outbound) {
    const outbound = patchOutboundPolicies(next.outbound, patch.outbound);
    if (!outbound) delete next.outbound;
    else next.outbound = outbound;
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
