import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

/** Settings → Remote → Assistants (`integrations.mcpHttpEnabled` / `mcpHttpPort`). */
describe('MCP over HTTP settings', () => {
  const prevHome = process.env.HOME;

  afterEach(() => {
    process.env.HOME = prevHome;
    vi.resetModules();
  });

  async function load() {
    process.env.HOME = mkdtempSync(join(tmpdir(), 'sb-mcp-http-settings-'));
    return import('./app-settings.js');
  }

  it('keeps the HTTP MCP connector off by default and only takes a usable port', async () => {
    const mod = await load();
    expect(mod.mcpHttpSettings()).toEqual({ enabled: false, port: 8790 });
    mod.updateIntegrationsSettings({ mcpHttpEnabled: true, mcpHttpPort: 9123 });
    expect(mod.mcpHttpSettings()).toEqual({ enabled: true, port: 9123 });
    mod.updateIntegrationsSettings({ mcpHttpPort: 80 });
    expect(mod.mcpHttpSettings().port).toBe(8790);
    mod.updateIntegrationsSettings({ mcpHttpEnabled: null, mcpHttpPort: null });
    expect(mod.mcpHttpSettings()).toEqual({ enabled: false, port: 8790 });
  });
});
