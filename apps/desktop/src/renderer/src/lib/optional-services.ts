import type { OptionalServiceId, OptionalServiceSpec, PublicAppSettings } from '@sideboard-ai/core';

/** Renderer copy of the Connectors optional-service catalog (no Node imports). */
export const OPTIONAL_SERVICES: readonly OptionalServiceSpec[] = [
  {
    id: 'vercel',
    label: 'Vercel',
    hint: 'Deploys and project settings. Agents use the `vercel` CLI (`VERCEL_TOKEN`).',
    tokenPlaceholder: 'token from vercel.com/account/tokens',
    tokenDocs: 'https://vercel.com/account/tokens',
    envKey: 'VERCEL_TOKEN',
    cli: 'vercel',
    npmPackage: 'vercel',
  },
  {
    id: 'supabase',
    label: 'Supabase',
    hint: 'Database and project management. Agents use the `supabase` CLI (`SUPABASE_ACCESS_TOKEN`).',
    tokenPlaceholder: 'sbp_…',
    tokenDocs: 'https://supabase.com/dashboard/account/tokens',
    envKey: 'SUPABASE_ACCESS_TOKEN',
    cli: 'supabase',
    npmPackage: 'supabase',
  },
];

export function emptyPublicIntegrations(): PublicAppSettings['integrations'] {
  return {
    hasLinearApiKey: false,
    hasLinearOAuth: false,
    hasSlackClientSecret: false,
    hasSlackAppToken: false,
    hasGithubPat: false,
    hasAbleTimeToken: false,
    hasAbleTimeOAuth: false,
    hasVercelToken: false,
    hasSupabaseToken: false,
    hasRemoteAccount: false,
  };
}

export function optionalConnected(
  id: OptionalServiceId,
  integrations: PublicAppSettings['integrations'],
): boolean {
  if (id === 'vercel') return Boolean(integrations.hasVercelToken);
  return Boolean(integrations.hasSupabaseToken);
}

export function optionalViewerName(
  id: OptionalServiceId,
  integrations: PublicAppSettings['integrations'],
): string {
  if (id === 'vercel') return integrations.vercelViewerName?.trim() || '';
  return integrations.supabaseViewerName?.trim() || '';
}
