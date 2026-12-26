import { afterEach, describe, expect, it } from 'vitest';
import { deploy } from './cli/deploy.js';
import { MacCloudAgent } from './mac-agent.js';
import { until } from './testing/cloud-stack.js';
import { startCliStack, type CliStack } from './testing/cli-stack.js';
import { approveNewHost } from './testing/recover-stack.js';

/**
 * A host that restarts again before the Mac has finished reconnecting (recovery
 * restarts it twice in a row) sends no third notice: the second must not be lost.
 */
describe('the Mac agent and a host that restarts twice', { timeout: 60_000 }, () => {
  let stack: CliStack | undefined;
  let agent: MacCloudAgent | undefined;

  afterEach(async () => {
    agent?.stop();
    await stack?.close();
    agent = stack = undefined;
  });

  it('resumes with a host that restarted while the last reconnect was still reading', async () => {
    stack = await startCliStack();
    const deployed = deploy(stack.deps, { waitForApprovalMs: 20_000 });
    agent = await approveNewHost(stack);
    expect((await deployed).approved).toBe(true);
    const connected = () => agent!.status().role !== null && !agent!.status().hold;
    await until(connected, 15_000, 'connected after the deploy');

    const restart = async () => {
      const before = stack!.hosts.length;
      const [machine] = stack!.fly.apps.get('matt-host')!.machines;
      await stack!.fly.restartMachine('matt-host', machine!.id);
      await until(() => stack!.hosts.length > before && stack!.hosts.at(-1)!.host.sessions.size > 0, 15_000, 'the Mac reached the new host');
    };
    // Hold the last step of a reconnect, as a slow read of the workspace rows would.
    const reads = agent as unknown as { rows: () => Promise<void> };
    const rows = reads.rows.bind(agent);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let reading = false;
    reads.rows = async () => {
      reading = true;
      await held;
      return rows();
    };

    await restart();
    await until(() => reading, 15_000, 'resumed, and reading the rows');
    await restart();
    expect(connected()).toBe(false);
    release();

    await until(connected, 10_000, 'connected to the host that runs now');
  });
});
