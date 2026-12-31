import type { CloudHarnessId } from '../harnesses.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { codexSignIns } from '../host/codex-sign-in.js';
import { HostWorkspaces, type WorkspaceDeps } from '../host/host-workspaces.js';
import { newMachineToken } from '../host/launch-bearers.js';
import type { RunFolderOps } from '../workspace/run-folder.js';
import type { WorkspaceRow } from '../host/machine-registry.js';
import { DirectSpawner, WorkspaceHost, type HarnessCommand, type AgentSpawner } from '../workspace/workspace-host.js';
import type { HostTarget } from '../workspace/host-link.js';
import type { WorkspaceBoot } from '../workspace/wire.js';
import { hasNoCheckout, STACK_PROTOCOL, type PromptAutomationRef } from '../workspace/wire.js';
import type { CloudStack } from './cloud-stack.js';
import { seedSignIn } from './sign-in.js';
import { testBroker } from './test-broker.js';

/**
 * Workspace machines in one process (docs/system/self-hosted-cloud.md §16,
 * S2's in-process halves): the cloud host's router on loopback with its real
 * identity key, and single-workspace hosts with their own volumes and tokens,
 * spawning the "harness" directly. The Docker e2e runs the same pieces as
 * separate containers with real uids and nftables.
 */

export type TestMachine = {
  workspaceId: string;
  machineId: string;
  token: string;
  dir: string;
  host: WorkspaceHost;
  boot: WorkspaceBoot;
  start(): WorkspaceHost;
  stop(): Promise<void>;
};

/** Writing Codex's sign-in file runs for real, whatever stands in for the agent. */
function withFileWrites(spawner: AgentSpawner): AgentSpawner {
  const real = new DirectSpawner();
  return {
    spawn: (spec) => (spec.argv[0] === '/bin/sh' && spec.argv.at(-1)?.endsWith('/codex') ? real.spawn(spec) : spawner.spawn(spec)),
    killAll: async () => {
      await real.killAll();
      await spawner.killAll();
    },
  };
}

