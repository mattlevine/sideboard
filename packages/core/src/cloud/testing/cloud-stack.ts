import type { HostFeatures } from '../channel.js';
import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { RelayAccountStore } from '../../relay/accounts.js';
import { enrollRemoteCloudHost } from '../../relay/cloud-http.js';
import { startRelayServer, type RelayServerHandle } from '../../relay/server.js';
import { REMOTE_RELAY_PATH } from '../../remote/protocol.js';
import { bootstrapKeyPair, generateOwnerSecret } from '../keys.js';
import { CloudClient, type CloudClientOptions, type WebSocketLike } from '../client/cloud-client.js';
import { MemoryClientStore, type CloudClientStore } from '../client/client-state.js';
import { CloudHost, type CrashPoint } from '../host/cloud-host.js';
import { CloudHostStore, IDENTITY_PUB } from '../host/host-store.js';

/**
 * A whole S1 stack in one process for the security checks
 * (docs/system/self-hosted-cloud.md §16): a real relay (accounts on), a real
 * cloud host on a temp volume, and clients over real WebSockets. Fly exec is
 * stood in for by reading `identity.pub` from the host's volume, which is
 * what `deploy` runs through exec. Canary secrets only.
 */

export function canary(): string {
  return `SBX_CANARY_${randomBytes(12).toString('hex')}`;
}

export function openWs(url: string): WebSocketLike {
  return new WebSocket(url) as unknown as WebSocketLike;
}

export async function until(check: () => boolean, timeoutMs = 5000, label = 'condition'): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export type CloudStack = {
  dir: string;
  /** Everything the relay logged, for canary searches. */
  relayLog: string[];
  dataDir: string;
  relay: RelayServerHandle;
  relayUrl: string;
  origin: string;
  accountsPath: string;
  accounts: RelayAccountStore;
  macToken: string;
  phoneSession: string;
  deviceId: string;
  ownerSecret: string;
  vaultKey: Buffer;
  host: CloudHost;
  /** What `deploy` reads through Fly exec. */
  execKey(): string;
  startHost(opts?: { ownerSecret?: string | null; crashAt?: CrashPoint; relayUrl?: string; onCrash?: () => void; journalPageMs?: number; now?: () => number; features?: HostFeatures | null; mcpAskMs?: number; connector?: import('../host/connector.js').CloudConnectorOptions; github?: import('../github/proxy.js').GithubProxyOptions; connections?: import('../host/connection-inject.js').ConnectionOptions; auditLimits?: import('../host/audit-store.js').AuditLimits; pushTimes?: import('../host/host-push.js').PushTimes | Partial<import('../host/host-push.js').PushTimes>; lead?: Pick<import('../host/host-options.js').CloudHostOptions, 'leadTakeover' | 'leadTimes' | 'leadTickMs' | 'automations' | 'onRunEnded'>; /** `[]` plays a host from before cloud automations. Unset: what a release lists. */ lists?: readonly string[] }): Promise<CloudHost>;
  stopHost(): void;
  snapshot(): string;
  restore(snapshotDir: string): void;
  client(opts: Partial<CloudClientOptions> & { store?: CloudClientStore; via?: string }): CloudClient;
  close(): Promise<void>;
};

