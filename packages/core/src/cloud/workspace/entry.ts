import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Resolver } from 'node:dns/promises';
import { EgressAudit } from './egress-audit.js';
import { postAudit, type HostTarget } from './host-link.js';
import { flyResolver, startSniProxy, type EgressDecision, type SniProxyOptions } from './sni-proxy.js';
import { readSignIns } from './model-gate.js';
import { startStubDns, type DnsDecision } from './stub-dns.js';
import { SENTINEL_V4, STUB_V4 } from './egress-policy.js';
import { DirectSpawner, inputOf, type AgentProcess, type AgentSpawner, type AgentSpawnSpec } from './agent-spawner.js';
import { WorkspaceHost } from './workspace-host.js';
import { SudoRunFolder } from './run-folder.js';
import { AGENT_COMMAND, SEALED_MODEL_HOSTS, WORKSPACE_PATHS, type WorkspaceBoot } from './wire.js';
import { constrainedTls, githubTls, writeGithubTrust } from './github-ca.js';
import { vendorTls, writeVendorTrust } from './automation-intercept.js';
import { connectionsCarry, noteConnections } from './connection-intercept.js';
import { SPRITE_CA_ENV } from './sprites-supervisor.js';
import { BOOT_KEY_PATH, BOOT_TOKEN_PATH, SPRITE_BOOT_DIR } from '../sprites/boot-key.js';
import { cachedResolve, SPRITE_INTERNAL, startGatewayRoute } from './gateway-route.js';
import { platformResolvers } from './sprites-firewall.js';

/**
 * The processes of the workspace image (docs/system/self-hosted-cloud.md §7),
 * each started by the root supervisor under its own uid:
 * - `host` (uid `sideboard`): the single-workspace host;
 * - `egress` (uid `egress`): the stub resolver and the transparent proxy;
 * - `agent-exec` (uid `agent`, through sudo; apps/workspace/src/agent-exec.ts):
 *   starts one harness process with the env it reads from stdin, so no launch
 *   value is ever on a command line.
 */


const SPRITES = process.env.SIDEBOARD_WS_SPRITES === '1';
/** Machines: the boot files from `files`. Sprites (§21.3): non-secret ones on disk, this boot's key and token in tmpfs. */
function readBoot(): { boot: WorkspaceBoot; pin: string; token: string; bootKey?: string } {
  const at = (p: string) => readFileSync(p, 'utf8').trim();
  if (SPRITES) {
    const boot = JSON.parse(at(`${SPRITE_BOOT_DIR}/workspace.json`)) as WorkspaceBoot;
    return { boot, pin: at(`${SPRITE_BOOT_DIR}/host.pub`), token: at(BOOT_TOKEN_PATH), bootKey: at(BOOT_KEY_PATH) };
  }
  const boot = JSON.parse(readFileSync(WORKSPACE_PATHS.workspace, 'utf8')) as WorkspaceBoot;
  return { boot, pin: at(WORKSPACE_PATHS.hostKey), token: at(WORKSPACE_PATHS.machineToken) };
}

function target(boot: WorkspaceBoot, pin: string, bootKey?: string): HostTarget {
  // The supervisor resolved the host's address before the firewall went up: on Sprites the link's fake IP, the only one it lets through (§21.24).
  const addr = process.env.SIDEBOARD_WS_HOST_ADDR?.trim() || boot.hostAddress;
  const onMismatch = (k: string | null) => console.error(`cloud host key mismatch (presented ${k ?? 'none'}); sent nothing`);
  return { host: addr, port: boot.hostPort, pin, onMismatch, ...(bootKey ? { clientSecretKey: bootKey } : {}) };
}

/** On Sprites, the platform CA variables the supervisor handed this host (sprites-supervisor.ts SPRITE_CA_ENV), for each harness; elsewhere none. */
export function platformCaEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  if (env.SIDEBOARD_WS_SPRITES !== '1') return {};
  const out: Record<string, string> = {};
  for (const k of Object.keys(SPRITE_CA_ENV)) if (env[k]) out[k] = env[k]!;
  return out;
}

/** Spawn as uid `agent`: sudo to the one fixed helper, env on stdin. */
export class SudoAgentSpawner implements AgentSpawner {
  private readonly live = new Set<ReturnType<typeof spawn>>();

