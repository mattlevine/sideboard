import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCloudWorkspace, lockCloud, revokeKills, revokeSecret, workspaceOp } from './client/client-flows.js';
import { revokeKillsText } from './client/client-state.js';
import type { CloudClient } from './client/cloud-client.js';
import { signInItemId } from './sign-in.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { startPool } from './testing/pool-stack.js';

/**
 * A workspace that does not confirm a revoke or Lock kill by the deadline has
 * its machine stopped (docs/system/self-hosted-cloud.md §6.3): the pool on a
 * fake Fly whose machines are real workspace hosts and real agent processes.
 */

const SIGN_IN = signInItemId('claude');
/** An "agent" that says which process it is, then stays. */
const agent = () => [process.execPath, '-e', "require('node:fs').writeFileSync('agent.pid', String(process.pid)); setTimeout(() => {}, 120_000);"];
const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

describe('a kill nobody answers stops the machine', { timeout: 60_000 }, () => {
  let stack: CloudStack | undefined;
  let p: Awaited<ReturnType<typeof startPool>> | undefined;
  afterEach(async () => {
    await p?.close();
    await stack?.close();
    p = undefined;
    stack = undefined;
  });

  async function setup(deadlineMs: number): Promise<CloudClient> {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack, []);
    p = await startPool(stack, { harness: agent });
    p.workspaces.deps.killDeadlineMs = deadlineMs;
    return mac;
  }

  /** A workspace with an agent running in it. */
  async function running(mac: CloudClient, title: string) {
    const made = await createCloudWorkspace(mac, { project: '/a', repo: 'owner/repo', branch: 'main', title, harness: 'claude' });
    const id = made.workspaceId!;
    await until(() => p!.hostFor(id)?.connected === true, 10_000, 'connected');
    expect((await workspaceOp(mac, id, 'send', { chatId: 'c', text: 'go' })).view).toBe('applied');
    const file = join(p!.volumeFor(id)!, 'checkout', 'agent.pid');
    await until(() => existsSync(file) && readFileSync(file, 'utf8') !== '', 10_000, 'agent running');
    const machine = () => stack!.host.machines.byWorkspace(id)!.machineId!;
    return { id, machine, pid: Number(readFileSync(file, 'utf8')), state: async () => (await p!.fly.getMachine(p!.app, machine()))!.state };
  }

  /** The workspace can no longer reach the host, or be reached: its agent runs on. */
  async function partition(id: string, machine: string): Promise<void> {
    p!.hostFor(id)!.opts.target.port = 9;
    stack!.host.router.control(machine)!.close('test');
    await until(() => !stack!.host.router.control(machine), 5000, 'away');
  }

  const audits = (event: string) => stack!.host.store.audit().filter((e) => e.event === event);

  it('Revoke: the one that is away is stopped after the deadline and the result says so; the one that answers is not', async () => {
    const mac = await setup(1_500);
    const here = await running(mac, 'here');
    const away = await running(mac, 'away');
    await partition(away.id, away.machine());

    p!.fly.failNext('stopMachine'); // the platform refuses the first try: it is tried again
    expect((await revokeSecret(mac, SIGN_IN, 1)).state).toBe('revoked-on-host');
    await until(() => !alive(here.pid), 5000, 'the answering workspace killed its agent');
    expect([alive(away.pid), await away.state()]).toEqual([true, 'started']);

    const kills = await revokeKills(mac, SIGN_IN, 1, { pollMs: 100 });
    expect(kills).toEqual({ waiting: 0, stopped: 1 });
    expect(revokeKillsText(kills)).toBe('1 workspace stopped because it didn’t answer.');
    expect([await away.state(), await here.state()]).toEqual(['stopped', 'started']);
    await until(() => !alive(away.pid), 5000, 'its agent ended with the machine');
    expect(audits('unanswered-stop-failed')).toHaveLength(1);
    expect(audits('unanswered-machine-stopped').map((e) => e.data.workspace)).toEqual([away.id]);
    expect(stack!.host.machines.byWorkspace(away.id)!.killOwed).toBeNull();
  });

  it('Revoke: a connected workspace that never runs the kill gets no lease and is stopped; one that confirms keeps its lease', async () => {
    const mac = await setup(1_500);
    const here = await running(mac, 'here');
    const deaf = await running(mac, 'deaf');
    const lease = (id: string) => p!.hostFor(id)!.lastLease!.until;
    vi.spyOn(p!.hostFor(deaf.id)!, 'killLaunches').mockReturnValue(new Promise<void>(() => {}));
    const [hereBefore, deafBefore] = [lease(here.id), lease(deaf.id)];
    const deafHost = p!.hostFor(deaf.id)!;

    await revokeSecret(mac, SIGN_IN, 1);
    await until(() => lease(here.id) > hereBefore, 1_000, 'a lease as soon as it confirms');
    p!.workspaces.renewLeases();
    await new Promise((r) => setTimeout(r, 200));
    expect(stack!.host.router.control(deaf.machine())).toBeTruthy();
    expect([deafHost.lastLease!.until, alive(deaf.pid)]).toEqual([deafBefore, true]);

    expect(await revokeKills(mac, SIGN_IN, 1, { pollMs: 100 })).toEqual({ waiting: 0, stopped: 1 });
    expect([await deaf.state(), await here.state()]).toEqual(['stopped', 'started']);
    await until(() => !alive(deaf.pid), 5000, 'its agent ended with the machine');
    expect(deafHost.lastLease!.until).toBe(deafBefore);
  });

  it('a machine already stopped is not counted', async () => {
    const mac = await setup(300);
    const w = await running(mac, 'idle');
    await p!.pool.stop(w.id, 'idle');
    await revokeSecret(mac, SIGN_IN, 1);
    const kills = await revokeKills(mac, SIGN_IN, 1, { pollMs: 100 });
    expect(kills).toEqual({ waiting: 0, stopped: 0 });
    expect(revokeKillsText(kills)).toBe('');
    expect(audits('unanswered-machine-stopped')).toEqual([]);
  });

  it('Lock: a machine its own stop-all missed is stopped after the deadline', async () => {
    const mac = await setup(1_500);
    const w = await running(mac, 'away');
    const machine = w.machine();
    await partition(w.id, machine);
    p!.fly.failNext('listMachines'); // Lock's stop-all sees no machines
    await lockCloud(mac);
    expect(alive(w.pid)).toBe(true);
    await until(() => !alive(w.pid), 10_000, 'stopped after the deadline');
    expect((await p!.fly.getMachine(p!.app, machine))!.state).toBe('stopped');
  });
});
