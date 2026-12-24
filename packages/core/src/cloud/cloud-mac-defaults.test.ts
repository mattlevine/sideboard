import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isolatedStore } from '../agents/registered-mcp-fixtures.js';
import { loadAppSettings, saveAppSettings } from '../store/app-settings.js';
import type { Autonomy } from '../types/thread.js';
import { MacCloudAgent } from './mac-agent.js';
import { updateMacCloudState } from './mac-state.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';

/** The host learns this Mac's default permission mode from the Mac, for the creates the Mac is not part of (§22.7, SL0). */

describe('this Mac’s default permission mode', { timeout: 60_000 }, () => {
  let store: ReturnType<typeof isolatedStore>;
  let stack: CloudStack;
  let agent: MacCloudAgent | null = null;
  const prevEnv = { ...process.env };

  function setDefault(autonomy: Autonomy | undefined): void {
    const s = loadAppSettings();
    saveAppSettings({ ...s, defaults: { ...s.defaults, autonomy }, advanced: { ...s.advanced, cloudWorkspacesPreview: true } });
  }

  beforeEach(() => {
    store = isolatedStore();
    process.env.SIDEBOARD_APP_DATA = store.dataDir;
    process.env.SIDEBOARD_SECRET_VAULT = 'plain';
    setDefault('default');
  });

  afterEach(async () => {
    agent?.stop();
    await stack?.close();
    for (const key of ['SIDEBOARD_APP_DATA', 'SIDEBOARD_SECRET_VAULT']) {
      if (prevEnv[key] === undefined) delete process.env[key];
      else process.env[key] = prevEnv[key];
    }
    store.cleanup();
  });

  async function approved(rowsPollMs: number): Promise<() => string | undefined> {
    const macDir = join(store.dataDir, 'cloud');
    mkdirSync(macDir, { recursive: true });
    stack = await startCloudStack();
    const s = stack;
    updateMacCloudState((st) => ({ ...st, relay: { deviceId: s.deviceId, relayUrl: s.relayUrl, origin: s.origin }, execKey: s.execKey(), ownerSecret: s.ownerSecret, ownerSecretState: 'set' }), macDir);
    agent = new MacCloudAgent({ relayUrl: s.relayUrl, accountToken: s.macToken, dir: macDir, rowsPollMs });
    await agent.start();
    expect((await agent.approve([])).ok).toBe(true);
    return () => s.host.store.macDefaults().autonomy;
  }

  it('reaches the host as part of approval, not at a later tick', async () => {
    const told = await approved(1_000_000);
    expect(told()).toBe('default');
  });

  it('reaches the host again when it changes', async () => {
    const told = await approved(100);
    setDefault(undefined);
    await until(() => told() === 'full', 10_000, 'told of the change');
  });
});