/** `signIn: false`: a host with no sign-in (testing/sign-in.ts). */
export async function startWorkspaces(stack: CloudStack, deps: WorkspaceDeps & { signIn?: boolean } = {}) {
  if (deps.signIn !== false) seedSignIn(stack.host);
  const workspaces = new HostWorkspaces(stack.host, deps);
  // S3's broker contract, played by the test broker (mcp-broker.ts, test-broker.ts).
  const broker = testBroker((event, data) => stack.host.audit(event, data));
  stack.host.mcp = broker;
  if (deps.codex) codexSignIns(stack.host).cli = deps.codex;
  const { port } = await stack.host.router.listen({ port: 0, host: '127.0.0.1' });
  const target: HostTarget = { host: '127.0.0.1', port, pin: stack.host.identity.publicKey };
  const root = mkdtempSync(join(tmpdir(), 'cloud-ws-'));
  const machines: TestMachine[] = [];

  /** A recorder "harness": prints its env and argv as one JSON line, then waits `holdMs` (S2 check 4's spawn interception). */
  const recorder = (holdMs = 0): HarnessCommand => (prompt) => [
    process.execPath,
    '-e',
    `console.log(JSON.stringify({ env: process.env, argv: process.argv.slice(1) })); setTimeout(() => {}, ${holdMs});`,
    prompt,
  ];

  /** `agent` runs the real command for that harness instead of the recorder; `spawner` sees what it would start. */
  async function machine(opts: { project: string; harness?: HarnessCommand; agent?: CloudHarnessId; enabledHarnesses?: ReadonlySet<CloudHarnessId>; autonomy?: 'default' | 'full'; spawner?: AgentSpawner; marker?: 'present' | 'absent' | 'unreadable'; workspaceId?: string; machineId?: string; token?: string; repo?: string; kind?: 'orchestration' | 'automation'; promptAutomation?: PromptAutomationRef; baseEnv?: Record<string, string>; githubTrustDir?: string; onConnections?: (listed: boolean) => void; clone?: boolean; askHoldMs?: number; setupTimeoutMs?: number; /** Under the machine's folder: repositories are cloned from here. */ gitDir?: string; runFolder?: (dir: string) => RunFolderOps }): Promise<TestMachine> {
    const workspaceId = opts.workspaceId ?? `ws_${randomBytes(6).toString('hex')}`;
    const machineId = opts.machineId ?? `m${randomBytes(6).toString('hex')}`;
    const minted = opts.token ? { token: opts.token, tokenHash: (await import('../host/launch-bearers.js')).machineTokenHash(opts.token) } : newMachineToken();
    const row: WorkspaceRow = {
      machineId,
      workspaceId,
      project: opts.project,
      address: null,
      tokenHash: minted.tokenHash,
      repo: opts.repo ?? 'owner/repo',
      branch: 'main',
      title: 'Test workspace',
      volumeId: `vol_${randomBytes(4).toString('hex')}`,
      createdAt: Date.now(),
      createOpId: null,
      state: 'stopped',
      taintMarker: null,
      lastActivity: null,
      ...(opts.agent ? { harness: opts.agent } : {}),
      ...(opts.kind ? { kind: opts.kind } : {}),
      ...(hasNoCheckout(opts.kind) ? { repo: '', branch: '' } : {}),
      ...(opts.promptAutomation ? { promptAutomation: opts.promptAutomation } : {}),
    };
    if (!stack.host.machines.byWorkspace(workspaceId)) stack.host.machines.upsert(row);
    const dir = join(root, workspaceId);
    // An orchestration chat's machine has no checkout (§26.6): only the volume it would be in.
    mkdirSync(hasNoCheckout(opts.kind) ? dir : join(dir, 'checkout'), { recursive: true });
    mkdirSync(join(dir, 'home'), { recursive: true });
    // No repo unless `clone`: these hosts start with an empty checkout and never clone.
    const boot: WorkspaceBoot = { workspaceId, project: opts.project, repo: opts.clone ? (opts.repo ?? '') : '', branch: 'main', hostAddress: '127.0.0.1', hostPort: port, stackProtocol: STACK_PROTOCOL, harness: opts.agent ?? 'command', ...(opts.autonomy ? { autonomy: opts.autonomy } : {}), ...(opts.kind ? { kind: opts.kind } : {}), ...(hasNoCheckout(opts.kind) ? { branch: '' } : {}), ...(opts.promptAutomation ? { promptAutomation: opts.promptAutomation } : {}) };
    const leases: string[] = [];
    const m: TestMachine = {
      workspaceId,
      machineId,
      token: minted.token,
      dir,
      boot,
      host: null as unknown as WorkspaceHost,
      start() {
        m.host = new WorkspaceHost({
          boot,
          target,
          machineToken: minted.token,
          storeDir: join(dir, 'store'),
          checkoutDir: join(dir, 'checkout'),
          spawner: withFileWrites(opts.spawner ?? new DirectSpawner()),
          credsDir: join(dir, 'creds'),
          taintMarker: opts.marker ?? 'present',
          release: 'test',
          ...(opts.agent ? {} : { harness: opts.harness ?? recorder() }),
          ...(opts.enabledHarnesses ? { enabledHarnesses: opts.enabledHarnesses } : {}),
          baseEnv: { PATH: process.env.PATH ?? '', HOME: join(dir, 'home'), ...opts.baseEnv },
          ...(opts.githubTrustDir ? { githubTrustDir: opts.githubTrustDir } : {}),
          ...(opts.onConnections ? { onConnections: opts.onConnections } : {}),
          idleReportMs: 200,
          ...(opts.askHoldMs ? { askHoldMs: opts.askHoldMs } : {}),
          ...(opts.setupTimeoutMs ? { setupTimeoutMs: opts.setupTimeoutMs } : {}),
          ...(opts.gitDir ? { gitBase: `${join(dir, opts.gitDir)}/` } : {}),
          ...(opts.runFolder ? { runFolder: opts.runFolder(dir) } : {}),
          signInsFile: join(dir, 'sign-ins'),
          writeLease: (lease) => {
            leases.push(JSON.stringify(lease));
            writeFileSync(join(dir, 'lease.json'), JSON.stringify(lease));
          },
        });
        m.host.start();
        return m.host;
      },
      stop: () => m.host.stop(),
    };
    machines.push(m);
    return m;
  }

  return {
    broker,
    workspaces,
    target,
    port,
    machine,
    recorder,
    async close() {
      for (const m of machines) await m.host?.stop().catch(() => {});
      workspaces.close();
      await stack.host.router.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
