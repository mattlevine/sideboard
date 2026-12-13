import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('optional services', () => {
  const prevHome = process.env.HOME;

  afterEach(() => {
    process.env.HOME = prevHome;
    vi.resetModules();
  });

  async function load() {
    const home = mkdtempSync(join(tmpdir(), 'sb-optional-svc-'));
    process.env.HOME = home;
    const [mod, fetchMod] = await Promise.all([
      import('./optional-services.js'),
      import('../http/fetch.js'),
    ]);
    return { ...mod, setHttpFetchImpl: fetchMod.setHttpFetchImpl };
  }

  it('tells agents to use official CLIs and skip vendor MCPs', async () => {
    const mod = await load();
    expect(mod.formatOptionalServicesDirective({})).toBeNull();
    expect(mod.formatOptionalServicesReminder({})).toBeNull();

    const text = mod.formatOptionalServicesDirective(
      { vercelToken: 'v', supabaseAccessToken: 's' },
      { vercel: true, supabase: false },
    );
    expect(text).toMatch(/`vercel` \(`VERCEL_TOKEN`\) \(installed\)/);
    expect(text).toMatch(/`supabase` \(`SUPABASE_ACCESS_TOKEN`\) \(not installed/);
    expect(text).toMatch(/Do not add a Vercel MCP/);
    expect(text).toMatch(/needsAuth/);
    expect(text).toMatch(/Do not add a vendor MCP/);
    expect(text).toMatch(/Install CLI in Settings → Connectors/);
    expect(text).toMatch(/\.context\/cli\//);
    expect(text).not.toMatch(/posthog|sentry/i);
    expect(text!.split('\n').length).toBeLessThanOrEqual(10);

    const reminder = mod.formatOptionalServicesReminder({ vercelToken: 'v' }, { vercel: false });
    expect(reminder).toMatch(/needsAuth/);
    expect(reminder).toMatch(/Do not add vendor MCPs/);
    expect(reminder).toMatch(/\.context\/cli\//);
    expect(reminder).toMatch(/`vercel` \(not installed/);
    expect(reminder).not.toMatch(/posthog|sentry/i);
  });

  it('only knows Vercel and Supabase', async () => {
    const mod = await load();
    expect(mod.OPTIONAL_SERVICE_IDS).toEqual(['vercel', 'supabase']);
    expect(mod.isOptionalServiceId('posthog')).toBe(false);
    expect(mod.isOptionalServiceId('sentry')).toBe(false);
  });

  it('connects Vercel after a successful user lookup and vaults the token', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ user: { username: 'matt', name: 'Matt' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const mod = await load();
    mod.setHttpFetchImpl(fetchImpl as unknown as typeof fetch);
    const saved = await mod.connectOptionalService({
      id: 'vercel',
      token: 'vercel_live_test',
    });
    expect(saved.integrations.vercelToken).toBe('vercel_live_test');
    expect(saved.integrations.vercelViewerName).toBe('matt');
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.vercel.com/v2/user');
    expect((init.headers as Record<string, string>).Authorization).toBe(
      'Bearer vercel_live_test',
    );

    const settings = await import('../store/app-settings.js');
    const pub = settings.toPublicAppSettings(settings.loadAppSettings());
    expect(pub.integrations.hasVercelToken).toBe(true);
    expect(pub.integrations.vercelViewerName).toBe('matt');
    expect((pub.integrations as { vercelToken?: string }).vercelToken).toBeUndefined();

    const cleared = mod.disconnectOptionalService('vercel');
    expect(cleared.integrations.vercelToken).toBeUndefined();
    expect(cleared.integrations.vercelViewerName).toBeUndefined();
  });

  it('connects Supabase after listing organizations', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify([{ name: "mattlevine's Org" }, { name: 'Reventure Labs' }]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const mod = await load();
    mod.setHttpFetchImpl(fetchImpl as unknown as typeof fetch);
    const saved = await mod.connectOptionalService({
      id: 'supabase',
      token: 'sbp_test',
    });
    expect(saved.integrations.supabaseAccessToken).toBe('sbp_test');
    expect(saved.integrations.supabaseViewerName).toBe("mattlevine's Org +1");
    const [url] = fetchImpl.mock.calls[0] as unknown as [string];
    expect(url).toBe('https://api.supabase.com/v1/organizations');
  });
});
