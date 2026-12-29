/**
 * Root's work before a run in an automation's Sprite: end anything left running,
 * fence the run user off the platform, and give the run folders that live in
 * memory only. Every step fails closed: if it cannot be done, nothing runs.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync, chownSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { SANDBOX } from '../automation/sandbox.js';
import { CONTROL_SOCKET } from './sprites-supervisor.js';
import { dnatPort } from './sprites-firewall.js';

export type AutomationFence = {
  uid: number;
  /** Every port the platform had a listener on before the run, and the ones its DNAT tables send to. */
  ports: { tcp: number[]; udp: number[] };
  /** The machine's nameservers: the one thing of the platform's the run may use. */
  resolvers: string[];
};

/**
 * The run user reaches the public web and its own loopback, nothing of the
 * platform's: not `sprite.internal` (connectors, grants), not the 6PN proxy,
 * not a platform listener on any address of this machine (the DNAT targets
 * included), not private or metadata addresses. Root and other users (the keys
 * proxy) are not touched.
 */
export function automationRuleset(spec: AutomationFence): string {
  const u = `meta skuid ${spec.uid}`;
  // The protocol first: without it `nft` cannot read a port off the original tuple.
  const resolvers = spec.resolvers.map((r) => `    ${u} meta l4proto { tcp, udp } ct original ${isIP(r) === 6 ? 'ip6' : 'ip'} daddr ${r} ct original proto-dst 53 accept`);
  // This machine, however it is named: all of 127/8, ::1, the mapped form, and any other address of its own (`lo`).
  const own = ['oif "lo"', 'ip daddr 127.0.0.0/8', 'ip6 daddr ::1', 'ip6 daddr ::ffff:127.0.0.0/104'];
  const platform = (['tcp', 'udp'] as const).flatMap((proto) => (spec.ports[proto].length ? own.map((to) => `    ${u} ${to} ${proto} dport { ${spec.ports[proto].join(', ')} } counter drop`) : []));
  return [
    'table inet sideboard-automation {}',
    'delete table inet sideboard-automation',
    'table inet sideboard-automation {',
    '  chain output {',
    '    type filter hook output priority 0; policy accept;',
    // First: a nameserver may be at an address the drops below cover.
    ...resolvers,
    `    ${u} ct original ip daddr 198.18.0.0/15 counter drop`,
    `    ${u} ct original ip6 daddr fdaa::/16 counter drop`,
    `    ${u} ip6 daddr fdaa::/16 counter drop`,
    ...platform,
    `    ${u} ip daddr { 10.0.0.0/8, 100.64.0.0/10, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16 } counter drop`,
    `    ${u} ip6 daddr { fc00::/7, fe80::/10 } counter drop`,
    '  }',
    '}',
    '',
  ].join('\n');
}

/** The ports of `ss -Hltnu`: what listens before anything of the run's does. */
export function listenerPorts(ss: string): AutomationFence['ports'] {
  const ports = { tcp: new Set<number>(), udp: new Set<number>() };
  for (const line of ss.split('\n')) {
    const cols = line.trim().split(/\s+/);
    const port = Number(/:(\d+)$/.exec(cols[4] ?? '')?.[1]);
    if ((cols[0] === 'tcp' || cols[0] === 'udp') && port) ports[cols[0]].add(port);
  }
  return { tcp: [...ports.tcp], udp: [...ports.udp] };
}

export const nameservers = (resolvConf: string): string[] => resolvConf.split('\n').map((l) => /^\s*nameserver\s+(\S+)/.exec(l)?.[1] ?? '').filter((a) => isIP(a) !== 0);

const run = (cmd: string, args: string[], input?: string): string => execFileSync(cmd, args, { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] });