  private helper(spec: Record<string, unknown>, stdio: 'pipe' | 'ignore' = 'pipe') {
    const child = spawn('sudo', ['-n', '-u', 'agent', '--', ...AGENT_COMMAND], { stdio: ['pipe', stdio, stdio] });
    child.stdin!.on('error', () => {});
    // The job is the first line; what follows is the process's own input (agent-exec.ts).
    child.stdin!.write(`${JSON.stringify(spec)}\n`);
    if (spec.duplex !== true) child.stdin!.end();
    return child;
  }

  spawn(spec: AgentSpawnSpec): AgentProcess {
    const child = this.helper({ ...spec, env: { ...platformCaEnv(process.env), ...spec.env } });
    this.live.add(child);
    const exit = new Promise<number | null>((resolve) => {
      child.once('exit', (code, signal) => {
        this.live.delete(child);
        resolve(signal ? null : code === 143 ? null : code);
      });
      child.once('error', () => resolve(127));
    });
    return { stdout: child.stdout!, stderr: child.stderr!, exit, ...(spec.duplex ? inputOf(child.stdin!) : {}), kill: (signal = 'SIGTERM') => child.kill(signal) };
  }

  async killAll(): Promise<void> {
    const killer = this.helper({ killAll: true }, 'ignore');
    await new Promise((r) => killer.once('exit', r));
    for (const c of this.live) c.kill('SIGKILL');
  }
}

/** uid `sideboard`. */
export function startWorkspaceHostFromEnv(): WorkspaceHost {
  const { boot, pin, token, bootKey } = readBoot();
  const taint = (() => {
    try {
      return readFileSync('/run/sideboard/taint-state', 'utf8').trim() as 'present' | 'absent' | 'unreadable';
    } catch {
      return 'unreadable' as const;
    }
  })();
  const command = process.env.SIDEBOARD_WS_HARNESS_CMD?.trim();
  // This user has no home: anything core keeps goes under the host's own folder, never a default path.
  process.env.SIDEBOARD_APP_DATA = join(WORKSPACE_PATHS.store, 'app');
  const host = new WorkspaceHost({
    boot,
    target: target(boot, pin, bootKey),
    machineToken: token,
    storeDir: WORKSPACE_PATHS.store,
    checkoutDir: WORKSPACE_PATHS.checkout,
    spawner: process.env.SIDEBOARD_WS_DIRECT_SPAWN === '1' ? new DirectSpawner() : new SudoAgentSpawner(),
    taintMarker: taint,
    release: process.env.SIDEBOARD_RELEASE ?? 'dev',
    githubTrustDir: WORKSPACE_PATHS.github,
    // A prompt automation's run brings files, which root's one helper lays out.
    ...(boot.promptAutomation ? { runFolder: new SudoRunFolder((line) => console.log(line), platformCaEnv(process.env)) } : {}),
    ...(command ? { harness: (prompt: string) => ['/bin/sh', '-c', command, 'harness', prompt] } : {}),
    baseEnv: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/work/home', LANG: 'C.UTF-8' },
    writeLease: (lease) => {
      mkdirSync(dirname(WORKSPACE_PATHS.lease), { recursive: true });
      const tmp = `${WORKSPACE_PATHS.lease}.tmp`;
      writeFileSync(tmp, JSON.stringify(lease), { mode: 0o644 });
      renameSync(tmp, WORKSPACE_PATHS.lease);
    },
    onConnections: (listed) => noteConnections(WORKSPACE_PATHS.connections, listed),
    signInsFile: WORKSPACE_PATHS.signIns,
    log: (line) => console.log(line),
  });
  host.start();
  return host;
}

/** uid `egress`: the stub on 127.0.0.53:53 and the proxy on 127.10.0.1:80/443, hosts reached and refused audited through 8791. */
function sealedEgress(boot: WorkspaceBoot): NonNullable<SniProxyOptions['sealed']> {
  const models = SEALED_MODEL_HOSTS[boot.harness] ?? [];
  return {
    hosts: boot.promptAutomation?.hosts ?? [],
    models,
    tls: constrainedTls('Sideboard model proxy (this machine only)', models.length ? models : ['invalid']),
    signIns: () => readSignIns(WORKSPACE_PATHS.signIns),
  };
}

