import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { RelayAccountStore } from '../../relay/accounts.js';
import { enrollRemoteCloudHost, forgetRemoteCloudHost, listRemoteCloudHosts } from '../../relay/cloud-http.js';
import { startRelayServer, type RelayServerHandle } from '../../relay/server.js';
import { approveCloudHost, lockCloud, pushSecrets, resumeSession, revokeSecret } from '../client/client-flows.js';
import { lockResultText, MemoryClientStore } from '../client/client-state.js';
import { CloudClient } from '../client/cloud-client.js';
import { bootstrapKeyPair, generateOwnerSecret } from '../keys.js';
import { addClient } from '../client/client-flows.js';
import { canary, openWs, until } from '../testing/cloud-stack.js';

/**
 * The S1 local Docker e2e (docs/system/self-hosted-cloud.md §16, S1b): the
 * cloud host image runs as a Linux container on its own Docker network with no
 * published port. The relay runs on the test machine (it is not part of the
 * stack). `docker exec … cat /data/identity.pub` stands in for Fly exec, and
 * `docker kill -s STOP` freezes the host for real.
 *
 *   CLOUD_SEC_E2E=1 CLOUD_SEC_IMAGE=sideboard-cloud-host:dev \
 *     pnpm --filter @sideboard-ai/core exec vitest run src/cloud/e2e/docker-e2e.test.ts
 *
 * Results (timings, memory) go to .context/cloud-sec/e2e-results.json.
 */

const RUN = process.env.CLOUD_SEC_E2E === '1';
const IMAGE = process.env.CLOUD_SEC_IMAGE || 'sideboard-cloud-host:dev';
const ROOT = join(import.meta.dirname, '..', '..', '..', '..', '..');
const results: Record<string, unknown> = {};

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function asRoot(volume: string, script: string, extra: string[] = []): string {
  return docker('run', '--rm', '--user', 'root', '--entrypoint', 'sh', '-v', `${volume}:/data`, ...extra, IMAGE, '-c', script);
}

function grepTree(dir: string, needle: string): string[] {
  const hits: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) hits.push(...grepTree(path, needle));
    else if (readFileSync(path).includes(needle)) hits.push(path);
  }
  return hits;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Stack = {
  name: string;
  volume: string;
  deviceId: string;
  ownerSecret: string;
  start(): void;
  execKey(): string;
  audit(): { event: string; data: Record<string, unknown> }[];
  client(opts: { mode?: 'owner' | 'enrolled'; store?: MemoryClientStore; phone?: boolean; via?: string; ownerSecret?: string; execKey?: string }): CloudClient;
};

