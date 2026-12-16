import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Settings → Advanced → Cloud workspaces (preview) (docs/system/self-hosted-cloud.md §9.4, §16):
// off by default, and the Settings switch's save (`updateAdvancedSettings`) turns it on and off.
// Core's own gate (`cloudWorkspacesEnabled`) reads the same field.
describe('cloud workspaces preview setting', () => {
  const prevHome = process.env.HOME;

  afterEach(() => {
    process.env.HOME = prevHome;
    vi.resetModules();
  });

  async function load() {
    process.env.HOME = mkdtempSync(join(tmpdir(), 'sb-cloud-preview-'));
    return { settings: await import('./app-settings.js'), cloud: await import('../cloud/cloud-create.js') };
  }

  it('is off by default', async () => {
    const { settings, cloud } = await load();
    expect(settings.loadAppSettings().advanced.cloudWorkspacesPreview).toBeUndefined();
    expect(cloud.cloudWorkspacesEnabled()).toBe(false);
  });

  it('saves from the switch, survives a reload, and turns off again', async () => {
    const { settings } = await load();
    expect(settings.updateAdvancedSettings({ cloudWorkspacesPreview: true }).advanced.cloudWorkspacesPreview).toBe(true);

    vi.resetModules();
    const fresh = await import('../cloud/cloud-create.js');
    expect(fresh.cloudWorkspacesEnabled()).toBe(true);

    const again = await import('./app-settings.js');
    expect(again.updateAdvancedSettings({ showCost: true }).advanced.cloudWorkspacesPreview).toBe(true);
    expect(again.updateAdvancedSettings({ cloudWorkspacesPreview: false }).advanced.cloudWorkspacesPreview).toBe(false);
    expect(fresh.cloudWorkspacesEnabled()).toBe(false);
  });
});
