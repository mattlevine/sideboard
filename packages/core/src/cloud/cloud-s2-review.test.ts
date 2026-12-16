import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCloudWorkspace, revokeSecret, workspaceOp } from './client/client-flows.js';
import { machineTokenHash } from './host/launch-bearers.js';
import { WorkspacePoolManager } from './host/host-pool.js';
import { canary, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { startPool } from './testing/pool-stack.js';
import { startWorkspaces } from './testing/workspace-stack.js';
import { WORKSPACE_PATHS } from './workspace/wire.js';

/**
 * Regressions for the S2 review (findings 1–12). Each test fails on the code
 * before its fix.
 */

const key = (project: string, name: string, value: string, confirmed = true) => ({ id: `env:${project}:${name}`, project, name, kind: 'env' as const, version: 1, value, cloudOnly: true, ...(confirmed ? { cloudOnlyConfirmed: true } : {}) });
const spec = (title = 'ws', branch = '') => ({ project: '/a', repo: 'owner/repo', branch, title, harness: 'claude' as const });

describe('S2 review fixes', () => {
  let stack: CloudStack | undefined;
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const c of closers.splice(0)) await c().catch(() => {});
    await stack?.close();
    stack = undefined;
  });

  async function workspaces(items: ReturnType<typeof key>[], deps: Parameters<typeof startWorkspaces>[1] = {}) {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack, items);
    const ws = await startWorkspaces(stack, deps);
    closers.push(() => ws.close());
    return { mac, ws, stack };
  }

  async function pool(items: ReturnType<typeof key>[] = [], opts: Parameters<typeof startPool>[1] = {}) {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack, items);
    const p = await startPool(stack, opts);
    closers.push(() => p.close());
    return { mac, p, stack };
  }

  const recorded = (host: { store: { transcript(c: string): { role: string; text: string }[] } }, chat: string) =>
    host.store.transcript(chat).filter((l) => l.role === 'agent' && l.text.startsWith('{"env"'));

  it('1. a key revoked while a launch awaits the taint metadata never reaches that launch', async () => {
    const revoked = canary();
    let release: (ok: boolean) => void = () => {};
    let waiting = false;
    const { mac, ws, stack } = await workspaces([key('/a', 'A_KEY', revoked)], {
      recordTaintMetadata: () => {
        waiting = true;
        return new Promise<boolean>((r) => (release = r));
      },
    });
    const phone = await addPhone(stack, mac);
    const a = await ws.machine({ project: '/a' });
    a.start();
    await until(() => a.host.connected, 5000, 'connected');
    await workspaceOp(mac, a.workspaceId, 'send', { chatId: 'c', text: 'x' });
    await until(() => waiting, 5000, 'launch waiting on the metadata write');
    expect((await revokeSecret(phone, 'env:/a:A_KEY', 1)).state).toBe('revoked-on-host');
    release(true);
    await until(() => a.host.runningTurns() === 0, 5000, 'turn over');
    expect(JSON.stringify(a.host.store.transcript('c'))).not.toContain(revoked);
    expect(stack.host.store.audit().some((e) => e.event === 'launch-cancelled')).toBe(true);
  });

  it('2. concurrent creates cannot pass max_running: each reserves its slot before calling Fly', async () => {
    const { mac, p } = await pool([], { boot: false, limits: { maxCreatesPerHour: 60 } });
    p.fly.createDelayMs = 150;
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) => createCloudWorkspace(mac, spec(`w${i}`))));
    expect(results.filter((r) => r.view === 'applied').length).toBe(3);
    expect((await p.fly.listMachines(p.app)).length).toBe(3);
  });

  it('3. a pool restart admits nothing until it has reconciled with Fly; then running machines and a budget stop still count', async () => {
    const { mac, p, stack } = await pool([], { boot: false, limits: { maxCreatesPerHour: 60 } });
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push((await createCloudWorkspace(mac, spec(`w${i}`))).workspaceId ?? '');
    // Three were made running; the fourth was refused at max_running. Stop one to have a stopped workspace.
    const made = ids.filter(Boolean);
    expect(made.length).toBe(3);
    await p.pool.stop(made[2]!, 'test');
    p.pool.close();
    // The host restarts: a new pool on the same volume and the same Fly.
    const fresh = new WorkspacePoolManager(stack.host, p.workspaces, p.fly, p.pool.config, { ...p.pool.limits, maxRunning: 2 });
    expect(await fresh.wake(made[2]!)).toBe(false); // not reconciled yet
    await fresh.init();
    expect(fresh.runningIds().size).toBe(2);
    expect(await fresh.wake(made[2]!)).toBe(false); // two run already: max_running 2
    // A budget stop survives the restart while usage is still over the limit (a raised limit lifts it: review blocker 8, cloud-pool.test.ts).
    fresh.limits.maxRunning = 3;
    fresh.limits.maxMachineHours = 0.000001;
    await fresh.meter();
    fresh.close();
    const third = new WorkspacePoolManager(stack.host, p.workspaces, p.fly, p.pool.config, { ...p.pool.limits, maxMachineHours: 0.000001 });
    await third.init();
    expect(await third.wake(made[2]!)).toBe(false);
    third.close();
  });

  it('4. no lease is renewed in hold, or when a machine’s history no longer reaches its durable checkpoint', async () => {
    const { mac, p, stack } = await pool();
    const made = await createCloudWorkspace(mac, spec());
    const machineId = stack.host.machines.byWorkspace(made.workspaceId!)!.machineId;
    // A finished run: its stop is checkpointed in the ledger.
    await p.pool.stop(made.workspaceId!, 'test');
    await p.pool.wake(made.workspaceId!);
    await p.pool.meter();
    expect(p.pool.mayRenewLease(machineId)).toBe(true);
    // Fly now serves only the newest event: the checkpointed stop is gone from the history.
    p.fly.trimEvents(machineId, 1);
    await p.pool.meter();
    expect(p.pool.mayRenewLease(machineId)).toBe(false);
    // And in hold.
    stack.host.hold = true;
    expect(p.pool.mayRenewLease(machineId)).toBe(false);
    stack.host.hold = false;
  });

  it('5. creates with one opId make one machine, and a lost answer plus a lost lookup keeps the token that machine holds', async () => {
    const { mac, p, stack } = await pool([], { boot: false });
    p.fly.createDelayMs = 100;
    const opId = 'EEEEEEEEEEEEEEEEEEEEEE';
    const [x, y] = await Promise.all([createCloudWorkspace(mac, spec('a'), { opId }), createCloudWorkspace(mac, spec('a'), { opId })]);
    expect([x.view, y.view]).toEqual(['applied', 'applied']);
    expect((await p.fly.listMachines(p.app)).filter((m) => m.metadata['sideboard-op'] === opId).length).toBe(1);
    // Fly makes the machine but the answer is lost, and so is the lookup after it.
    p.fly.createDelayMs = 0;
    const op2 = 'FFFFFFFFFFFFFFFFFFFFFF';
    p.fly.createTimesOut = { created: true };
    const original = p.fly.createWorkspaceMachine.bind(p.fly);
    p.fly.createWorkspaceMachine = async (...args) => {
      try {
        return await original(...args);
      } finally {
        p.fly.failNext('listMachines');
      }
    };
    expect((await createCloudWorkspace(mac, spec('b'), { opId: op2 })).view).toBe('queued');
    const retry = await createCloudWorkspace(mac, spec('b'), { opId: op2 });
    expect(retry.view).toBe('applied');
    const machines = (await p.fly.listMachines(p.app)).filter((m) => m.metadata['sideboard-op'] === op2);
    expect(machines.length).toBe(1);
    const token = p.fly.machineConfig(machines[0]!.id)!.files.find((f) => f.guestPath === WORKSPACE_PATHS.machineToken)!.rawValue.trim();
    expect(stack.host.machines.byWorkspace(retry.workspaceId!)!.tokenHash).toBe(machineTokenHash(token));
    expect(p.fly.calls.filter((c) => c.method === 'createWorkspaceVolume').length).toBe(2); // one per workspace, none for the retry
  });

  it('6. create and recovery clone the repo and check out the branch, with the GitHub token only in the clone’s env', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'git-base-'));
    closers.push(async () => rmSync(dir, { recursive: true, force: true }));
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' } });
    execFileSync('mkdir', ['-p', join(dir, 'owner', 'repo.git'), join(dir, 'src')]);
    git(join(dir, 'owner', 'repo.git'), 'init', '--bare', '-q');
    git(join(dir, 'src'), 'init', '-q', '-b', 'main');
    execFileSync('sh', ['-c', `echo main > ${join(dir, 'src', 'README.md')}`]);
    git(join(dir, 'src'), 'add', '.');
    git(join(dir, 'src'), 'commit', '-q', '-m', 'main');
    git(join(dir, 'src'), 'checkout', '-q', '-b', 'feature');
    execFileSync('sh', ['-c', `echo feature > ${join(dir, 'src', 'README.md')}`]);
    git(join(dir, 'src'), 'commit', '-q', '-am', 'feature');
    git(join(dir, 'src'), 'push', '-q', join(dir, 'owner', 'repo.git'), 'main', 'feature');
    const ghToken = canary();
    const { mac, p, stack } = await pool([key('/a', 'GH_TOKEN', ghToken)], { gitBase: `file://${dir}/` });
    const made = await createCloudWorkspace(mac, spec('feat', 'feature'));
    const checkout = () => join(p.volumeFor(made.workspaceId!)!, 'checkout');
    await until(() => {
      try {
        return readFileSync(join(checkout(), 'README.md'), 'utf8').trim() === 'feature';
      } catch {
        return false;
      }
    }, 10_000, 'the feature branch checked out');
    expect(git(checkout(), 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('feature');
    expect(readFileSync(join(checkout(), '.git', 'config'), 'utf8')).not.toContain(ghToken);
    expect(stack.host.store.audit().some((e) => e.event === 'launch-released' && e.data.chat === 'setup' && (e.data.names as string[]).includes('GH_TOKEN'))).toBe(true);
    // Recovery: a new volume and machine, cloned again.
    const first = checkout();
    const fresh = await p.pool.recreate(made.workspaceId!);
    expect(fresh).not.toBeNull();
    const again = join(p.volumeFor(fresh!.workspaceId)!, 'checkout');
    expect(again).not.toBe(first);
    await until(() => {
      try {
        return readFileSync(join(again, 'README.md'), 'utf8').trim() === 'feature';
      } catch {
        return false;
      }
    }, 10_000, 'the recovery clone, of the same pushed branch');
    expect(git(again, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('feature');
  }, 30_000);

  it('7. idle stop does not trust a stale idle report: the workspace confirms nothing runs', async () => {
    const { mac, p } = await pool([], { harness: () => [process.execPath, '-e', 'setTimeout(() => {}, 60000)'] });
    const made = await createCloudWorkspace(mac, spec());
    const host = () => p.hostFor(made.workspaceId!)!;
    await until(() => host()?.connected === true, 5000, 'connected');
    await workspaceOp(mac, made.workspaceId!, 'send', { chatId: 'c', text: 'work' });
    await until(() => host().runningTurns() === 1, 5000, 'running');
    p.pool.config.idleStopMs = 0;
    // A report from before the send arrives late.
    p.workspaces.lastIdle.set(made.workspaceId!, { turns: 0, scripts: 0, terminals: 0, clients: 0, idleSinceMs: 1, at: 1 });
    await p.pool.idleStop();
    expect(p.fly.calls.some((c) => c.method === 'stopMachine')).toBe(false);
    expect(host().runningTurns()).toBe(1);
  });

  it('8. a key S1 pushed as cloud-only without the person’s confirmation stays out of every launch', async () => {
    const legacy = canary();
    const confirmed = canary();
    const { mac, ws } = await workspaces([key('/a', 'LEGACY', legacy, false), key('/a', 'NEW', confirmed, true)]);
    const a = await ws.machine({ project: '/a' });
    a.start();
    await until(() => a.host.connected, 5000, 'connected');
    await workspaceOp(mac, a.workspaceId, 'send', { chatId: 'c', text: 'x' });
    await until(() => recorded(a.host, 'c').length > 0, 5000, 'ran');
    const dump = JSON.stringify(recorded(a.host, 'c'));
    expect(dump).toContain(confirmed);
    expect(dump).not.toContain(legacy);
  });

  it('9. metering appends nothing while nothing changes, and one checkpoint per finished run (one machine, 8 h a day, for a month)', async () => {
    let clock = Date.UTC(2027, 0, 1, 8);
    const { mac, p, stack } = await pool([], { boot: false, now: () => clock });
    p.pool.opts.readyTimeoutMs = 0; // no host boots here; the wake itself is what is metered
    const made = await createCloudWorkspace(mac, spec());
    const usage = () => stack.host.ledger.entries.filter((e) => e.kind === 'usage');
    await p.pool.stop(made.workspaceId!, 'test');
    await p.pool.meter();
    const base = usage().length;
    for (let i = 0; i < 50; i++) await p.pool.meter();
    expect(usage().length).toBe(base);
    for (let day = 0; day < 30; day++) {
      clock = Date.UTC(2027, 0, 1 + day, 9);
      await p.pool.wake(made.workspaceId!);
      for (let h = 0; h < 8; h++) {
        clock += 3_600_000;
        await p.pool.meter(); // a pass every hour while it runs: nothing appended
      }
      await p.pool.stop(made.workspaceId!, 'idle');
      await p.pool.meter();
    }
    const added = usage().slice(base);
    expect(added.length).toBe(30);
    const bytes = added.reduce((a, e) => a + JSON.stringify(e).length, 0);
    // Recorded for the PR: steady-state growth per month for this pattern.
    console.log(`usage ledger growth, one machine 8 h/day for 30 days: ${added.length} entries, ${bytes} bytes`);
    expect(bytes).toBeLessThan(15_000);
  }, 60_000);

  it('12. a Stop that lands before the process exists cancels the turn; nothing is spawned', async () => {
    let release: (ok: boolean) => void = () => {};
    let waiting = false;
    const { mac, ws } = await workspaces([key('/a', 'A_KEY', canary())], {
      recordTaintMetadata: () => {
        waiting = true;
        return new Promise<boolean>((r) => (release = r));
      },
    });
    const a = await ws.machine({ project: '/a' });
    a.start();
    await until(() => a.host.connected, 5000, 'connected');
    await workspaceOp(mac, a.workspaceId, 'send', { chatId: 'c', text: 'x' });
    await until(() => waiting, 5000, 'launch in preparation');
    let spawned = 0;
    const spawner = a.host.opts.spawner;
    const spawn = spawner.spawn.bind(spawner);
    spawner.spawn = (s) => {
      spawned++;
      return spawn(s);
    };
    const turnId = a.host.store.chat('c')!.turns[0]!.turnId;
    expect((await workspaceOp(mac, a.workspaceId, 'stop', { chatId: 'c', turnId })).outcome).toMatchObject({ stopped: turnId });
    release(true);
    await until(() => a.host.runningTurns() === 0, 5000, 'turn over');
    expect(spawned).toBe(0);
    expect(recorded(a.host, 'c')).toEqual([]);
    expect(a.host.store.chat('c')!.turns[0]!.state).toBe('stopped');
  });
});
