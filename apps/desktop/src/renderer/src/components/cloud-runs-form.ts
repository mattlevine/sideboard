import type { CloudRunsDraft } from '@sideboard-ai/core';

export interface CloudRunsFormState {
  /** One path per line. */
  sourceFiles: string;
  safeToRunTwice: boolean;
  keyExpiry: Record<string, string>;
  supabaseProjects: string;
  supabaseFields: string;
  supabaseWindow: string;
  vercelTeam: string;
  vercelProjects: string;
  vercelWindow: string;
  maxRequests: string;
}

const list = (text: string) => text.split(/[\s,]+/).filter(Boolean);

export function cloudRunsForm(draft: CloudRunsDraft): CloudRunsFormState {
  const { supabase, vercel, maxRequestsPerRun } = draft.limits;
  return {
    sourceFiles: draft.sourceFiles.join('\n'),
    safeToRunTwice: draft.safeToRunTwice,
    keyExpiry: { ...draft.keyExpiry },
    supabaseProjects: supabase?.projects.join(', ') ?? '',
    supabaseFields: supabase?.settingFields.join(', ') ?? '',
    supabaseWindow: String(supabase?.maxWindowMinutes ?? 60),
    vercelTeam: vercel?.teamId ?? '',
    vercelProjects: vercel?.projects?.join(', ') ?? '',
    vercelWindow: String(vercel?.maxWindowMinutes ?? 60),
    maxRequests: String(maxRequestsPerRun),
  };
}

/** A vendor's limits go only with its key. The app checks every value again. */
export function cloudRunsDraft(form: CloudRunsFormState, keyNames: readonly string[]): CloudRunsDraft {
  return {
    sourceFiles: form.sourceFiles.split('\n').map((line) => line.trim()).filter(Boolean),
    safeToRunTwice: form.safeToRunTwice,
    keyExpiry: form.keyExpiry,
    limits: {
      maxRequestsPerRun: Number(form.maxRequests),
      ...(keyNames.includes('SUPABASE_ACCESS_TOKEN')
        ? {
            supabase: {
              projects: list(form.supabaseProjects),
              settingFields: list(form.supabaseFields),
              maxWindowMinutes: Number(form.supabaseWindow),
            },
          }
        : {}),
      ...(keyNames.includes('VERCEL_TOKEN')
        ? { vercel: { teamId: form.vercelTeam.trim(), projects: list(form.vercelProjects), maxWindowMinutes: Number(form.vercelWindow) } }
        : {}),
    },
  };
}
