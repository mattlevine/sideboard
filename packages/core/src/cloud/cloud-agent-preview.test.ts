import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deploy } from './cli/deploy.js';
import { MacCloudAgent } from './mac-agent.js';
import { readMacCloudState } from './mac-state.js';
import { until } from './testing/cloud-stack.js';
import { startCliStack, type CliStack } from './testing/cli-stack.js';
import { settle } from './testing/recover-stack.js';
import { loadAppSettings, saveAppSettings } from '../store/app-settings.js';

/**
 * S2d review follow-up 15: the Mac's cloud-row poll starts when the preview
 * switch turns on, through the agent's own path (deploy, approve, the host's
 * restart, resume). Nothing here calls the poll by hand.
 */
describe('the cloud-row poll and the preview switch', { timeout: 60_000 }, () => {
  let stack: CliStack | undefined;
  let agent: MacCloudAgent | undefined;
  let dataDir = '';
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-preview-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });
  afterEach(async () => {
    agent?.stop();
    await stack?.close();
    stack = undefined;
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const preview = (on: boolean) => {
    const s = loadAppSettings();
    saveAppSettings({ ...s, advanced: { ...s.advanced, cloudWorkspacesPreview: on } });
  };

  it('does not poll while the switch is off, and starts polling once it is turned on', async () => {
    preview(false);
    stack = await startCliStack();
    const deployed = deploy(stack.deps, { waitForApprovalMs: 20_000, workspaces: true });
    await until(() => Boolean(readMacCloudState(stack!.dir).execKey), 15_000, 'deploy read the key');
    agent = new MacCloudAgent({ relayUrl: stack.relayUrl, accountToken: stack.macToken, dir: stack.dir, rowsPollMs: 100 });
    await agent.start();
    await until(() => agent!.status().view.kind === 'approve', 10_000, 'approve view');
    expect((await agent.approve([])).ok).toBe(true);
    expect((await deployed).approved).toBe(true);
    await settle(stack, agent);
    // Count the poll's catch-ups on the agent's own client.
    const client = (agent as unknown as { client: { catchUp: (...a: unknown[]) => Promise<unknown> } }).client;
    let polls = 0;
    const catchUp = client.catchUp.bind(client);
    client.catchUp = (...a: unknown[]) => {
      polls++;
      return catchUp(...a);
    };
    await new Promise((r) => setTimeout(r, 600));
    expect(polls).toBe(0);
    preview(true);
    await until(() => polls > 0, 3000, 'the poll started after the switch turned on');
  });
});