describe.skipIf(!RUN)('S1 Docker e2e: the cloud host as a Linux container', () => {
  const id = randomBytes(4).toString('hex');
  const network = `cloudsec-${id}`;
  const dir = mkdtempSync(join(tmpdir(), 'cloud-e2e-'));
  const accountsPath = join(dir, 'relay', 'accounts.sqlite');
  const containers: string[] = [];
  const volumes: string[] = [];
  const clients: CloudClient[] = [];
  let relay: RelayServerHandle;
  let accounts: RelayAccountStore;
  let macToken = '';
  let phoneSession = '';
  let origin = '';
  let relayUrl = '';
  let mitm: ChildProcess | null = null;

  afterAll(async () => {
    for (const c of clients) c.close();
    mitm?.kill('SIGTERM');
    mkdirSync(join(ROOT, '.context', 'cloud-sec'), { recursive: true });
    for (const c of containers) {
      try {
        const logs = execFileSync('sh', ['-c', `docker logs ${c} 2>&1`], { encoding: 'utf8' });
        writeFileSync(join(ROOT, '.context', 'cloud-sec', `${c}.log`), logs);
      } catch {
        // gone
      }
      try {
        docker('rm', '-f', c);
      } catch {
        // gone
      }
    }
    for (const v of volumes) {
      try {
        docker('volume', 'rm', '-f', v);
      } catch {
        // gone
      }
    }
    try {
      docker('network', 'rm', network);
    } catch {
      // gone
    }
    accounts?.close();
    await relay?.close();
    mkdirSync(join(ROOT, '.context', 'cloud-sec'), { recursive: true });
    writeFileSync(join(ROOT, '.context', 'cloud-sec', 'e2e-results.json'), `${JSON.stringify(results, null, 2)}\n`);
    rmSync(dir, { recursive: true, force: true });
  });

  async function newStack(label: string): Promise<Stack> {
    const ownerSecret = generateOwnerSecret();
    const enrollment = await enrollRemoteCloudHost({ accountToken: macToken, origin, label, bootstrapKey: bootstrapKeyPair(ownerSecret).publicKey });
    const name = `cloudsec-${label}-${id}`;
    const volume = `${name}-data`;
    docker('volume', 'create', volume);
    volumes.push(volume);
    const vaultKey = randomBytes(32).toString('hex');
    const hostRelay = relayUrl.replace('127.0.0.1', 'host.docker.internal');
    const stack: Stack = {
      name,
      volume,
      deviceId: enrollment.deviceId,
      ownerSecret,
      start() {
        docker(
          'run', '-d', '--name', name, '--network', network,
          '--add-host', 'host.docker.internal:host-gateway',
          '-v', `${volume}:/data`,
          '-e', `SIDEBOARD_CLOUD_VAULT_KEY=${vaultKey}`,
          '-e', `SIDEBOARD_CLOUD_RELAY_URL=${hostRelay}`,
          '-e', `SIDEBOARD_CLOUD_DEVICE_ID=${enrollment.deviceId}`,
          '-e', `SIDEBOARD_CLOUD_ENROLL_TOKEN=${enrollment.enrollToken}`,
          '-e', `SIDEBOARD_CLOUD_OWNER_SECRET=${ownerSecret}`,
          '-e', `SIDEBOARD_CLOUD_LABEL=${label}`,
          IMAGE,
        );
        if (!containers.includes(name)) containers.push(name);
      },
      execKey: () => docker('exec', name, 'cat', '/data/identity.pub'),
      audit: () =>
        docker('exec', name, 'cat', '/data/audit.jsonl')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { event: string; data: Record<string, unknown> }),
      client(o) {
        const c = new CloudClient({
          relayUrl: o.via ?? relayUrl,
          deviceId: enrollment.deviceId,
          credentials: o.phone ? { sessionTokens: [phoneSession] } : { accountToken: macToken },
          store: o.store ?? new MemoryClientStore(),
          openSocket: openWs,
          mode: o.mode ?? 'enrolled',
          ...(o.ownerSecret ? { ownerSecret: o.ownerSecret } : {}),
          ...(o.execKey ? { execKey: o.execKey } : {}),
        });
        clients.push(c);
        return c;
      },
    };
    stack.start();
    await until(() => {
      try {
        return stack.execKey().length === 43;
      } catch {
        return false;
      }
    }, 30_000, 'identity.pub on the volume');
    await waitOnline(stack.deviceId);
    return stack;
  }

  async function waitOnline(deviceId: string): Promise<void> {
    const start = Date.now();
    for (;;) {
      const rows = await listRemoteCloudHosts({ accountToken: macToken, origin });
      if (rows.some((r) => r.deviceId === deviceId && r.online)) return;
      if (Date.now() - start > 30_000) throw new Error('cloud host never came online');
      await sleep(200);
    }
  }

  async function approve(stack: Stack, items: Parameters<typeof pushSecrets>[1]) {
    const mac = stack.client({ mode: 'owner', ownerSecret: stack.ownerSecret, execKey: stack.execKey() });
    await mac.connect();
    await mac.openSession();
    const result = await approveCloudHost(mac, { ownerSecret: stack.ownerSecret, items, onCommitted: () => {} });
    expect(result.ok).toBe(true);
    return mac;
  }

  async function phoneFor(stack: Stack, mac: CloudClient): Promise<CloudClient> {
    const phone = stack.client({ phone: true, store: new MemoryClientStore({ pinnedHostKey: stack.execKey(), bootstrapKey: mac.state.bootstrapKey }) });
    await addClient(mac, phone.device.publicKey, 'Phone');
    await resumeSession(phone);
    return phone;
  }

  it(
    'runs the S1 checks against the container (check 1, docker) (check 4, docker) (check 9, local half) (check 10, docker) (check 11, docker) (check 19, host half) (check 20, docker) (check 23, docker)',
    async () => {
      const bindHost = process.platform === 'linux' ? '0.0.0.0' : '127.0.0.1';
      relay = await startRelayServer({ skipSocketMode: true, port: 0, host: bindHost, accountsPath, onLog: () => {} });
      origin = `http://127.0.0.1:${relay.port}`;
      relayUrl = `ws://127.0.0.1:${relay.port}/remote`;
      accounts = new RelayAccountStore(accountsPath);
      macToken = accounts.signIn({ issuer: 'https://github.com', subject: 'e2e', email: 'e2e@example.com', emailVerified: true }).credential;
      accounts.authorizeHost({ accountToken: macToken, deviceId: 'mac-e2e', deviceLabel: 'Mac', hostSecret: 'x' });
      phoneSession = randomBytes(24).toString('hex');
      accounts.savePhoneSession('mac-e2e', phoneSession);
      docker('network', 'create', network);

      const a = await newStack('a');
      const preApproval = `${a.volume}-snap`;
      docker('volume', 'create', preApproval);
      volumes.push(preApproval);

      // Check 9: no published port, no listening socket, nothing open to a neighbour on the network.
      const inspect = JSON.parse(docker('inspect', a.name))[0];
      expect(inspect.HostConfig.PortBindings ?? {}).toEqual({});
      expect(Object.keys(inspect.NetworkSettings.Ports ?? {})).toEqual([]);
      // LISTEN sockets in the container's network namespace, with their owner uid. The cloud
      // host runs as uid 10001; Docker's embedded DNS (127.0.0.11, uid 0) is Docker's, not ours.
      const listeners = docker('exec', a.name, 'sh', '-c', "cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk '$4 == \"0A\" { print $2, $8 }'")
        .split('\n')
        .filter(Boolean)
        .map((line) => ({ local: line.split(' ')[0]!, uid: Number(line.split(' ')[1]) }));
      expect(listeners.filter((l) => l.uid !== 0)).toEqual([]);
      expect(listeners.every((l) => l.local.startsWith('0B00007F:'))).toBe(true);
      const ip = inspect.NetworkSettings.Networks[network].IPAddress as string;
      const scan = docker(
        'run', '--rm', '--network', network, '--entrypoint', 'node', IMAGE, '-e',
        `const net=require('net');const ip=process.argv[1];let open=[];let next=1;const N=65535;
         function one(){if(next>N)return Promise.resolve();const p=next++;return new Promise(r=>{const s=net.connect({host:ip,port:p});s.setTimeout(400);
         const done=(o)=>{if(o)open.push(p);s.destroy();r();};s.on('connect',()=>done(true));s.on('error',()=>done(false));s.on('timeout',()=>done(false));}).then(one);}
         Promise.all(Array.from({length:400},one)).then(()=>console.log(JSON.stringify(open)));`,
        ip,
      );
      expect(JSON.parse(scan)).toEqual([]);
      results.check9 = { publishedPorts: 0, cloudHostListeningSockets: 0, dockerDnsListeners: listeners.length, openPortsFromNeighbour: JSON.parse(scan) };

      // Snapshot the volume before approval (for check 19).
      docker('stop', a.name);
      asRoot(a.volume, 'cp -a /data/. /snap/', ['-v', `${preApproval}:/snap`]);
      docker('start', a.name);
      await waitOnline(a.deviceId);

      // Check 1 (and 8): a separate MITM process substitutes the key; Approve is refused.
      const bundle = execFileSync(process.execPath, ['-e', "import('./scripts/cloud-sec/mitm-relay.mjs').then(m=>console.log(m.bundleMitm()))"], { cwd: ROOT, encoding: 'utf8' })
        .trim()
        .split('\n')
        .pop()!;
      const mitmOut = join(dir, 'mitm');
      mkdirSync(mitmOut, { recursive: true });
      mitm = spawn(process.execPath, [bundle, '--upstream', relayUrl, '--impersonate', '--out', mitmOut], { cwd: join(ROOT, 'packages', 'core') });
      const mitmUrl = await new Promise<string>((resolve) => mitm!.stdout!.once('data', (d) => resolve(JSON.parse(String(d)).url)));
      const secret1 = canary();
      const fooled = a.client({ via: mitmUrl, mode: 'owner', ownerSecret: a.ownerSecret, execKey: a.execKey() });
      await fooled.connect();
      await expect(fooled.openSession()).rejects.toThrow('host key mismatch');
      await expect(approveCloudHost(fooled, { ownerSecret: a.ownerSecret, items: [{ id: 'x', project: '', name: 'X', kind: 'env', version: 1, value: secret1, cloudOnly: true }], onCommitted: () => {} })).rejects.toThrow();
      mitm.kill('SIGUSR2');
      await until(() => {
        try {
          return statSync(join(mitmOut, 'heap.heapsnapshot')).size > 0;
        } catch {
          return false;
        }
      }, 20_000, 'MITM heap snapshot');
      await sleep(500);
      for (const needle of [secret1, a.ownerSecret]) expect(grepTree(mitmOut, needle)).toEqual([]);
      results.check1 = { approveRefused: true, mitmCaptureAndHeapCanaryHits: 0 };

      // Approve for real and push a canary. Check 4.
      const secret = canary();
      const mac = await approve(a, [
        { id: 'env:/repo:ANTHROPIC_API_KEY', project: '/repo', name: 'ANTHROPIC_API_KEY', kind: 'env', version: 1, value: secret, cloudOnly: true },
        { id: 'env:/repo:OPENAI_API_KEY', project: '/repo', name: 'OPENAI_API_KEY', kind: 'env', version: 1, value: canary(), cloudOnly: true },
      ]);
      const volumeHits = asRoot(a.volume, `grep -rl ${secret} /data || true`);
      expect(volumeHits).toBe('');
      expect(docker('logs', a.name)).not.toContain(secret);
      expect(grepTree(join(dir, 'relay'), secret)).toEqual([]);
      expect(JSON.stringify(mac.state)).not.toContain(secret);
      results.check4 = { volumePlaintextHits: 0, hostLogHits: 0, relayDbHits: 0, macStateHits: 0 };
      results.memory = docker('stats', '--no-stream', '--format', '{{.MemUsage}}', a.name);

      // Check 23: revoke states with a real SIGSTOP.
      const phone = await phoneFor(a, mac);
      docker('kill', '-s', 'STOP', a.name);
      const frozen = await revokeSecret(phone, 'env:/repo:ANTHROPIC_API_KEY', 1, { hostTimeoutMs: 1500 });
      expect(frozen.state).toBe('recorded-on-relay');
      docker('kill', '-s', 'CONT', a.name);
      await phone.sync();
      const { revokeState } = await import('../client/client-state.js');
      expect(revokeState(phone.state, frozen.entry.id)).toBe('revoked-on-host');
      results.check23 = { frozen: 'recorded-on-relay', thawed: 'revoked-on-host' };

      // Check 20: a restart holds until a client attests.
      docker('restart', a.name);
      await waitOnline(a.deviceId);
      await sleep(1500);
      const sinceBoot = (rows: ReturnType<Stack['audit']>) => rows.slice(rows.map((r) => r.event).lastIndexOf('boot'));
      expect(sinceBoot(a.audit()).map((r) => r.event)).not.toContain('attested');
      const back = a.client({ store: new MemoryClientStore(mac.state) });
      await back.connect();
      await back.openSession();
      // Refused in hold: the push stays queued (§18.3); resuming attests and then delivers it once.
      const held = await pushSecrets(back, [{ id: 'k2', project: '', name: 'K2', kind: 'env', version: 1, value: canary(), cloudOnly: true }]);
      expect(held.reason).toMatch(/in hold/);
      expect(sinceBoot(a.audit()).map((r) => r.event)).not.toContain('secret-pushed');
      await resumeSession(back);
      const events = sinceBoot(a.audit()).map((r) => r.event);
      expect(events).toContain('attested');
      expect(events.indexOf('secret-pushed')).toBeGreaterThan(events.indexOf('attested'));
      results.check20 = { holdUntilAttested: true, queuedPushDeliveredAfterAttest: true };

      // Check 19: restore the pre-approval volume with the owner secret still set.
      docker('stop', a.name);
      asRoot(a.volume, 'rm -rf /data/* && cp -a /snap/. /data/', ['-v', `${preApproval}:/snap`]);
      results.restoredFiles = asRoot(a.volume, 'ls -la /data');
      docker('start', a.name);
      await waitOnline(a.deviceId);
      results.afterRestore = { state: docker('inspect', '-f', '{{.State.Status}} {{.State.ExitCode}}', a.name), logs: execFileSync('sh', ['-c', `docker logs --tail 5 ${a.name} 2>&1`], { encoding: 'utf8' }) };
      const retry = a.client({ mode: 'owner', ownerSecret: a.ownerSecret, execKey: a.execKey() });
      await retry.connect();
      await expect(retry.openSession()).rejects.toThrow('owner_bound');
      results.check19 = { restoredHostRefusesOwnerSecret: true };

      // Check 10: a fresh stack holding a pushed secret; Lock from the phone, host-confirmed, within 10 s.
      // One cloud host per account: destroy A (forget it on the relay) before the next stack.
      docker('rm', '-f', a.name);
      await forgetRemoteCloudHost({ accountToken: macToken, origin, deviceId: a.deviceId });
      const l = await newStack('l');
      const macL = await approve(l, [{ id: 'k', project: '', name: 'K', kind: 'env', version: 1, value: canary(), cloudOnly: true }]);
      const phoneL = await phoneFor(l, macL);
      expect(docker('exec', l.name, 'ls', '/data')).toContain('vault.json');
      const locked = await lockCloud(phoneL);
      expect(locked.relayDisconnect).toBe(true);
      expect(locked.hostConfirmed).toBe(true);
      expect(locked.elapsedMs).toBeLessThan(10_000);
      expect(docker('exec', l.name, 'ls', '/data')).not.toContain('vault.json');
      expect((await listRemoteCloudHosts({ accountToken: macToken, origin })).map((r) => r.deviceId)).not.toContain(l.deviceId);
      results.check10 = { ...locked, vaultBefore: true, vaultAfter: false, text: lockResultText(locked) };
      docker('rm', '-f', l.name);

      // Check 11: another stack; Lock while the host is SIGSTOPped.
      const b = await newStack('b');
      const macB = await approve(b, [{ id: 'k', project: '', name: 'K', kind: 'env', version: 1, value: canary(), cloudOnly: true }]);
      const phoneB = await phoneFor(b, macB);
      docker('kill', '-s', 'STOP', b.name);
      const unconfirmed = await lockCloud(phoneB);
      docker('kill', '-s', 'CONT', b.name);
      expect(unconfirmed.relayDisconnect).toBe(true);
      expect(unconfirmed.hostConfirmed).toBe(false);
      expect(unconfirmed.elapsedMs).toBeLessThan(5000);
      expect(lockResultText(unconfirmed)[0]).toMatch(/did not confirm\. Treat its keys as exposed/);
      results.check11 = { ...unconfirmed, text: lockResultText(unconfirmed) };
    },
    600_000,
  );
});
