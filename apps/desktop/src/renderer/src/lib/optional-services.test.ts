import { describe, expect, it } from 'vitest';
import {
  emptyPublicIntegrations,
  optionalConnected,
  optionalViewerName,
  OPTIONAL_SERVICES,
} from './optional-services';

describe('optional service catalog', () => {
  it('lists Vercel and Supabase (PostHog and Sentry are registered MCP servers now)', () => {
    expect(OPTIONAL_SERVICES.map((s) => s.id)).toEqual(['vercel', 'supabase']);
    expect(OPTIONAL_SERVICES.find((s) => s.id === 'vercel')?.cli).toBe('vercel');
    expect(OPTIONAL_SERVICES.find((s) => s.id === 'vercel')?.npmPackage).toBe('vercel');
    expect(OPTIONAL_SERVICES.find((s) => s.id === 'supabase')?.cli).toBe('supabase');
  });

  it('reads public connection flags and viewer labels', () => {
    const integrations = {
      ...emptyPublicIntegrations(),
      hasVercelToken: true,
      vercelViewerName: 'matt',
    };
    expect(optionalConnected('vercel', integrations)).toBe(true);
    expect(optionalConnected('supabase', integrations)).toBe(false);
    expect(optionalViewerName('vercel', integrations)).toBe('matt');
  });
});