function fence(): void {
  const sprite = existsSync('/.sprite');
  const tables = run('nft', ['list', 'tables']);
  const dnat = (table: string, family: string) => (new RegExp(`^table ${family} ${table}$`, 'm').test(tables) ? dnatPort(run('nft', ['list', 'table', family, table])) : null);
  const dialPort = dnat('s2dial', 'ip');
  const flyPort = dnat('s2fly', 'ip6');
  if (sprite && !dialPort) throw new Error('the platform names no port for sprite.internal, so it cannot be fenced');
  // Nothing of the run's is up yet, so every listener is the platform's.
  const ports = listenerPorts(run('ss', ['-Hltnu']));
  ports.tcp = [...new Set([...ports.tcp, ...[dialPort, flyPort].filter((p): p is number => p !== null)])];
  run('nft', ['-f', '-'], automationRuleset({ uid: SANDBOX.uid, ports, resolvers: nameservers(readFileSync('/etc/resolv.conf', 'utf8')) }));
  if (!sprite) return;
  chmodSync(CONTROL_SOCKET, 0o600);
  if ((statSync(CONTROL_SOCKET).mode & 0o077) !== 0) throw new Error('the control socket could not be closed');
}

/** Processes a run left behind would keep writing its state, and read the next run's. */
export function endUserProcesses(uid: number = SANDBOX.uid): void {
  for (let pass = 0; pass < 20; pass++) {
    let found = 0;
    for (const pid of readdirSync('/proc').filter((n) => /^\d+$/.test(n))) {
      try {
        const status = readFileSync(`/proc/${pid}/status`, 'utf8');
        const uids = /^Uid:\s+(.*)$/m.exec(status)?.[1]?.split(/\s+/).map(Number) ?? [];
        // A zombie holds nothing and cannot be signalled away.
        if (!uids.includes(uid) || /^State:\s+Z/m.test(status)) continue;
        found++;
        process.kill(Number(pid), 'SIGKILL');
      } catch {
        // Gone meanwhile.
      }
    }
    if (!found) return;
  }
  throw new Error('processes of an earlier run could not be ended');
}

function memory(path: string, size: string, mode: string): void {
  mkdirSync(path, { recursive: true });
  for (let i = 0; i < 8; i++) {
    try {
      run('mountpoint', ['-q', path]);
    } catch {
      break;
    }
    run('umount', ['-l', path]);
  }
  run('mount', ['-t', 'tmpfs', '-o', `size=${size},mode=${mode},nosuid,nodev`, 'tmpfs', path]);
}

/** Filesystems whose contents a cold stop ends, or that hold no files of their own. */
const MEMORY_FILESYSTEMS = ['proc', 'sysfs', 'tmpfs', 'devtmpfs', 'devpts', 'mqueue', 'cgroup', 'cgroup2'];

/**
 * Anything on disk that anyone may write to stops being so: a run must leave
 * nothing for the next one. The usual folders are memory by now (`memory`); this
 * finds what else there is, on every filesystem that is not memory.
 */
function closeDisk(): void {
  const memoryTypes = MEMORY_FILESYSTEMS.flatMap((t) => ['-o', '-fstype', t]).slice(1);
  const found = run('find', ['/', '-ignore_readdir_race', '(', ...memoryTypes, ')', '-prune', '-o', '-perm', '-0002', '!', '-type', 'l', '!', '-type', 'c', '!', '-type', 's', '-print0']);
  for (const path of found.split('\0').filter(Boolean)) {
    try {
      chmodSync(path, statSync(path).mode & 0o7775);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // Read-only already, or gone meanwhile.
      if (code !== 'EROFS' && code !== 'ENOENT') throw err;
    }
  }
}

/** `home` is the Mac's home folder, already checked (sandbox.ts `checkHome`). */
export function prepareMachine(home: string): void {
  if (process.getuid?.() !== 0) throw new Error('an automation run is prepared as root');
  endUserProcesses();
  fence();
  memory(home, '128m', '1777');
  memory('/tmp', '256m', '1777');
  memory('/var/tmp', '64m', '1777');
  memory('/run/lock', '16m', '1777');
  memory('/dev/shm', '64m', '1777');
  memory(SANDBOX.work, '64m', '0711');
  mkdirSync(join(SANDBOX.work, 'store'), { mode: 0o700 });
  writeFileSync(SANDBOX.notifications, '', { mode: 0o600 });
  chownSync(SANDBOX.notifications, SANDBOX.uid, SANDBOX.gid);
  symlinkSync(home, SANDBOX.homeLink);
  closeDisk();
}
