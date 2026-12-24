import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deploy } from './cli/deploy.js';
import { CloudClient } from './client/cloud-client.js';
import { MacCloudAgent } from './mac-agent.js';
import { macCloudStatePath, readMacCloudState } from './mac-state.js';
import { until } from './testing/cloud-stack.js';
import { startCliStack, type CliStack } from './testing/cli-stack.js';
import { settle } from './testing/recover-stack.js';

/**
 * The Mac's half hangs off having a cloud host, with no setting in between: a
 * Mac with none does nothing, and the cloud-row poll starts on the agent's own
 * path once a host is approved (deploy, approve, the host's restart, resume;
 * S2d review follow-up 15). Nothing here calls the poll by hand.
 */
describe('the cloud-row poll and having a cloud host', { timeout: 60_000 }, () => {
  let stack: CliStack | undefined;
  let agent: MacCloudAgent | undefined;
  let dataDir = '';
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-host-poll-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });
  afterEach(async () => {
    agent?.stop();
    await stack?.close();
    stack = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('with no cloud host, a signed-in Mac opens no connection, polls no rows and keeps no archive copy', async () => {
    const catchUp = vi.spyOn(CloudClient.prototype, 'catchUp');
    const opened = vi.fn(() => {
      throw new Error('no cloud host to connect to');
    });
    const dir = join(dataDir, 'cloud');
    agent = new MacCloudAgent({ relayUrl: 'ws://127.0.0.1:9', accountToken: 'signed-in', dir, rowsPollMs: 50, openSocket: opened });
    await agent.start();
    // Past the agent's 1 s look at state.json, and many poll periods.
    await new Promise((r) => setTimeout(r, 1500));
    expect(opened).not.toHaveBeenCalled();
    expect(catchUp).not.toHaveBeenCalled();
    expect(agent.cloudRows()).toEqual([]);
    expect(await agent.answerCloudAsk('ws_abcdefgh12', 'c', 'q', 'yes')).toMatchObject({ ok: false, reason: expect.stringMatching(/No approved cloud host/) });
    expect(existsSync(join(dir, 'archive'))).toBe(false);
    expect(existsSync(macCloudStatePath(dir))).toBe(false); // nothing written either
  });

  it('starts polling once the host is approved', async () => {
    stack = await startCliStack();
    const deployed = deploy(stack.deps, { waitForApprovalMs: 20_000, workspaces: true });
    await until(() => Boolean(readMacCloudState(stack!.dir).execKey), 15_000, 'deploy read the key');
    const catchUp = vi.spyOn(CloudClient.prototype, 'catchUp');
    agent = new MacCloudAgent({ relayUrl: stack.relayUrl, accountToken: stack.macToken, dir: stack.dir, rowsPollMs: 100 });
    await agent.start();
    await until(() => agent!.status().view.kind === 'approve', 10_000, 'approve view');
    await new Promise((r) => setTimeout(r, 600));
    expect(catchUp).not.toHaveBeenCalled(); // deployed, not yet approved
    expect((await agent.approve([])).ok).toBe(true);
    expect((await deployed).approved).toBe(true);
    await settle(stack, agent);
    catchUp.mockClear();
    await until(() => catchUp.mock.calls.length > 0, 3000, 'the poll is running');
  });
});
