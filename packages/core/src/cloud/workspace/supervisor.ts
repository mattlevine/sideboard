import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { verifyLease } from '../host/launch-bearers.js';
import { workspaceRuleset } from './nftables.js';
import { pipeLines } from './entry.js';
import { linkMacPath } from './mac-path.js';
import { LEASE_MS, WORKSPACE_PATHS, type WorkspaceBoot } from './wire.js';

/**
 * PID 1 of a workspace machine, as root (docs/system/self-hosted-cloud.md
 * §2.4, §6.3, §7). In order, and failing closed at every step:
 *
 * 1. Read the boot files the Machines API `files` wrote (pinned host key,
 *    machine token, workspace.json) and lock their modes: the token is
 *    readable by `sideboard` and `egress` (group `sbsvc`), never by `agent`.
 * 2. Resolve the cloud host's address, then install the nftables rules
 *    before any other process starts. A failure stops the machine.
 * 3. Hide Fly's `/.fly/api`: mode 0600 root, and every service runs in a
 *    mount namespace where `/.fly` is an empty tmpfs (T3e).
 * 4. Write the taint marker on the volume in a root-owned directory (§7;
 *    in preview every launch is raw, so every volume is tainted).
 * 5. Mount the harness-login tmpfs (`/run/sideboard/creds`, 0700 `agent`).
 * 6. Start `egress`, then the workspace host, each under its own uid with
 *    no new privileges.
 * 7. Watch the lease: a valid lease is signed by the pinned host key for this
 *    machine. When none is valid, end every process and exit, so the machine
 *    stops with no API call or token (`restart: no`).
 */

const UIDS = { sideboard: 10001, agent: 10002, egress: 10003, sbsvc: 10010, runner: 10020 };
const SERVICE = '/app/dist/service.js';

function say(line: string): void {
  console.log(`[supervisor] ${line}`);
}

export type SupervisorOptions = {
  machineId: string;
  preview: boolean;
  /** Extra resolvers `sideboard`/`egress` may use (the e2e's stand-in resolver; Fly has only fdaa::3). */
  extraResolvers: string[];
  /** Test hook (the Docker e2e only): stand up a root-only socket at /.fly/api the way Fly does. */
  fakeFlyApi: boolean;
  /** Grace for the first lease after boot. */
  firstLeaseMs: number;
  watchMs: number;
};

