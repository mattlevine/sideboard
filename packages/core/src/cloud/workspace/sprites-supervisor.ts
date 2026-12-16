import { verifyLease } from '../host/launch-bearers.js';
import { BOOT_KEY_PATH, SPRITE_BOOT_DIR } from '../sprites/boot-key.js';
import { dnatPort, parseLoopbackListeners, spritesRuleset } from './sprites-firewall.js';
import { LEASE_MS, WORKSPACE_PATHS } from './wire.js';

/**
 * The workspace supervisor inside a Sprite, as root (docs/system/self-hosted-cloud.md
 * §21.3, §21.5, §21.7, T3f). systemd is PID 1 on Sprites; this runs as the
 * Sprite service `sideboard` (through the template's one sudo rule) and
 * starts again on every wake. In order, failing closed:
 *
 * 1. `swapoff -a`: no credential page ever reaches a disk (§21.10).
 * 2. Read what the platform runs on loopback (`ss`) and where it DNATs
 *    `sprite.internal` and the 6PN proxy (`nft list table …`), then install the
 *    firewall (sprites-firewall.ts) before any service starts.
 * 3. The control socket: `/.sprite/api.sock` to 0600 root, and every service
 *    runs in a mount namespace where `/.sprite` is an empty tmpfs.
 * 4. `/etc/resolv.conf` → the egress stub (the agent's only DNS); the host's
 *    route is resolved by root first and handed to the services.
 * 5. Wait for this boot's key (the host runs `sideboard-rekey` over exec),
 *    then start `egress`, `sbgw` (the gateway route) and the workspace host,
 *    each under its own uid. A new key (a rekey after a resume) restarts them.
 * 6. The self-stop lease (§21.9, finding 6): with no valid lease signed by the
 *    pinned host key, end every service and **cold-stop the Sprite** through
 *    the root-only socket. That holds while an exec, shell or URL session
 *    keeps the Sprite awake, which the platform's keep-awake expiry does not.
 */

export const SPRITES_UIDS = { sideboard: 10001, agent: 10002, egress: 10003, sbgw: 10004, sbsvc: 10010 };
export const CONTROL_SOCKET = '/.sprite/api.sock';

export type Child = { kill(): void; onExit(fn: (code: number | null) => void): void };

/** Everything the supervisor does to the system, so its order and its refusals are testable. */
export type Sys = {
  isRoot(): boolean;
  env(name: string): string | undefined;
  run(cmd: string, args: string[], input?: string): string;
  read(path: string): string | null;
  mtime(path: string): number | null;
  now(): number;
  resolve(host: string): Promise<string>;
  spawn(service: 'egress' | 'gateway' | 'host', uid: number, caps: string[], env: Record<string, string>): Child;
  every(ms: number, fn: () => void): void;
  sleep(ms: number): Promise<void>;
  exit(code: number): void;
  log(line: string): void;
};

export type SpritesSupervisorOptions = { firstLeaseMs?: number; watchMs?: number; keyWaitMs?: number };

/** One watchdog tick: is there a lease for this Sprite, signed by the pinned host key, still valid? */
export function leaseValid(raw: string | null, pin: string, sprite: string, now: number): boolean {
  if (!raw) return false;
  try {
    const lease = verifyLease(JSON.parse(raw), pin, sprite);
    return Boolean(lease && lease.until > now);
  } catch {
    return false;
  }
}

export async function runSpritesSupervisor(sys: Sys, o: SpritesSupervisorOptions = {}): Promise<{ stopCold(reason: string): void }> {
  if (!sys.isRoot()) throw new Error('the supervisor runs as root');
  const sprite = sys.env('SPRITE_NAME')?.trim() ?? '';
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(sprite)) throw new Error('SPRITE_NAME is not set');
  const bootRaw = sys.read(`${SPRITE_BOOT_DIR}/workspace.json`);
  const pin = sys.read(`${SPRITE_BOOT_DIR}/host.pub`)?.trim();
  if (!bootRaw || !pin) throw new Error('missing boot files');
  const boot = JSON.parse(bootRaw) as { hostUrl?: string };
  if (!boot.hostUrl?.startsWith('wss://')) throw new Error('workspace.json has no wss:// hostUrl');

  // 1–2. No swap, then the firewall, before anything else runs.
  sys.run('swapoff', ['-a']);
  const platformLoopback = parseLoopbackListeners(sys.run('ss', ['-Hltnu']));
  const dial = dnatPort(sys.run('nft', ['list', 'table', 'ip', 's2dial']));
  const fly = dnatPort(sys.run('nft', ['list', 'table', 'ip6', 's2fly']));
  if (fly) platformLoopback.push({ addr: '::1', port: fly, proto: 'tcp' });
  if (!dial) throw new Error('could not find the sprite.internal DNAT target; not starting');
  const hostAddr = await sys.resolve(new URL(boot.hostUrl).hostname);
  sys.run('nft', ['-f', '-'], spritesRuleset({ uids: SPRITES_UIDS, platformLoopback, dialPort: dial }));
  sys.log(`firewall installed (dial ${dial}, ${platformLoopback.length} platform listeners closed)`);

  // 3–4. The control socket, then the agent's resolver.
  sys.run('chmod', ['0600', CONTROL_SOCKET]);
  sys.run('sh', ['-c', 'printf "nameserver 127.0.0.53\\noptions ndots:0\\n" > /etc/resolv.conf']);

  // 5. Services, once this boot's key exists; again on every rekey.
  const deadline = sys.now() + (o.keyWaitMs ?? 120_000);
  while (sys.mtime(BOOT_KEY_PATH) === null) {
    if (sys.now() > deadline) throw new Error('no boot key: the host never rekeyed this boot');
    await sys.sleep(250);
  }
  const env = { SIDEBOARD_WS_HOST_ADDR: hostAddr, SIDEBOARD_WS_RESOLVERS: '127.0.0.1', SIDEBOARD_WS_SPRITES: '1' };
  let children: Child[] = [];
  let stopping = false;
  const startAll = () => {
    children = [sys.spawn('egress', SPRITES_UIDS.egress, ['net_bind_service'], env), sys.spawn('gateway', SPRITES_UIDS.sbgw, ['net_bind_service'], env), sys.spawn('host', SPRITES_UIDS.sideboard, [], env)];
    for (const c of children) c.onExit(() => void (!stopping && restart('a service exited')));
  };
  let keyAt = sys.mtime(BOOT_KEY_PATH);
  const restart = (why: string) => {
    sys.log(`restarting services: ${why}`);
    stopping = true;
    for (const c of children) c.kill();
    stopping = false;
    startAll();
  };
  const stopCold = (reason: string) => {
    sys.log(`stopping the Sprite cold: ${reason}`);
    stopping = true;
    for (const c of children) c.kill();
    sys.run('sh', ['-c', `SPRITE_ENV_SOCKET=${CONTROL_SOCKET} /.sprite/bin/sprite-env stop --cold`]);
    sys.exit(0);
  };
  startAll();

  // 6. Rekeys and the self-stop lease.
  const bootAt = sys.now();
  sys.every(o.watchMs ?? 2000, () => {
    const k = sys.mtime(BOOT_KEY_PATH);
    if (k !== keyAt) {
      keyAt = k;
      if (k === null) return stopCold('the boot key is gone');
      restart('the host rekeyed this boot');
    }
    if (!leaseValid(sys.read(WORKSPACE_PATHS.lease), pin, sprite, sys.now()) && sys.now() - bootAt > (o.firstLeaseMs ?? LEASE_MS)) stopCold('no valid lease from the cloud host');
  });
  return { stopCold };
}

