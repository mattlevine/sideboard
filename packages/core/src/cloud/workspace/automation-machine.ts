/**
 * Root's work before a run in an automation's Sprite: end anything left running,
 * fence the run user off the platform, and give the run folders that live in
 * memory only. Every step fails closed: if it cannot be done, nothing runs.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync, chownSync } from 'node:fs';
import { join } from 'node:path';
import { SANDBOX } from '../automation/sandbox.js';
import { CONTROL_SOCKET } from './sprites-supervisor.js';
import { dnatPort } from './sprites-firewall.js';

/**
 * The run user reaches the public web and its own loopback, nothing of the
 * platform's: not `sprite.internal` (connectors, grants), not the 6PN proxy,
 * not the loopback ports those are sent to, not private or metadata addresses.
 * Root and other users (the keys proxy) are not touched.
 */
export function automationRuleset(spec: { uid: number; dialPort: number | null; flyPort: number | null }): string {
  const u = `meta skuid ${spec.uid}`;
  return [
    'table inet sideboard-automation {}',
    'delete table inet sideboard-automation',
    'table inet sideboard-automation {',
    '  chain output {',
    '    type filter hook output priority 0; policy accept;',
    `    ${u} ct original ip daddr 198.18.0.0/15 counter drop`,
    `    ${u} ct original ip6 daddr fdaa::/16 counter drop`,
    `    ${u} ip6 daddr fdaa::/16 counter drop`,
    ...(spec.dialPort ? [`    ${u} ip daddr 127.0.0.1 tcp dport ${spec.dialPort} counter drop`] : []),
    ...(spec.flyPort ? [`    ${u} ip6 daddr ::1 tcp dport ${spec.flyPort} counter drop`] : []),
    `    ${u} meta l4proto { tcp, udp } th dport 53 accept`,
    `    ${u} ip daddr { 10.0.0.0/8, 100.64.0.0/10, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16 } counter drop`,
    `    ${u} ip6 daddr { fc00::/7, fe80::/10 } counter drop`,
    '  }',
    '}',
    '',
  ].join('\n');
}

const run = (cmd: string, args: string[], input?: string): string => execFileSync(cmd, args, { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] });

function fence(): void {
  const sprite = existsSync('/.sprite');
  const tables = run('nft', ['list', 'tables']);
  const dnat = (table: string, family: string) => (new RegExp(`^table ${family} ${table}$`, 'm').test(tables) ? dnatPort(run('nft', ['list', 'table', family, table])) : null);
  const dialPort = dnat('s2dial', 'ip');
  const flyPort = dnat('s2fly', 'ip6');
  if (sprite && !dialPort) throw new Error('the platform names no port for sprite.internal, so it cannot be fenced');
  run('nft', ['-f', '-'], automationRuleset({ uid: SANDBOX.uid, dialPort, flyPort }));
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

/** `home` is the Mac's home folder, already checked (sandbox.ts `checkHome`). */
export function prepareMachine(home: string): void {
  if (process.getuid?.() !== 0) throw new Error('an automation run is prepared as root');
  endUserProcesses();
  fence();
  memory(home, '128m', '1777');
  memory('/tmp', '256m', '1777');
  memory('/var/tmp', '64m', '1777');
  memory(SANDBOX.work, '64m', '0711');
  mkdirSync(join(SANDBOX.work, 'store'), { mode: 0o700 });
  writeFileSync(SANDBOX.notifications, '', { mode: 0o600 });
  chownSync(SANDBOX.notifications, SANDBOX.uid, SANDBOX.gid);
  symlinkSync(home, SANDBOX.homeLink);
}
