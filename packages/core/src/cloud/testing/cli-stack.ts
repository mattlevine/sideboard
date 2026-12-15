import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RelayAccountStore } from '../../relay/accounts.js';
import { startRelayServer, type RelayServerHandle } from '../../relay/server.js';
import { REMOTE_RELAY_PATH } from '../../remote/protocol.js';
import { startCloudHostFromEnv, type CloudServeHandle } from '../host/serve-cloud.js';
import { MacCloudAgent } from '../mac-agent.js';
import { defaultStackConfig, writeStackConfig } from '../stack-config.js';
import type { CloudCliDeps } from '../cli/deploy.js';
import { FakeFly } from './fake-fly.js';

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
  deps: CloudCliDeps;
  agent(relayUrl?: string): MacCloudAgent;
  close(): Promise<void>;
};

export async function startCliStack(opts: { orgs?: string[] } = {}): Promise<CliStack> {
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
  const fly = new FakeFly({
    ...(opts.orgs ? { orgs: opts.orgs } : {}),
    boot: (app, machine, env) => {
      running.get(machine.id)?.stop();
      const data = join(dir, 'fly-volumes', app);
      const handle = startCloudHostFromEnv({ ...env, SIDEBOARD_CLOUD_DATA_DIR: data }, (line) => hostLog.push(line));
      running.set(machine.id, handle);
      hosts.push(handle);
      return data;
    },
    stop: (_app, machine) => {
      running.get(machine.id)?.stop();
      running.delete(machine.id);
    },
  });
  writeStackConfig(defaultStackConfig({ name: 'matt', release: '0.1.392', org: 'sideboard-stack' }), cloudDir);
  const deps: CloudCliDeps = {
    fly,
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
    deps,
    agent(url = relayUrl) {
      const agent = new MacCloudAgent({ relayUrl: url, accountToken: macToken, dir: cloudDir });
      agents.push(agent);
      return agent;
    },
    async close() {
      for (const a of agents) a.stop();
      for (const h of running.values()) h.stop();
      accounts.close();
      await new Promise((r) => setTimeout(r, 20));
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function randomHex(bytes = 16): string {
  return randomBytes(bytes).toString('hex');
}