export function supervisorOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): SupervisorOptions {
  const machineId = env.FLY_MACHINE_ID?.trim() || (existsSync('/run/sideboard/boot/machine-id') ? readFileSync('/run/sideboard/boot/machine-id', 'utf8').trim() : '');
  return {
    machineId,
    preview: env.SIDEBOARD_PREVIEW !== '0',
    extraResolvers: (env.SIDEBOARD_WS_RESOLVERS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    fakeFlyApi: env.SIDEBOARD_WS_TEST_FAKE_FLY_API === '1',
    firstLeaseMs: Number(env.SIDEBOARD_WS_FIRST_LEASE_MS ?? LEASE_MS),
    watchMs: Number(env.SIDEBOARD_WS_WATCH_MS ?? 5000),
  };
}

async function hostAddresses(boot: WorkspaceBoot): Promise<string[]> {
  if (isIP(boot.hostAddress)) return [boot.hostAddress];
  const all = await lookup(boot.hostAddress, { all: true });
  return [...new Set(all.map((a) => a.address))];
}

function own(path: string, uid: number, gid: number, mode: number): void {
  chownSync(path, uid, gid);
  chmodSync(path, mode);
}

export async function runSupervisor(opts: SupervisorOptions): Promise<void> {
  if (process.getuid?.() !== 0) throw new Error('the supervisor runs as root');
  if (!opts.machineId) throw new Error('FLY_MACHINE_ID is not set');
  // 1. Boot files.
  for (const f of [WORKSPACE_PATHS.workspace, WORKSPACE_PATHS.hostKey, WORKSPACE_PATHS.machineToken]) if (!existsSync(f)) throw new Error(`missing ${f}`);
  own(WORKSPACE_PATHS.bootDir, 0, UIDS.sbsvc, 0o750);
  own(WORKSPACE_PATHS.machineToken, 0, UIDS.sbsvc, 0o640);
  own(WORKSPACE_PATHS.hostKey, 0, 0, 0o644);
  own(WORKSPACE_PATHS.workspace, 0, 0, 0o644);
  const boot = JSON.parse(readFileSync(WORKSPACE_PATHS.workspace, 'utf8')) as WorkspaceBoot;
  const pin = readFileSync(WORKSPACE_PATHS.hostKey, 'utf8').trim();

  // 2. The firewall, before anything else runs.
  const addrs = await hostAddresses(boot);
  const rules = workspaceRuleset({ hostAddresses: addrs, hostPort: boot.hostPort, extraResolvers: opts.extraResolvers, uids: UIDS });
  execFileSync('nft', ['-f', '-'], { input: rules, stdio: ['pipe', 'inherit', 'inherit'] });
  say(`firewall installed (${addrs.join(', ')})`);
  writeFileSync('/etc/resolv.conf', 'nameserver 127.0.0.53\noptions ndots:0\n');

  // 3. /.fly/api: root only, and absent in the services' mount namespace.
  if (opts.fakeFlyApi) await fakeFlyApi();
  const hasFly = existsSync('/.fly');
  if (existsSync('/.fly/api')) own('/.fly/api', 0, 0, 0o600);

  // 4. The taint marker (§7), root-owned on the volume.
  mkdirSync('/work/.sideboard', { recursive: true });
  own('/work', 0, 0, 0o755);
  own('/work/.sideboard', 0, 0, 0o755);
  let marker: 'present' | 'absent' | 'unreadable' = 'unreadable';
  try {
    if (opts.preview && !existsSync(WORKSPACE_PATHS.taint)) writeFileSync(WORKSPACE_PATHS.taint, `${JSON.stringify({ since: Date.now(), reason: 'preview launches carry raw credentials' })}\n`, { mode: 0o644 });
    if (existsSync(WORKSPACE_PATHS.taint)) own(WORKSPACE_PATHS.taint, 0, 0, 0o644);
    marker = existsSync(WORKSPACE_PATHS.taint) ? 'present' : 'absent';
  } catch {
    marker = 'unreadable';
  }
  mkdirSync('/run/sideboard', { recursive: true });
  writeFileSync('/run/sideboard/taint-state', `${marker}\n`, { mode: 0o644 });
  for (const [dir, uid, mode] of [
    [WORKSPACE_PATHS.store, UIDS.sideboard, 0o700],
    [WORKSPACE_PATHS.checkout, UIDS.agent, 0o755],
    ['/work/home', UIDS.agent, 0o700],
    ['/run/sideboard/lease', UIDS.sideboard, 0o755],
    [WORKSPACE_PATHS.github, UIDS.egress, 0o755],
  ] as const) {
    mkdirSync(dir, { recursive: true });
    own(dir, uid, uid, mode);
  }

  linkMacPath(boot.promptAutomation?.macPath, (script) => execFileSync('sh', ['-c', script], { stdio: 'pipe' }), say);

  // 5. Harness logins live in tmpfs only (§6.3): never on the volume, so never in a snapshot.
  mkdirSync(WORKSPACE_PATHS.creds, { recursive: true });
  try {
    execFileSync('mount', ['-t', 'tmpfs', '-o', `size=16m,mode=0700,uid=${UIDS.agent},gid=${UIDS.agent}`, 'tmpfs', WORKSPACE_PATHS.creds]);
  } catch {
    throw new Error('could not mount the credentials tmpfs; not starting');
  }

  // 6. Services, each in a mount namespace with /.fly hidden.
  const children: ChildProcess[] = [];
  const start = (name: 'egress' | 'host', uid: number, caps: string[]) => {
    const inner = [
      'setpriv',
      `--reuid=${uid}`,
      `--regid=${uid}`,
      `--groups=${UIDS.sbsvc}`,
      ...(caps.length ? [`--inh-caps=+${caps.join(',+')}`, `--ambient-caps=+${caps.join(',+')}`] : []),
      ...(name === 'egress' ? ['--no-new-privs'] : []),
      '--',
      process.execPath,
      SERVICE,
      name,
    ];
    const script = `${hasFly ? 'mount -t tmpfs -o size=4k,mode=0755 tmpfs /.fly && ' : ''}exec "$@"`;
    const child = spawn('unshare', ['--mount', '--propagation', 'private', '--', 'sh', '-c', script, 'sh', ...inner], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', SIDEBOARD_WS_HOST_ADDR: addrs[0]!, SIDEBOARD_WS_RESOLVERS: opts.extraResolvers.join(','), ...(process.env.SIDEBOARD_WS_HARNESS_CMD ? { SIDEBOARD_WS_HARNESS_CMD: process.env.SIDEBOARD_WS_HARNESS_CMD } : {}), SIDEBOARD_RELEASE: process.env.SIDEBOARD_RELEASE ?? 'dev' },
    });
    pipeLines(child.stdout, `[${name}]`);
    pipeLines(child.stderr, `[${name}!]`);
    child.on('exit', (code) => {
      say(`${name} exited (${code}); stopping the machine`);
      shutdown(1);
    });
    children.push(child);
  };
  const shutdown = (code: number) => {
    try {
      // Every process but this one and init (tini), whatever its uid.
      process.kill(-1, 'SIGKILL');
    } catch {
      // none left
    }
    process.exit(code);
  };
  process.on('SIGTERM', () => shutdown(0));
  start('egress', UIDS.egress, ['net_bind_service']);
  await new Promise((r) => setTimeout(r, 300));
  start('host', UIDS.sideboard, []);
  say('services started');

  // 7. The lease watchdog.
  const bootAt = Date.now();
  setInterval(() => {
    let valid = false;
    try {
      const lease = verifyLease(JSON.parse(readFileSync(WORKSPACE_PATHS.lease, 'utf8')), pin, opts.machineId);
      valid = Boolean(lease && lease.until > Date.now());
    } catch {
      valid = false;
    }
    if (!valid && Date.now() - bootAt > opts.firstLeaseMs) {
      say('no valid lease from the cloud host; stopping the machine');
      shutdown(0);
    }
  }, opts.watchMs);
}

/** The Docker e2e's stand-in for Fly's socket: it answers anything, as root, mode 0600. */
async function fakeFlyApi(): Promise<void> {
  const { createServer } = await import('node:http');
  mkdirSync('/.fly', { recursive: true });
  // A restarted container keeps its rootfs (Fly's resets): a socket file from the last boot is stale.
  rmSync('/.fly/api', { force: true });
  const server = createServer((req, res) => {
    say(`/.fly/api ${req.method} ${req.url}`);
    res.end('{"ok":true}');
  });
  await new Promise<void>((r) => server.listen('/.fly/api', () => r()));
}
