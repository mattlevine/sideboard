/**
 * Per-repo settings (Settings → Projects): context notes, the ready-for-review
 * label, and the autonomy dial. Pure; `app-settings.ts` loads and saves them.
 */
import { foldLegacyRolesIntoNotes, normalizeProfileNotes } from './account-profile.js';
import {
  normalizeOutboundPolicies,
  outboundPolicyFor,
  patchOutboundPolicies,
  type OutboundKind,
  type OutboundPolicies,
  type OutboundPolicy,
} from './outbound-autonomy.js';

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
   * this Mac. Omitted kinds ask. Only `post` is enforced so far.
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
  /** A policy sets that kind; `null` returns it to Ask. */
  outbound?: Partial<Record<OutboundKind, OutboundPolicy | null>>;
}

export function profileRepoKey(path: string): string {
  return path.trim().replace(/\/+$/, '');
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

/** Match a repo or worktree path to a stored project profile key. */
export function findProjectProfileKey(
  projects: Record<string, ProjectProfileSettings>,
  repoPath?: string | null,
): string | undefined {
  const want = profileRepoKey(repoPath ?? '');
  if (!want) return undefined;
  if (projects[want]) return want;
  let best: string | undefined;
  let bestLen = 0;
  for (const key of Object.keys(projects)) {
    const stored = profileRepoKey(key);
    if (!stored) continue;
    // Exact or descendant (worktree). A parent of a stored key must not match —
    // `/Users/me` would otherwise overwrite the first project's context.
    if (stored === want || want.startsWith(`${stored}/`)) {
      if (stored.length > bestLen) {
        best = key;
        bestLen = stored.length;
      }
    }
  }
  return best;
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

/** The project's policy for one outbound kind. Ask when unset. */
export function projectOutboundPolicy(
  projects: Record<string, ProjectProfileSettings>,
  repoPath: string | null | undefined,
  kind: OutboundKind,
): OutboundPolicy {
  const key = findProjectProfileKey(projects, repoPath);
  return outboundPolicyFor(key ? projects[key]?.outbound : undefined, kind);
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
