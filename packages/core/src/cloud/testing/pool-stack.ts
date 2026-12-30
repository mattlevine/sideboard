import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostWorkspaces } from '../host/host-workspaces.js';
import { WorkspacePoolManager, type PoolLimits } from '../host/host-pool.js';
import { workspacesAppName, type WorkspaceMachineSpec } from '../fly/fly-workspaces.js';
import type { AgentSpawner } from '../workspace/agent-spawner.js';
import { DirectSpawner, WorkspaceHost, type HarnessCommand } from '../workspace/workspace-host.js';
import { WORKSPACE_PATHS, type WorkspaceBoot } from '../workspace/wire.js';
import { FakeFly } from './fake-fly.js';
import { seedSignIn } from './sign-in.js';
import type { CloudStack } from './cloud-stack.js';

/**
 * S2b in one process: the cloud host's pool on a fake Fly whose workspace
 * machines are real single-workspace hosts, booted from exactly what the
 * Machines API `files` carried (the pin, the machine token, workspace.json).
 * A volume is a directory kept across stops, as a Fly volume is.
 */
export async function startPool(stack: CloudStack, opts: { limits?: Partial<PoolLimits>; harness?: HarnessCommand; spawner?: AgentSpawner; now?: () => number; boot?: boolean; gitBase?: string; handoffArgv?: string[]; handbackArgv?: string[]; /** With `boot: false`: stands in for a machine's workspace host. */ standIn?: { boot(machine: { id: string }, spec: WorkspaceMachineSpec, port: number): void; stop(machine: { id: string }): void }; /** A restarted host's pool finds the machines its predecessor made. */ fly?: FakeFly } = {}) {
  const app = workspacesAppName('test');
  const root = mkdtempSync(join(tmpdir(), 'cloud-pool-'));
  const hosts = new Map<string, WorkspaceHost>();
  const volumes = new Map<string, string>();
  seedSignIn(stack.host);
  const workspaces = new HostWorkspaces(stack.host);
  const { port } = await stack.host.router.listen({ port: 0, host: '127.0.0.1' });
  const fly = opts.fly ?? new FakeFly({
    now: opts.now,
    bootWorkspace: (_app, machine, spec: WorkspaceMachineSpec) => {
      if (opts.boot === false) return opts.standIn?.boot(machine, spec, port);
      const file = (p: string) => spec.files.find((f) => f.guestPath === p)!.rawValue;
      const parsed = JSON.parse(file(WORKSPACE_PATHS.workspace)) as WorkspaceBoot;
      // Without a local git base there is nothing to clone from: the host starts with an empty checkout.
      const boot = opts.gitBase ? parsed : { ...parsed, repo: '' };
      const volume = join(root, spec.volumeId);
      mkdirSync(join(volume, 'checkout'), { recursive: true });
      volumes.set(machine.id, volume);
      // Root's marker, written before anything starts (§7).
      writeFileSync(join(volume, 'taint'), 'preview');
      const host = new WorkspaceHost({
        boot,
        target: { host: '127.0.0.1', port, pin: file(WORKSPACE_PATHS.hostKey).trim() },
        machineToken: file(WORKSPACE_PATHS.machineToken).trim(),
        storeDir: join(volume, 'store'),
        checkoutDir: join(volume, 'checkout'),
        // Stands in for the creds tmpfs: a Codex turn writes its ChatGPT sign-in there (SL3).
        credsDir: join(volume, 'creds'),
        spawner: opts.spawner ?? new DirectSpawner(),
        taintMarker: 'present',
        release: 'test',
        // With a spawner of the test's own, the real adapter builds the command and reads its output.
        ...(opts.spawner ? {} : {
          harness: opts.harness ?? ((p) => [process.execPath, '-e', `console.log(JSON.stringify({ env: process.env })); setTimeout(() => {}, ${p.includes('hold') ? 120_000 : 0});`]),
        }),
        baseEnv: { PATH: process.env.PATH ?? '', HOME: join(volume, 'home') },
        idleReportMs: 100,
        ...(opts.gitBase ? { gitBase: opts.gitBase } : {}),
        ...(opts.handoffArgv ? { handoffArgv: opts.handoffArgv } : {}),
        ...(opts.handbackArgv ? { handbackArgv: opts.handbackArgv } : {}),
      });
      hosts.set(machine.id, host);
      host.start();
    },
    stopWorkspace: async (_app, machine) => {
      opts.standIn?.stop(machine);
      await hosts.get(machine.id)?.stop();
      hosts.delete(machine.id);
    },
  });
  if (!opts.fly) await fly.createApp({ name: app, org: 'sideboard-stack', network: 'test-cloud' });
  const limits: PoolLimits = { maxRunning: 3, maxMachines: 10, sizes: ['medium', 'large'], maxMachineHours: 300, maxCreatesPerHour: 6, ...opts.limits };
  const pool = new WorkspacePoolManager(
    stack.host,
    workspaces,
    fly,
    { stack: 'test', app, region: 'sjc', image: 'ghcr.io/x/sideboard-workspace@sha256:' + 'a'.repeat(64), size: 'large', volumeGb: 10, idleStopMs: 15 * 60_000, hostAddress: '127.0.0.1', hostPort: port, preview: true },
    limits,
    { readyTimeoutMs: 10_000, startTimeoutS: 5, ...(opts.now ? { now: opts.now } : {}) },
  );
  // As at the host's start: reconcile with Fly before anything is admitted.
  await pool.init();
  return {
    app,
    port,
    fly,
    pool,
    workspaces,
    hosts,
    root,
    /** The directory standing in for a machine's volume. */
    volumeFor: (workspaceId: string) => {
      const row = stack.host.machines.byWorkspace(workspaceId);
      return row?.machineId ? volumes.get(row.machineId) ?? null : null;
    },
    hostFor: (workspaceId: string) => {
      const row = stack.host.machines.byWorkspace(workspaceId);
      return row?.machineId ? hosts.get(row.machineId) ?? null : null;
    },
    async close() {
      pool.close();
      for (const h of hosts.values()) await h.stop().catch(() => {});
      workspaces.close();
      await stack.host.router.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}
