/** Who a saved env key belongs to, recorded when it is saved (see `env-scope.ts`). */
export type EnvKeyOwner = { repo: string } | { ambiguous: string[] };

/** `AppSettings.environmentOwners` from disk: a repo path, or the paths that shared its prefix. */
export function normalizeEnvOwners(raw: unknown): Record<string, EnvKeyOwner> {
  const out: Record<string, EnvKeyOwner> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [key, v] of Object.entries(raw as Record<string, unknown>)) {
    const o = v as { repo?: unknown; ambiguous?: unknown } | null;
    if (typeof o?.repo === 'string' && o.repo) out[key] = { repo: o.repo };
    else if (Array.isArray(o?.ambiguous)) {
      out[key] = { ambiguous: o.ambiguous.filter((p): p is string => typeof p === 'string') };
    }
  }
  return out;
}