export async function startEgressFromEnv(): Promise<{ close(): Promise<void> }> {
  const { boot, pin, token, bootKey } = readBoot();
  const router = target(boot, pin, bootKey);
  const audit = new EgressAudit((batch) => postAudit(router, token, batch));
  const onDns = (d: DnsDecision) => {
    console.log(`dns ${d.answer} ${d.type} ${d.name}`);
    audit.dns(d);
  };
  const onEgress = (d: EgressDecision) => {
    console.log(`egress ${d.allowed ? 'allow' : 'refuse'} ${d.port} ${d.host} ${d.reason}`);
    audit.egress(d);
  };
  const resolvers = (process.env.SIDEBOARD_WS_RESOLVERS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  // S4: written before the proxy listens. On Sprites the platform's CA stays in both files.
  const platform = process.env.SIDEBOARD_WS_SPRITES === '1' ? { bundle: process.env.SSL_CERT_FILE, extra: process.env.NODE_EXTRA_CA_CERTS } : {};
  // An automation machine has no GitHub: it gets a CA for its vendor hosts only, and no GitHub one.
  const github = boot.automation ? undefined : githubTls();
  const vendor = boot.automation ? vendorTls() : undefined;
  // §28: the connected vendors' names, carried once the host says it lists them. Its CA joins the bundle every launch trusts.
  const connections = connectionsCarry(boot, WORKSPACE_PATHS.connections);
  // A sealed prompt run: its approved sites, and its model through the proxy's own check.
  const sealed = boot.promptAutomation?.sealed ? sealedEgress(boot) : undefined;
  if (github) writeGithubTrust(WORKSPACE_PATHS.github, `${github.ca}${connections?.tls.ca ?? ''}${sealed?.tls.ca ?? ''}`, platform);
  if (vendor) writeVendorTrust({ bundle: WORKSPACE_PATHS.vendorCaBundle, extra: WORKSPACE_PATHS.vendorCaExtra }, vendor.ca, platform);
  const dns = await startStubDns({ host: STUB_V4, port: 53, onQuery: onDns });
  const proxy = await startSniProxy({
    listenHost: SENTINEL_V4,
    tlsPort: 443,
    httpPort: 80,
    resolve: flyResolver(resolvers.length > 0 ? resolvers : undefined),
    router,
    machineToken: token,
    ...(github ? { github } : {}),
    ...(vendor ? { vendor } : {}),
    ...(connections ? { connections } : {}),
    ...(sealed ? { sealed } : {}),
    onDecision: onEgress,
  });
  const timer = setInterval(() => void audit.flush(), 2000).unref();
  console.log('egress ready');
  return {
    close: async () => {
      clearInterval(timer);
      await proxy.close();
      await dns.close();
      await audit.flush();
    },
  };
}

/** For the supervisor's log: prefix each line of a child's output. */
export function pipeLines(stream: NodeJS.ReadableStream | null, prefix: string): void {
  if (!stream) return;
  createInterface({ input: stream }).on('line', (l) => console.log(`${prefix} ${l}`));
}

export function bootFilesPresent(): boolean {
  return existsSync(WORKSPACE_PATHS.workspace) && existsSync(WORKSPACE_PATHS.hostKey) && existsSync(WORKSPACE_PATHS.machineToken);
}

/** uid `sbgw` (Sprites, §21.5): the only route to the Connector gateway, for this project's connections. */
export async function startGatewayFromEnv(): Promise<{ close(): Promise<void> }> {
  // workspace.json only: uid sbgw has no group sbsvc and must never read this boot's key or token.
  const boot = JSON.parse(readFileSync(`${SPRITE_BOOT_DIR}/workspace.json`, 'utf8')) as WorkspaceBoot;
  const allowed = new Set(boot.gateway ?? []);
  const lookup = async () => {
    const r = new Resolver({ timeout: 3000, tries: 2 });
    r.setServers(platformResolvers(readFileSync('/.fly/run/resolv.conf', 'utf8')));
    const [addr] = await r.resolve4(SPRITE_INTERNAL.name);
    if (!addr) throw new Error('sprite.internal did not resolve');
    return addr;
  };
  return startGatewayRoute({ allowed: () => allowed, resolve: cachedResolve(lookup), onRefuse: (m, p) => console.log(`gateway refused ${m} ${p}`) });
}
