import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadSecretVault, secretVaultPath } from './secret-vault.js';
import { readSecureJson, writeSecureJson } from './secure-file.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sb-secret-vault-'));
  vi.stubEnv('SIDEBOARD_APP_DATA', dir);
  vi.stubEnv('SIDEBOARD_SECRET_VAULT', 'plain');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('secret vault', () => {
  it('purges saved PostHog and Sentry tokens on load (connectors removed)', () => {
    writeSecureJson(secretVaultPath(), {
      vercelToken: 'vercel_keep',
      posthogPersonalApiKey: 'phx_old',
      posthogAccessToken: 'pha_old',
      posthogRefreshToken: 'phr_old',
      sentryAuthToken: 'sentry_old',
    });
    expect(loadSecretVault()).toEqual({ vercelToken: 'vercel_keep' });
    const onDisk = JSON.stringify(readSecureJson(secretVaultPath()));
    expect(onDisk).toContain('vercel_keep');
    expect(onDisk).not.toMatch(/phx_old|pha_old|phr_old|sentry_old/);
  });
});
