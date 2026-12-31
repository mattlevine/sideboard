import { verifyLease } from '../host/launch-bearers.js';
import { BOOT_KEY_PATH, SPRITE_BOOT_DIR } from '../sprites/boot-key.js';
import { dnatPort, isServiceProxyAddress, parseLoopbackListeners, spritesRuleset } from './sprites-firewall.js';
import { linkMacPath } from './mac-path.js';
import { LEASE_MS, WORKSPACE_PATHS, type WorkspaceBoot } from './wire.js';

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
 *    route is resolved by root first, through the platform's resolver (the
 *    stub is not up yet, and after a restart resolv.conf already names it),
 *    and handed to the services. Then the directories (spritesLayoutScript).
 * 5. Wait for this boot's key (the host runs `sideboard-rekey` over exec),
 *    then start `egress`, `sbgw` (the gateway route) and the workspace host,
 *    each under its own uid. A new key (a rekey after a resume) restarts them.
 * 6. The self-stop lease (§21.9, finding 6): with no valid lease signed by the
 *    pinned host key, end every service and **cold-stop the Sprite** through
 *    the root-only socket. That holds while an exec, shell or URL session
 *    keeps the Sprite awake, which the platform's keep-awake expiry does not.
 */

export const SPRITES_UIDS = { sideboard: 10001, agent: 10002, egress: 10003, sbgw: 10004, sbsvc: 10010, runner: 10020 };
export const CONTROL_SOCKET = '/.sprite/api.sock';

/**
 * The Sprite's egress proxy terminates TLS with `CN=Sprite egress CA`
 * (§21.5). The platform names that CA in these variables for its own
 * commands; `sudo` and our clean service env drop them, so without them the
 * host's outer `wss://` failed ("self-signed certificate in certificate
 * chain", measured in phase 3). The services get them, and the workspace host
 * passes them on to each harness (entry.ts, `platformCaEnv`).
 */
export const SPRITE_CA_ENV = {
  NODE_EXTRA_CA_CERTS: '/.fly/run/egress/extra-ca.pem',
  SSL_CERT_FILE: '/.fly/run/egress/ca-bundle.pem',
  GIT_SSL_CAINFO: '/.fly/run/egress/ca-bundle.pem',
} as const;

/**
 * The directories the workspace host and the agent need, as root after the
 * firewall (the Machines supervisor's step 4–5, supervisor.ts): the lease dir
 * `sideboard` writes and root verifies, the store, checkout and home, the
 * taint marker (every preview workspace on Sprites is tainted, §21.10), and
 * the harness-login tmpfs. Missing, the host could write no lease and every
 * Sprite stopped itself after five minutes (measured in phase 3).
 */
