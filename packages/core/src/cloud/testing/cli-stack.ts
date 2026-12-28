import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, connect, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RelayAccountStore } from '../../relay/accounts.js';
import { startRelayServer, type RelayServerHandle } from '../../relay/server.js';
import { REMOTE_RELAY_PATH } from '../../remote/protocol.js';
import { startCloudHostFromEnv, type CloudServeHandle } from '../host/serve-cloud.js';
import { openNodeSocket } from '../client/node-socket.js';
import type { WebSocketLike } from '../client/cloud-client.js';
import { MacCloudAgent } from '../mac-agent.js';
import { defaultStackConfig, writeStackConfig } from '../stack-config.js';
import type { CloudCliDeps } from '../cli/deploy.js';
import { FakeFly } from './fake-fly.js';
import type { WorkspaceMachineSpec } from '../fly/fly-workspaces.js';
import { DirectSpawner, WorkspaceHost } from '../workspace/workspace-host.js';
import { WORKSPACE_PATHS, type WorkspaceBoot } from '../workspace/wire.js';
import type { FlyTokenRow, FlyTokens, WireguardPeer } from '../cli/workspaces.js';

/** flyctl's tokens and WireGuard list, in memory: what each token may do is checked by the fake Fly's callers. */
export class FakeTokens implements FlyTokens {
  readonly rows: (FlyTokenRow & { token: string; app: string; revoked: boolean })[] = [];
  peers: WireguardPeer[] = [];
  constructor(private readonly now: () => number) {}
  async createDeployToken(app: string, expiry: string, name: string): Promise<string> {
    const token = `FlyV1 fm2_${randomBytes(24).toString('base64url')}`;
    const hours = Number(/^(\d+)h$/.exec(expiry)?.[1] ?? 175200);
    this.rows.push({ id: randomBytes(6).toString('hex'), name, app, token, revoked: false, expiresAt: this.now() + hours * 3_600_000 });
    return token;
  }
  async listTokens(app: string): Promise<FlyTokenRow[]> {
    return this.rows.filter((r) => r.app === app && !r.revoked).map(({ id, name, expiresAt }) => ({ id, name, expiresAt }));
  }
  async revokeToken(id: string): Promise<void> {
    const row = this.rows.find((r) => r.id === id);
    if (row) row.revoked = true;
  }
  async listWireguard(): Promise<WireguardPeer[]> {
    return [...this.peers];
  }
  /** Fly's answer to a call made with this token: 401 once revoked or expired, and only its own app. */
  allows(token: string, app: string): boolean {
    const row = this.rows.find((r) => r.token === token);
    return Boolean(row && !row.revoked && (row.expiresAt ?? 0) > this.now() && row.app === app);
  }
}

/**
 * The S1c harness: a real relay, the CLI's commands against a fake Fly whose
 * machines are real in-process cloud hosts (booted with the machine's env plus
 * the app's secrets, as Fly injects them), and the desktop's client role
 * approving from the same `~/.sideboard/cloud` directory. No real Fly account.
 */

export const TEST_IMAGE = `ghcr.io/example/sideboard-cloud-host@sha256:${'ab'.repeat(32)}`;

export type CliStack = {
  dir: string;
  relay: RelayServerHandle;
  relayUrl: string;
  origin: string;
  macToken: string;
  fly: FakeFly;
  out: string[];
  hostLog: string[];
  hosts: CloudServeHandle[];
  poolTokens: string[];
  tokens: FakeTokens;
  deps: CloudCliDeps;
  /** S2d: the real workspace hosts behind workspace machines, by machine id (with `workspaceHosts`). */
  wsHosts: Map<string, WorkspaceHost>;
  agent(relayUrl?: string): MacCloudAgent;
  close(): Promise<void>;
};

/**
 * S2d: workspace machines run real single-workspace hosts, which reach the
 * current cloud host's router through a local forwarder (the router listens
 * on a new port each boot; on Fly it is always `<stack>-host.internal:8791`).
 */
function routerForwarder(hostLog: string[]): Promise<{ server: Server; port: number }> {
  const server = createServer((sock) => {
    const port = Number([...hostLog].reverse().map((l) => /workspace router on :(\d+)/.exec(l)?.[1]).find(Boolean) ?? 0);
    const up = connect(port, '127.0.0.1');
    sock.pipe(up).pipe(sock);
    sock.on('error', () => up.destroy());
    up.on('error', () => sock.destroy());
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as { port: number }).port })));
}

