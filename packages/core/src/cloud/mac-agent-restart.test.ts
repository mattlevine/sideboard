import { afterEach, describe, expect, it, vi } from 'vitest';
import { deploy } from './cli/deploy.js';
import { resumeSession } from './client/client-flows.js';
import { MemoryClientStore } from './client/client-state.js';
import { CloudClient } from './client/cloud-client.js';
import { MacCloudAgent } from './mac-agent.js';
import { updateMacCloudState } from './mac-state.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { startCliStack, type CliStack } from './testing/cli-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { approveNewHost } from './testing/recover-stack.js';

/**
 * A host that restarts again before a reconnect has finished (recovery restarts
 * it twice in a row) sends no third notice: the second must not be lost, and
 * must not open a second socket either.
 */

/** A step that waits until `release()`: `reached` says it got there. */
function gate() {
  let release = () => {};
  const open = new Promise<void>((resolve) => (release = resolve));
  const held = { reached: false, release: () => release(), wait: () => ((held.reached = true), open) };
  return held;
}

describe('the Mac agent and a host that restarts twice', { timeout: 60_000 }, () => {
  let stack: CliStack | undefined;
  let agent: MacCloudAgent | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    agent?.stop();
    await stack?.close();
    agent = stack = undefined;
  });

  const connected = () => agent!.status().role !== null && !agent!.status().hold;

  /** A deployed and approved stack, with the Mac connected to it. */
  async function approved() {
    stack = await startCliStack();
    const deployed = deploy(stack.deps, { waitForApprovalMs: 20_000 });
    agent = await approveNewHost(stack);
    expect((await deployed).approved).toBe(true);
    await until(connected, 15_000, 'connected after the deploy');
  }

  /** Restart the host, and wait for the relay to have joined the Mac to the new one. */
  async function restart() {
    const before = stack!.hosts.length;
    const [machine] = stack!.fly.apps.get('matt-host')!.machines;
    await stack!.fly.restartMachine('matt-host', machine!.id);
    await until(() => stack!.hosts.length > before && stack!.hosts.at(-1)!.host.sessions.size > 0, 15_000, 'the Mac reached the new host');
  }

  /** Hold the last step of a reconnect, as a slow read of the workspace rows would, across two restarts. */
  async function restartTwiceDuringAReconnect() {
    const reads = agent as unknown as { rows: () => Promise<void> };
    const rows = reads.rows.bind(agent);
    const slow = gate();
    reads.rows = async () => {
      await slow.wait();
      return rows();
    };
    await restart();
    await until(() => slow.reached, 15_000, 'resumed, and reading the rows');
    await restart();
    expect(connected()).toBe(false);
    return slow;
  }

  it('reconnects on its own when its relay socket closes, with no notice from the relay', async () => {
    await approved();
    const client = (agent as unknown as { client: CloudClient }).client;
    (client as unknown as { ws: { close(): void } }).ws.close();
    await until(() => !connected(), 5000, 'the session ended with the socket');
    await until(connected, 10_000, 'the watch reconnected');
    expect((agent as unknown as { client: CloudClient }).client).toBe(client);
  });

  it('resumes with a host that restarted while the last reconnect was still reading', async () => {
    await approved();
    const slow = await restartTwiceDuringAReconnect();
    slow.release();
    await until(connected, 10_000, 'connected to the host that runs now');
  });

  it('drops the queued pass with the client it was for, so the next client opens one socket', async () => {
    await approved();
    const slow = await restartTwiceDuringAReconnect();
    const connect = CloudClient.prototype.connect;
    const dialled: CloudClient[] = [];
    vi.spyOn(CloudClient.prototype, 'connect').mockImplementation(function (this: CloudClient, timeoutMs?: number) {
      dialled.push(this);
      const dialling = connect.call(this, timeoutMs);
      slow.release(); // the held pass ends while this client is still connecting
      return dialling;
    });
    // What a re-pair or a new deploy writes: the watch closes the client and starts another.
    updateMacCloudState((s) => ({ ...s, execKey: `${s.execKey}-changed` }), stack!.dir);
    await until(() => dialled.length > 0, 10_000, 'the watch started a new client');
    await until(connected, 10_000, 'the new client connected');
    expect(dialled).toHaveLength(1);
  });

  // Held after the catch-up, only the outbox replay is left: it ends quietly, so no error asks the watch to retry.
  it('resumes when the host restarts as start() reaches its outbox replay', async () => {
    await approved();
    agent!.stop();
    const slow = gate();
    const catchUp = CloudClient.prototype.catchUp;
    vi.spyOn(CloudClient.prototype, 'catchUp').mockImplementationOnce(async function (this: CloudClient, timeoutMs?: number) {
      const caught = await catchUp.call(this, timeoutMs);
      await slow.wait();
      return caught;
    });
    agent = stack!.agent();
    const started = agent.start();
    await until(() => slow.reached, 15_000, 'start() part way through resuming');
    await restart();
    await new Promise((r) => setTimeout(r, 200)); // the notice reaches the Mac
    slow.release();
    await started;
    await until(connected, 10_000, 'connected to the host that runs now');
  });
});

describe('the shared client (the phone) and a host that restarts during a resume', { timeout: 30_000 }, () => {
  let stack: CloudStack | undefined;

  afterEach(async () => {
    await stack?.close();
    stack = undefined;
  });

  /** A phone that resumes on its own, held part way through a resume while the host restarts. */
  async function restartedDuringResume(step: 'continueAudit' | 'catchUp') {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const added = await addPhone(stack, mac);
    await added.attest();
    let arrivals = 0;
    const phone = stack.client({ store: new MemoryClientStore(added.state), credentials: { sessionTokens: [stack.phoneSession] }, autoResume: true, onEvent: (e) => void (e.kind === 'host-online' && e.online && arrivals++) });
    added.close();
    mac.close();
    await phone.connect();
    await resumeSession(phone);
    const slow = gate();
    // Before the audit the rest of this resume fails; after the catch-up it finishes, with no session and no error.
    if (step === 'continueAudit') {
      const audit = phone.continueAudit.bind(phone);
      vi.spyOn(phone, 'continueAudit').mockImplementationOnce(async (timeoutMs) => (await slow.wait(), audit(timeoutMs)));
    } else {
      const catchUp = phone.catchUp.bind(phone);
      vi.spyOn(phone, 'catchUp').mockImplementationOnce(async (timeoutMs) => {
        const caught = await catchUp(timeoutMs);
        await slow.wait();
        return caught;
      });
    }
    const resumed = phone.resume();
    await until(() => slow.reached, 8000, 'part way through resuming');
    await stack.startHost();
    await until(() => arrivals > 0, 8000, 'the phone heard the new host');
    return { phone, resumed, slow };
  }

  it.each(['continueAudit', 'catchUp'] as const)('resumes again, with no third notice (held at %s)', async (step) => {
    const { phone, resumed, slow } = await restartedDuringResume(step);
    slow.release();
    await resumed;
    expect(phone.role).not.toBeNull();
    expect(stack!.host.hold).toBe(false);
  });

  it('stays closed when it was closed meanwhile', async () => {
    const { phone, resumed, slow } = await restartedDuringResume('continueAudit');
    phone.close();
    slow.release();
    await resumed.catch(() => undefined);
    expect(phone.isOpen()).toBe(false);
    await new Promise((r) => setTimeout(r, 200));
    expect(phone.isOpen()).toBe(false);
  });
});