export async function startCloudStack(opts: { relayUrlFor?: (relayUrl: string) => string; edge?: import('../../relay/edge-http.js').RelayEdgeConfig; fetchImpl?: typeof fetch; cloudDeadman?: { sweepMs?: number; graceMs?: number } } = {}): Promise<CloudStack> {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-stack-'));
  const accountsPath = join(dir, 'relay', 'accounts.sqlite');
  const relayLog: string[] = [];
  const relay = await startRelayServer({ skipSocketMode: true, port: 0, host: '127.0.0.1', accountsPath, onLog: (line) => relayLog.push(line), ...(opts.edge ? { edge: opts.edge } : {}), ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}), ...(opts.cloudDeadman ? { cloudDeadman: opts.cloudDeadman } : {}) });
  const origin = `http://127.0.0.1:${relay.port}`;
  const relayUrl = `ws://127.0.0.1:${relay.port}${REMOTE_RELAY_PATH}`;
  const accounts = new RelayAccountStore(accountsPath);
  const macToken = accounts.signIn({ issuer: 'https://github.com', subject: '42', email: 'owner@example.com', emailVerified: true }).credential;
  // A phone paired with one of the account's Macs (its relay session token).
  accounts.authorizeHost({ accountToken: macToken, deviceId: 'mac-owner', deviceLabel: 'Owner Mac', hostSecret: 'mac-secret' });
  const phoneSession = randomBytes(24).toString('hex');
  accounts.savePhoneSession('mac-owner', phoneSession);
  const ownerSecret = generateOwnerSecret();
  const enrollment = await enrollRemoteCloudHost({ accountToken: macToken, origin, label: 'My cloud', bootstrapKey: bootstrapKeyPair(ownerSecret).publicKey });
  const dataDir = join(dir, 'host-data');
  const vaultKey = randomBytes(32);

  const clients: CloudClient[] = [];
  const stack: CloudStack = {
    dir,
    relayLog,
    dataDir,
    relay,
    relayUrl,
    origin,
    accountsPath,
    accounts,
    macToken,
    phoneSession,
    deviceId: enrollment.deviceId,
    ownerSecret,
    vaultKey,
    host: null as unknown as CloudHost,
    execKey: () => readFileSync(join(dataDir, IDENTITY_PUB), 'utf8').trim(),
    async startHost(o = {}) {
      stack.stopHost();
      const ownerSecret = o.ownerSecret === null ? undefined : (o.ownerSecret ?? stack.ownerSecret);
      const host = new CloudHost({
        store: new CloudHostStore(dataDir, vaultKey, o.auditLimits ? { auditLimits: o.auditLimits } : {}),
        relayUrl: o.relayUrl ?? (opts.relayUrlFor ? opts.relayUrlFor(relayUrl) : relayUrl),
        deviceId: enrollment.deviceId,
        enrollToken: enrollment.enrollToken,
        ...(ownerSecret ? { ownerSecret } : {}),
        ...(o.crashAt ? { crashAt: o.crashAt } : {}),
        ...(o.journalPageMs !== undefined ? { journalPageMs: o.journalPageMs } : {}),
        ...(o.now ? { now: o.now } : {}),
        ...(o.features !== undefined ? { features: o.features } : {}),
        ...(o.mcpAskMs !== undefined ? { mcpAskMs: o.mcpAskMs } : {}),
        ...(o.connector ? { connector: o.connector } : {}),
        ...(o.github ? { github: o.github } : {}),
        ...(o.connections ? { connections: o.connections } : {}),
        ...(o.pushTimes ? { pushTimes: o.pushTimes } : {}),
        ...o.lead,
        ...(o.lists ? { lists: o.lists } : {}),
        exit: () => {
          host.stop();
          o.onCrash?.();
        },
      });
      stack.host = host;
      host.start();
      return host;
    },
    stopHost() {
      stack.host?.stop();
    },
    snapshot() {
      const to = join(dir, `snap-${Date.now()}-${randomBytes(3).toString('hex')}`);
      cpSync(dataDir, to, { recursive: true });
      return to;
    },
    restore(snapshotDir) {
      stack.stopHost();
      rmSync(dataDir, { recursive: true, force: true });
      cpSync(snapshotDir, dataDir, { recursive: true });
    },
    client(o) {
      const created = new CloudClient({
        relayUrl: o.via ?? relayUrl,
        deviceId: enrollment.deviceId,
        credentials: o.credentials ?? { accountToken: macToken },
        store: o.store ?? new MemoryClientStore(),
        openSocket: openWs,
        mode: o.mode ?? 'enrolled',
        ...(o.ownerSecret ? { ownerSecret: o.ownerSecret } : {}),
        ...(o.execKey ? { execKey: o.execKey } : {}),
        ...(o.onEvent ? { onEvent: o.onEvent } : {}),
        ...(o.autoResume ? { autoResume: true } : {}),
        ...(o.now ? { now: o.now } : {}),
        ...(o.caps !== undefined ? { caps: o.caps } : {}),
        ...(o.secrets ? { secrets: o.secrets } : {}),
      });
      clients.push(created);
      return created;
    },
    async close() {
      for (const c of clients) c.close();
      stack.stopHost();
      await new Promise((r) => setTimeout(r, 20));
      accounts.close();
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  await stack.startHost();
  await until(() => stack.host.relayMerged, 5000, 'host registered and merged');
  return stack;
}