export async function startCliStack(opts: { orgs?: string[]; workspaceHosts?: boolean } = {}): Promise<CliStack> {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-cli-'));
  const accountsPath = join(dir, 'relay', 'accounts.sqlite');
  const relay = await startRelayServer({ skipSocketMode: true, port: 0, host: '127.0.0.1', accountsPath, onLog: () => {} });
  const origin = `http://127.0.0.1:${relay.port}`;
  const relayUrl = `ws://127.0.0.1:${relay.port}${REMOTE_RELAY_PATH}`;
  const accounts = new RelayAccountStore(accountsPath);
  const macToken = accounts.signIn({ issuer: 'https://github.com', subject: '7', email: 'o@example.com', emailVerified: true }).credential;
  const cloudDir = join(dir, 'mac-cloud');
  const hostLog: string[] = [];
  const out: string[] = [];
  const hosts: CloudServeHandle[] = [];
  const running = new Map<string, CloudServeHandle>();
  const agents: MacCloudAgent[] = [];
  const sockets = new Set<WebSocketLike>();
  let closing = false;
  /** Every workspaces-app token a host was started with (S2b). */
  const poolTokens: string[] = [];
  const wsHosts = new Map<string, WorkspaceHost>();
  const forwarder = opts.workspaceHosts ? await routerForwarder(hostLog) : null;
  const fly = new FakeFly({
    ...(opts.orgs ? { orgs: opts.orgs } : {}),
    boot: (app, machine, env) => {
      running.get(machine.id)?.stop();
      const data = join(dir, 'fly-volumes', app);
      const handle = startCloudHostFromEnv({ ...env, SIDEBOARD_CLOUD_DATA_DIR: data }, (line) => hostLog.push(line), {
        flyFor: (token) => {
          poolTokens.push(token);
          return fly;
        },
        router: { port: 0, host: '127.0.0.1' },
      });
      running.set(machine.id, handle);
      hosts.push(handle);
      return data;
    },
    stop: (_app, machine) => {
      running.get(machine.id)?.stop();
      running.delete(machine.id);
    },
    bootWorkspace: (_app, machine, spec: WorkspaceMachineSpec) => {
      if (!forwarder) return;
      const file = (p: string) => spec.files.find((f) => f.guestPath === p)!.rawValue;
      const volume = join(dir, 'ws-volumes', spec.volumeId);
      mkdirSync(join(volume, 'checkout'), { recursive: true });
      writeFileSync(join(volume, 'taint'), 'preview');
      const host = new WorkspaceHost({
        boot: { ...(JSON.parse(file(WORKSPACE_PATHS.workspace)) as WorkspaceBoot), repo: '' },
        target: { host: '127.0.0.1', port: forwarder.port, pin: file(WORKSPACE_PATHS.hostKey).trim() },
        machineToken: file(WORKSPACE_PATHS.machineToken).trim(),
        storeDir: join(volume, 'store'),
        checkoutDir: join(volume, 'checkout'),
        spawner: new DirectSpawner(),
        taintMarker: 'present',
        release: 'test',
        harness: () => [process.execPath, '-e', 'console.log("did the work")'],
        baseEnv: { PATH: process.env.PATH ?? '' },
        idleReportMs: 100,
      });
      wsHosts.set(machine.id, host);
      host.start();
    },
    stopWorkspace: async (_app, machine) => {
      await wsHosts.get(machine.id)?.stop();
      wsHosts.delete(machine.id);
    },
  });
  // Deleting an app deletes its volumes: a host app made again starts with a new identity.
  const deleteApp = fly.deleteApp.bind(fly);
  fly.deleteApp = async (name: string) => {
    await deleteApp(name);
    rmSync(join(dir, 'fly-volumes', name), { recursive: true, force: true });
  };
  writeStackConfig(defaultStackConfig({ name: 'matt', release: '0.1.392', org: 'sideboard-stack', provider: 'machines' }), cloudDir);
  const tokens = new FakeTokens(() => Date.now());
  const deps: CloudCliDeps = {
    fly,
    tokens,
    resolveWorkspaceImage: async () => `ghcr.io/example/sideboard-workspace@sha256:${'cd'.repeat(32)}`,
    relay: { origin, relayUrl, accountToken: macToken },
    resolveImage: async () => TEST_IMAGE,
    dir: cloudDir,
    out: (line) => out.push(line),
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 50))),
  };
  return {
    dir: cloudDir,
    relay,
    relayUrl,
    origin,
    macToken,
    fly,
    out,
    hostLog,
    hosts,
    poolTokens,
    tokens,
    deps,
    wsHosts,
    agent(url = relayUrl) {
      const openSocket = (to: string) => {
        const socket = openNodeSocket(to);
        sockets.add(socket);
        if (closing) socket.close();
        return socket;
      };
      const agent = new MacCloudAgent({ relayUrl: url, accountToken: macToken, dir: cloudDir, openSocket });
      agents.push(agent);
      return agent;
    },
    async close() {
      for (const a of agents) a.stop();
      for (const h of running.values()) h.stop();
      for (const h of wsHosts.values()) await h.stop().catch(() => {});
      forwarder?.server.close();
      accounts.close();
      await new Promise((r) => setTimeout(r, 20));
      // A reconnect already under way can dial again after `stop()`: left open, it holds the relay's close for good.
      closing = true;
      for (const socket of sockets) socket.close();
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function randomHex(bytes = 16): string {
  return randomBytes(bytes).toString('hex');
}