export function spritesLayoutScript(u: typeof SPRITES_UIDS, now: number): string {
  return `set -eu
mkdir -p /work/.sideboard && chown 0:0 /work/.sideboard && chmod 0755 /work/.sideboard
[ -f ${WORKSPACE_PATHS.taint} ] || printf '%s\\n' '{"since":${now},"reason":"preview launches carry raw credentials"}' > ${WORKSPACE_PATHS.taint}
chown 0:0 ${WORKSPACE_PATHS.taint} && chmod 0644 ${WORKSPACE_PATHS.taint}
mkdir -p /run/sideboard && chmod 0755 /run/sideboard && echo present > /run/sideboard/taint-state && chmod 0644 /run/sideboard/taint-state
for spec in ${WORKSPACE_PATHS.store}:${u.sideboard}:700 ${WORKSPACE_PATHS.checkout}:${u.agent}:755 /work/home:${u.agent}:700 ${WORKSPACE_PATHS.lease.replace(/\/[^/]+$/, '')}:${u.sideboard}:755 ${WORKSPACE_PATHS.github}:${u.egress}:755; do
  IFS=: read -r d id mode <<EOF_SPEC
$spec
EOF_SPEC
  mkdir -p "$d" && chown "$id:$id" "$d" && chmod "$mode" "$d"
done
mkdir -p ${WORKSPACE_PATHS.creds}
mountpoint -q ${WORKSPACE_PATHS.creds} || mount -t tmpfs -o size=16m,mode=0700,uid=${u.agent},gid=${u.agent} tmpfs ${WORKSPACE_PATHS.creds}
`;
}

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
  const boot = JSON.parse(bootRaw) as Partial<Pick<WorkspaceBoot, 'hostAddress' | 'hostPort' | 'promptAutomation'>>;
  if (!boot.hostAddress?.endsWith('.sprite.internal') || !boot.hostPort) throw new Error('workspace.json names no host link (…sprite.internal)');

  // 1–2. No swap, then the firewall, before anything else runs.
  sys.run('swapoff', ['-a']);
  const platformLoopback = parseLoopbackListeners(sys.run('ss', ['-Hltnu']));
  const dial = dnatPort(sys.run('nft', ['list', 'table', 'ip', 's2dial']));
  const fly = dnatPort(sys.run('nft', ['list', 'table', 'ip6', 's2fly']));
  if (fly) platformLoopback.push({ addr: '::1', port: fly, proto: 'tcp' });
  if (!dial) throw new Error('could not find the sprite.internal DNAT target; not starting');
  // The link's fake IP for this boot (§21.24): the one address in 198.18.0.0/15 that sideboard and egress may reach.
  const hostAddr = await sys.resolve(boot.hostAddress);
  if (!isServiceProxyAddress(hostAddr)) throw new Error(`the host link resolved to ${hostAddr}, not a service-grant address; not starting`);
  sys.run('nft', ['-f', '-'], spritesRuleset({ uids: SPRITES_UIDS, platformLoopback, dialPort: dial, link: { addr: hostAddr, port: boot.hostPort } }));
  sys.log(`firewall installed (dial ${dial}, ${platformLoopback.length} platform listeners closed)`);
  sys.run('sh', ['-c', spritesLayoutScript(SPRITES_UIDS, sys.now())]);
  linkMacPath(boot.promptAutomation?.macPath, (script) => sys.run('sh', ['-c', script]), sys.log);

  // 3–4. The control socket, then the agent's resolver.
  sys.run('chmod', ['0600', CONTROL_SOCKET]);
  // Replace the link, never write through it: /etc/resolv.conf links to the platform's per-boot /.fly/run/resolv.conf,
  // which the supervisor and the gateway route read to find the platform resolver (measured: writing through it left them none).
  sys.run('sh', ['-c', 'rm -f /etc/resolv.conf && printf "nameserver 127.0.0.53\\noptions ndots:0\\n" > /etc/resolv.conf']);

  // 5. Services, once this boot's key exists; again on every rekey.
  const deadline = sys.now() + (o.keyWaitMs ?? 120_000);
  while (sys.mtime(BOOT_KEY_PATH) === null) {
    if (sys.now() > deadline) throw new Error('no boot key: the host never rekeyed this boot');
    await sys.sleep(250);
  }
  const env = { SIDEBOARD_WS_HOST_ADDR: hostAddr, SIDEBOARD_WS_RESOLVERS: '127.0.0.1', SIDEBOARD_WS_SPRITES: '1', ...SPRITE_CA_ENV };
  let children: Child[] = [];
  let stopping = false;
  // Each start is a generation: an exit from an older one (the restart's own kills) restarts nothing.
  let generation = 0;
  let pending = false;
  const restarts: number[] = [];
  const startAll = () => {
    const gen = ++generation;
    children = [sys.spawn('egress', SPRITES_UIDS.egress, ['net_bind_service'], env), sys.spawn('gateway', SPRITES_UIDS.sbgw, ['net_bind_service'], env), sys.spawn('host', SPRITES_UIDS.sideboard, [], env)];
    for (const c of children) c.onExit(() => void (!stopping && gen === generation && restart('a service exited')));
  };
  let keyAt = sys.mtime(BOOT_KEY_PATH);
  const restart = (why: string) => {
    if (pending) return;
    sys.log(`restarting services: ${why}`);
    generation++;
    for (const c of children) c.kill();
    children = [];
    // Backoff: a service that keeps failing restarts at most every few seconds, up to 30 s (it once looped hundreds of times a second).
    const now = sys.now();
    while (restarts.length && now - restarts[0]! > 60_000) restarts.shift();
    restarts.push(now);
    const delay = restarts.length <= 2 ? 0 : Math.min(30_000, 1000 * 2 ** (restarts.length - 2));
    if (delay === 0) return startAll();
    pending = true;
    void sys.sleep(delay).then(() => {
      pending = false;
      if (!stopping) startAll();
    });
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

