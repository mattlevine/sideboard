import { randomBytes } from 'node:crypto';
import { FAKE_SETUP_TOKEN } from '../../mirror/testing/fake-model-server.js';
import { workspaceOp } from '../client/client-flows.js';
import { CloudClient } from '../client/cloud-client.js';
import { openNodeSocket } from '../client/node-socket.js';
import { deploy } from '../cli/deploy.js';
import { toB64url } from '../encoding.js';
import { LABELS } from '../fly/fly-workspaces.js';
import type { MacCloudAgent } from '../mac-agent.js';
import { MacClientStore, readMacCloudState } from '../mac-state.js';
import { STACK_PROTOCOL, WORKSPACE_PATHS } from '../workspace/wire.js';
import { until } from './cloud-stack.js';
import type { CliStack } from './cli-stack.js';

/** The S2 check 37 fixture (cloud-recover*.test.ts): a deployed stack whose host is then lost. */

export const WS_APP = 'matt-workspaces';
const spec = { project: '/a', repo: 'owner/repo', branch: 'main', title: 'Recover me', harness: 'claude' as const };

export async function approveNewHost(stack: CliStack): Promise<MacCloudAgent> {
  await until(() => Boolean(readMacCloudState(stack.dir).execKey), 15_000, 'deploy read the key');
  const agent = stack.agent();
  await agent.start();
  await until(() => agent.status().view.kind === 'approve', 10_000, 'approve view');
  const approved = await agent.approve([]);
  if (!approved.ok) throw new Error(`approve: ${approved.message}`);
  return agent;
}

/**
 * Wait until the agent is connected to a host that stopped restarting (deploy restarts it after the approval, and
 * recovery twice more). The host running now must hold the agent's session: just after a restart, the agent still
 * reports its session with the host that was stopped, and a call made then is refused as not connected.
 */
export async function settle(stack: CliStack, agent: MacCloudAgent): Promise<void> {
  const settled = () => {
    const s = agent.status();
    const now = stack.hosts.at(-1);
    const holdsSession = [...(now?.host.sessions.values() ?? [])].some((row) => row.role !== 'pending' && !row.session.closed);
    return s.online && s.role !== null && !s.hold && now?.pool?.ready === true && holdsSession;
  };
  let hosts = -1;
  while (hosts !== stack.hosts.length) {
    hosts = stack.hosts.length;
    await until(settled, 15_000, 'agent connected to the settled host');
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** A planted workspace machine with this stack's labels (or the labels given), in no inventory. */
export async function plant(stack: CliStack, hostKey: string, labels: Record<string, string> = {}) {
  const workspaceId = labels[LABELS.workspace] ?? `ws_${toB64url(randomBytes(9))}`;
  return stack.fly.createWorkspaceMachine(WS_APP, {
    name: `ws-planted-${randomBytes(3).toString('hex')}`,
    region: 'sjc',
    image: 'ghcr.io/x/sideboard-workspace@sha256:' + 'e'.repeat(64),
    guest: { cpuKind: 'shared', cpus: 2, memoryMb: 4096 },
    volumeId: `vol_planted_${randomBytes(3).toString('hex')}`,
    files: [
      { guestPath: WORKSPACE_PATHS.hostKey, rawValue: `${hostKey}\n` },
      { guestPath: WORKSPACE_PATHS.machineToken, rawValue: 'sbm_planted\n' },
      { guestPath: WORKSPACE_PATHS.workspace, rawValue: JSON.stringify({ workspaceId, project: '/a', repo: '', branch: '', hostAddress: 'x', hostPort: 8791, stackProtocol: STACK_PROTOCOL, harness: 'claude' }) },
    ],
    metadata: { [LABELS.stack]: 'matt', [LABELS.role]: 'workspace', [LABELS.workspace]: workspaceId, [LABELS.op]: 'op-planted', ...labels },
    env: {},
  });
}

/** A stack with one cloud workspace that ran a turn and a stranger machine planted with this stack's labels; then the host is lost. */
export async function lostHost(stack: CliStack, opts: { beforeLoss?: (agent: MacCloudAgent, ids: { workspaceId: string; machineId: string }) => Promise<void> } = {}) {
  const deployed = deploy(stack.deps, { waitForApprovalMs: 20_000, workspaces: true });
  const agent = await approveNewHost(stack);
  if (!(await deployed).approved) throw new Error('deploy not approved');
  await until(() => stack.hosts.at(-1)?.pool?.ready === true, 10_000, 'pool ready');
  await settle(stack, agent);
  // A cloud Claude turn needs the subscription sign-in (§22.8 D4).
  const signedIn = await agent.signIn.addClaude(FAKE_SETUP_TOKEN);
  if (!signedIn.ok) throw new Error(`sign in: ${signedIn.message}`);
  const made = await agent.createWorkspace(spec, { prompt: 'do the work' });
  if (!made.ok) throw new Error(made.reason);
  const workspaceId = made.workspaceId;
  const machineId = stack.hosts.at(-1)!.host.machines.byWorkspace(workspaceId)!.machineId;
  await until(() => stack.wsHosts.get(machineId)?.store.transcript('main').some((l) => l.text.includes('did the work')) ?? false, 15_000, 'the turn ran');
  const oldKey = readMacCloudState(stack.dir).execKey!;
  const oldDevice = readMacCloudState(stack.dir).relay!.deviceId;
  const planted = await plant(stack, oldKey);
  await opts.beforeLoss?.(agent, { workspaceId, machineId });
  if ((readMacCloudState(stack.dir).client.ledgerHead?.seq ?? 0) <= 0) throw new Error('this Mac has no ledger checkpoint');
  agent.stop();
  // An operation queued while the host is down, for the old identity: never transmitted.
  stack.hosts.at(-1)!.stop();
  const client = new CloudClient({ relayUrl: stack.relayUrl, deviceId: oldDevice, credentials: { accountToken: stack.macToken }, store: new MacClientStore(stack.dir), openSocket: openNodeSocket, mode: 'enrolled' });
  const queued = await workspaceOp(client, workspaceId, 'send', { chatId: 'main', text: 'after the loss' }, { timeoutMs: 500 });
  client.close();
  if (queued.view !== 'queued') throw new Error(`queued op: ${queued.view}`);
  return { workspaceId, machineId, plantedId: planted.id, oldKey, oldDevice, queuedOp: queued.opId };
}
