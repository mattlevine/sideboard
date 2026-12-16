import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadAppSettings, saveAppSettings } from '../store/app-settings.js';
import { NO_WORKSPACES_REASON } from './host/host-op-ops.js';
import { MacCloudAgent } from './mac-agent.js';
import { updateMacCloudState } from './mac-state.js';
import { defaultStackConfig, writeStackConfig } from './stack-config.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';

// The first run (docs/cloud-preview.md): a host deployed without `--workspaces` answers
// Where: Cloud with what to run, not "unknown operation kind: create".
describe('a cloud host with no workspaces yet', () => {
  let stack: CloudStack | null = null;
  let agent: MacCloudAgent | null = null;
  afterEach(async () => {
    agent?.stop();
    await stack?.close();
    const s = loadAppSettings();
    saveAppSettings({ ...s, advanced: { ...s.advanced, cloudWorkspacesPreview: false } });
  });

  it('refuses a create with the command that adds them', async () => {
    const s = loadAppSettings();
    saveAppSettings({ ...s, advanced: { ...s.advanced, cloudWorkspacesPreview: true } });
    stack = await startCloudStack();
    const st = stack;
    const dir = mkdtempSync(join(tmpdir(), 'cloud-no-ws-'));
    writeStackConfig(defaultStackConfig({ name: 'trial', release: '0.1.391', org: 'o', spritesOrg: 'so' }), dir);
    updateMacCloudState((m) => ({ ...m, relay: { deviceId: st.deviceId, relayUrl: st.relayUrl, origin: st.origin }, execKey: st.execKey(), ownerSecret: st.ownerSecret, ownerSecretState: 'set' }), dir);
    agent = new MacCloudAgent({ relayUrl: st.relayUrl, accountToken: st.macToken, dir });
    await agent.start();
    await until(() => agent!.status().view.kind === 'approve', 5000, 'approve view');
    expect(await agent.approve([])).toMatchObject({ ok: true });
    const made = await agent.createWorkspace({ project: '/repo', repo: 'o/r', branch: 'main', title: 'r', harness: 'claude' });
    expect(made).toEqual({ ok: false, reason: NO_WORKSPACES_REASON });
  });
});
