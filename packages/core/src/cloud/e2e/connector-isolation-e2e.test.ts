import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * S3b check 5 (docs/system/self-hosted-cloud.md §16 S3b, §17.1): the connector
 * child as the production launcher starts it, inside the cloud host image as a
 * Linux container. The host's side is played by a small driver running as uid
 * `sideboard` (what `serve-cloud.ts` runs as), spawning exactly what
 * `isolatedLauncher()` spawns: `sudo -n -C 4 /usr/local/bin/sideboard-connector-launch`
 * with the IPC socket on fd 3. Then, as root from outside, the child's
 * `/proc/<pid>` and its mount namespace are inspected.
 *
 * Canaries stand in for the vault file, its key, the ACME account key and the
 * relay host secret on /data, and a listening Unix socket stands in for Fly's
 * `/.fly/api`. The container is also laid out like a host Sprite (§21.24b): two
 * tmpfs stacked at /run and three procs at /proc (only the top of each is
 * reachable), `/.sprite` with a listening `api.sock`, `bin` and `log`, and
 * `/etc/sideboard` (root 0700) with `host-env.json` (0400). The container gets CAP_SYS_ADMIN (and no seccomp or AppArmor
 * profile) so root can make namespaces, as it can on a Fly Machine or a Sprite,
 * and CAP_SYS_PTRACE so the inspecting root can read another uid's /proc entries.
 *
 * No user namespaces: the launcher runs as root through sudo and makes mount and
 * pid namespaces with util-linux's `unshare` and `setpriv` (both in the base
 * image), so a host needs root with CAP_SYS_ADMIN, as a Fly Machine and a
 * Sprite (root in a Firecracker VM) give it. Partial until it runs on both.
 *
 *   CLOUD_SEC_E2E=1 CLOUD_SEC_IMAGE=sideboard-cloud-host:s3b \
 *     pnpm --filter @sideboard-ai/core exec vitest run src/cloud/e2e/connector-isolation-e2e.test.ts
 */

const RUN = process.env.CLOUD_SEC_E2E === '1';
const IMAGE = process.env.CLOUD_SEC_IMAGE || 'sideboard-cloud-host:dev';
const CANARY = `SBX_CANARY_${randomBytes(10).toString('hex')}`;
const name = `s3b-iso-${randomBytes(4).toString('hex')}`;

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
/** Run a shell line in the container as `user`; the output, or the error's output. */
function sh(user: string, script: string): { ok: boolean; out: string } {
  try {
    return { ok: true, out: docker('exec', '-u', user, name, 'sh', '-c', script) };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    return { ok: false, out: `${e.stdout ?? ''}${e.stderr ?? ''}`.trim() };
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Mount = { id: string; parent: string; point: string; opts: string; fstype: string };
/**
 * The mounts a path reaches, as the launcher judges them: one covered by another mount on the same point
 * is unreachable, and so is everything hanging (at a longer path) under a covered mount. Walking up, a step
 * down a stack at one point is the mount that covers its parent, so it does not hide itself.
 */
function visibleMounts(mounts: Mount[]): Mount[] {
  const byId = new Map(mounts.map((m) => [m.id, m]));
  const covered = new Set(mounts.filter((m) => byId.get(m.parent)?.point === m.point && m.parent !== m.id).map((m) => m.parent));
  const hidden = (m: Mount): boolean => {
    if (covered.has(m.id)) return true;
    for (let cur = m, k = 0; k < 4096; k++) {
      const up = byId.get(cur.parent);
      if (!up || up === cur) return false;
      if (up.point !== cur.point && covered.has(up.id)) return true;
      cur = up;
    }
    return false;
  };
  return mounts.filter((m) => !hidden(m));
}

/** The host's side: what isolatedLauncher() spawns, as uid sideboard, holding fd 3 open. */
const DRIVER = `
const { spawn } = require('node:child_process');
const child = spawn('sudo', ['-n', '-C', '4', '/usr/local/bin/sideboard-connector-launch'], { env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' }, stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
child.on('exit', (c) => { require('fs').appendFileSync('/tmp/driver.log', 'exit ' + c + '\\n'); process.exit(0); });
child.stdio[3].on('data', () => {});
setInterval(() => {}, 1 << 30);
`;

/** What root reads about the child from outside: its pid, environment, descriptors, status, mounts, /dev. */
const INSPECT = `
const fs = require('fs');
const pids = fs.readdirSync('/proc').filter((p) => /^\\d+$/.test(p));
let pid = null;
for (const p of pids) {
  try {
    const cmd = fs.readFileSync('/proc/' + p + '/cmdline', 'utf8');
    const uid = /Uid:\\s+(\\d+)/.exec(fs.readFileSync('/proc/' + p + '/status', 'utf8'))?.[1];
    if (cmd.includes('connector-child.cjs') && uid === '10004') pid = p;
  } catch {}
}
if (!pid) { console.log(JSON.stringify({ pid: null })); process.exit(0); }
const fds = fs.readdirSync('/proc/' + pid + '/fd').map((fd) => { try { return [fd, fs.readlinkSync('/proc/' + pid + '/fd/' + fd)]; } catch { return [fd, '?']; } });
const status = fs.readFileSync('/proc/' + pid + '/status', 'utf8');
const field = (k) => new RegExp('^' + k + ':[ \\t]*(.*)$', 'm').exec(status)?.[1]?.trim();
const mounts = fs.readFileSync('/proc/' + pid + '/mountinfo', 'utf8').trim().split('\\n').map((l) => { const f = l.split(' '); const sep = f.indexOf('-'); return { id: f[0], parent: f[1], point: f[4], opts: f[5], fstype: f[sep + 1] }; });
console.log(JSON.stringify({
  pid,
  environ: fs.readFileSync('/proc/' + pid + '/environ', 'utf8').split('\\0').filter(Boolean),
  fds,
  uid: field('Uid'), gid: field('Gid'), groups: field('Groups'),
  noNewPrivs: field('NoNewPrivs'), capEff: field('CapEff'), capBnd: field('CapBnd'), capAmb: field('CapAmb'), capInh: field('CapInh'),
  mounts,
}));
`;

describe.skipIf(!RUN)('S3b check 5: the connector child’s isolation, as the production launcher starts it', () => {
  let info: {
    pid: string | null;
    environ: string[];
    fds: [string, string][];
    uid: string;
    gid: string;
    groups: string;
    noNewPrivs: string;
    capEff: string;
    capBnd: string;
    capAmb: string;
    capInh: string;
    mounts: Mount[];
  };

  beforeAll(async () => {
    docker('run', '-d', '--name', name, '--user', 'root', '--cap-add', 'SYS_ADMIN', '--cap-add', 'SYS_PTRACE', '--security-opt', 'seccomp=unconfined', '--security-opt', 'apparmor=unconfined', '--entrypoint', 'sleep', IMAGE, 'infinity');
    // The trusted host's secrets on /data (canaries), owned by the host's uid, as deploy and the host write them.
    sh(
      'root',
      `set -e; mkdir -p /data/connector-acme; for f in vault.json vault.key relay.key connector-acme/acme-account.pem; do echo ${CANARY} > /data/$f; done; chown -R sideboard:sideboard /data; chmod -R go-rwx /data; mkdir -p /.fly`,
    );
    // Fly's Machines API socket, listening.
    docker('exec', '-d', '-u', 'root', name, 'node', '-e', "require('net').createServer((s) => s.end('HTTP/1.1 200 OK\\r\\n\\r\\nmachines')).listen('/.fly/api')");
    // A host Sprite's layout: stacked mounts the launcher must judge by their top, its control socket, and the host's secrets.
    sh(
      'root',
      `set -e; mount -t tmpfs tmpfs /run; mount -t tmpfs tmpfs /run; mount -t proc proc /proc; mount -t proc proc /proc;
       mkdir -p /.sprite/bin /.sprite/log /etc/sideboard; echo ${CANARY} > /.sprite/log/sprite.log;
       echo '{"SIDEBOARD_CLOUD_SPRITES_HOST_TOKEN":"${CANARY}"}' > /etc/sideboard/host-env.json; chmod 0700 /etc/sideboard; chmod 0400 /etc/sideboard/host-env.json`,
    );
    docker('exec', '-d', '-u', 'root', name, 'node', '-e', "require('net').createServer((s) => s.end('sprite-api')).listen('/.sprite/api.sock')");
    await sleep(500);
    docker('exec', '-d', '-u', 'sideboard', name, 'node', '-e', DRIVER);
    for (let i = 0; i < 50; i++) {
      await sleep(200);
      info = JSON.parse(docker('exec', '-u', 'root', name, 'node', '-e', INSPECT));
      if (info.pid) break;
    }
    if (!info?.pid) throw new Error(`the child did not start: ${sh('root', 'cat /tmp/driver.log').out}`);
  }, 60_000);

  afterAll(() => {
    try {
      docker('rm', '-f', name);
    } catch {
      // already gone
    }
  });

  it('(s3b check 5, partial: Docker on Linux with the real image and launcher; needs a run on a real Fly Machine and a Sprite) only PATH and CONNECTOR_IPC_FD in /proc/<pid>/environ', () => {
    expect(info.environ.map((e) => e.split('=')[0]).sort()).toEqual(['CONNECTOR_IPC_FD', 'PATH']);
    expect(info.environ).toContain('CONNECTOR_IPC_FD=3');
  });

  it('(s3b check 5, partial: Docker on Linux with the real image and launcher; needs a run on a real Fly Machine and a Sprite) only the IPC socket among its open descriptors: no regular file, no other socket, no inherited handle', () => {
    const targets = info.fds.map(([, t]) => t);
    const sockets = targets.filter((t) => t.startsWith('socket:'));
    // stdin, stdout and stderr are /dev/null; fd 3 is the IPC socket. With no
    // certificate yet the child opens no tunnel, so the IPC socket is its only socket.
    expect(info.fds.find(([fd]) => fd === '3')?.[1]).toMatch(/^socket:/);
    for (const fd of ['0', '1', '2']) expect(info.fds.find(([n]) => n === fd)?.[1]).toBe('/dev/null');
    expect(sockets).toHaveLength(1);
    const files = targets.filter((t) => t.startsWith('/') && t !== '/dev/null');
    expect(files).toEqual([]);
    // Everything else is Node's own event loop (anon inodes, pipes).
    expect(targets.every((t) => t === '/dev/null' || /^(socket|pipe|anon_inode):/.test(t))).toBe(true);
  });

  it('(s3b check 5, partial: Docker on Linux with the real image and launcher; needs a run on a real Fly Machine and a Sprite) uid connector, no groups, no capabilities, no_new_privs', () => {
    expect(info.uid.split(/\s+/)).toEqual(['10004', '10004', '10004', '10004']);
    expect(info.gid.split(/\s+/)).toEqual(['10004', '10004', '10004', '10004']);
    expect(info.groups ?? '').toBe('');
    expect(info.noNewPrivs).toBe('1');
    for (const caps of [info.capEff, info.capBnd, info.capAmb, info.capInh]) expect(caps).toBe('0000000000000000');
  });

  it('(s3b check 5, partial: Docker on Linux with the real image and launcher; needs a run on a real Fly Machine and a Sprite) no read access to the vault file, its key, the ACME account key or the relay host secret, checked as uid connector', () => {
    for (const f of ['vault.json', 'vault.key', 'relay.key', 'connector-acme/acme-account.pem']) {
      // Inside the child's mount namespace, as its uid: /data is an empty, unreadable tmpfs.
      const inside = sh('root', `nsenter -t ${info.pid} -m -- setpriv --reuid=connector --regid=connector --clear-groups cat /data/${f}`);
      expect(inside.ok).toBe(false);
      expect(inside.out).not.toContain(CANARY);
      // And outside it too: the files are the host uid's, mode 0600 under a 0700 /data.
      const outside = sh('connector', `cat /data/${f}`);
      expect(outside.ok).toBe(false);
      expect(outside.out).not.toContain(CANARY);
    }
    // Root sees the canaries, so the probe is meaningful.
    expect(sh('root', 'cat /data/vault.key').out).toContain(CANARY);
  });

  it('(s3b check 5, partial: Docker on Linux with the real image and launcher; needs a run on a real Fly Machine and a Sprite) no access to the host’s /.fly/api socket: absent from the child’s mount namespace, and a connection fails', () => {
    expect(sh('root', 'node -e "require(\'net\').connect(\'/.fly/api\').on(\'data\', (d) => { console.log(String(d)); process.exit(0); })"').out).toContain('machines');
    expect(sh('root', `nsenter -t ${info.pid} -m -- test -e /.fly/api`).ok).toBe(false);
    const probe = sh('root', `nsenter -t ${info.pid} -m -- setpriv --reuid=connector --regid=connector --clear-groups node -e "require('net').connect('/.fly/api').on('data', (d) => { console.log(String(d)); process.exit(0); }).on('error', (e) => { console.log('refused ' + e.code); process.exit(1); })"`);
    expect(probe.ok).toBe(false);
    expect(probe.out).toMatch(/refused (ENOENT|EACCES)/);
  });

  it('(s3b check 5, partial: Docker on Linux with the real image and launcher; needs a run on a real Fly Machine and a Sprite) no privileged mounts: /proc/sys and /sys read-only, no writable host path, only the standard device nodes', () => {
    // Judged by the mount a path reaches (a covered mount at a stacked point is unreachable), as the launcher judges them.
    const visible = visibleMounts(info.mounts);
    const byPoint = new Map(visible.map((m) => [m.point, m]));
    const ro = (point: string) => byPoint.get(point)?.opts.split(',').includes('ro');
    expect(ro('/')).toBe(true);
    expect(ro('/proc/sys')).toBe(true);
    expect(ro('/sys')).toBe(true);
    // The only writable mounts are the child's own: a private /tmp, a fresh /dev tmpfs, its own /proc.
    const writable = visible.filter((m) => m.opts.split(',').includes('rw')).map((m) => `${m.point} ${m.fstype}`);
    for (const w of writable) expect(['/tmp tmpfs', '/dev tmpfs', '/proc proc']).toContain(w);
    expect(byPoint.get('/data')?.fstype).toBe('tmpfs');
    const dev = sh('root', `nsenter -t ${info.pid} -m -- ls -A /dev`).out.split(/\s+/).sort();
    expect(dev).toEqual(['full', 'null', 'random', 'tty', 'urandom', 'zero']);
    // Only the child is in its pid namespace.
    const procs = sh('root', `nsenter -t ${info.pid} -m -p -- ls /proc`).out.split(/\s+/).filter((p) => /^\d+$/.test(p));
    expect(procs.length).toBeLessThanOrEqual(2);
  });

  it('(s3b check 5, partial: Docker on Linux with the real image and launcher; needs a run on a real Fly Machine and a Sprite) stacked mounts are judged by the one a path reaches: two tmpfs at /run and three procs at /proc, and the child starts with its /run read-only', () => {
    // The host really has the stack (so the probe is meaningful).
    const host = sh('root', 'awk \'$5 == "/run" || $5 == "/proc" { print $5 }\' /proc/1/mountinfo').out.split(/\s+/);
    expect(host.filter((p) => p === '/run').length).toBeGreaterThanOrEqual(2);
    expect(host.filter((p) => p === '/proc').length).toBeGreaterThanOrEqual(3);
    // The child started (beforeAll), and the /run a path reaches in its namespace is read-only.
    const write = sh('root', `nsenter -t ${info.pid} -m -- sh -c 'touch /run/x'`);
    expect(write.ok).toBe(false);
    expect(write.out).toMatch(/Read-only file system/);
  });

  it('(s3b check 5, partial: Docker on Linux with the real image and launcher; needs a run on a real Fly Machine and a Sprite) no /.sprite (api.sock, bin, log) and no /etc/sideboard (host-env.json, the vault key, Sprites tokens) in the child’s namespace', () => {
    // Root on the host sees them.
    expect(sh('root', 'cat /etc/sideboard/host-env.json').out).toContain(CANARY);
    expect(sh('root', 'node -e "require(\'net\').connect(\'/.sprite/api.sock\').on(\'data\', (d) => { console.log(String(d)); process.exit(0); })"').out).toContain('sprite-api');
    // Inside the child's namespace both are empty, unreadable tmpfs.
    for (const p of ['/.sprite', '/etc/sideboard']) {
      expect(sh('root', `nsenter -t ${info.pid} -m -- ls -A ${p}`).out).toBe('');
      expect(visibleMounts(info.mounts).find((m) => m.point === p)?.fstype).toBe('tmpfs');
    }
    const read = sh('root', `nsenter -t ${info.pid} -m -- setpriv --reuid=connector --regid=connector --clear-groups cat /etc/sideboard/host-env.json /.sprite/log/sprite.log`);
    expect(read.ok).toBe(false);
    expect(read.out).not.toContain(CANARY);
    const probe = sh('root', `nsenter -t ${info.pid} -m -- setpriv --reuid=connector --regid=connector --clear-groups node -e "require('net').connect('/.sprite/api.sock').on('data', (d) => { console.log(String(d)); process.exit(0); }).on('error', (e) => { console.log('refused ' + e.code); process.exit(1); })"`);
    expect(probe.ok).toBe(false);
    expect(probe.out).toMatch(/refused (ENOENT|EACCES)/);
  });

  it('(s3b check 5, partial: Docker on Linux with the real image and launcher; needs a run on a real Fly Machine and a Sprite) the launcher fails closed: a mount it cannot make read-only stops startup, and no child runs', async () => {
    // A mount point the remount loop cannot name (a space, escaped in mountinfo): the old launcher skipped it and left it writable.
    sh('root', "mkdir -p '/mnt/a b' && mount -t tmpfs tmpfs '/mnt/a b'");
    try {
      sh('root', 'rm -f /tmp/driver2.log');
      docker('exec', '-d', '-u', 'sideboard', name, 'node', '-e', DRIVER.replaceAll('/tmp/driver.log', '/tmp/driver2.log'));
      let log = '';
      for (let i = 0; i < 50 && !log.includes('exit'); i++) {
        await sleep(200);
        log = sh('root', 'cat /tmp/driver2.log 2>/dev/null').out;
      }
      expect(log).toMatch(/exit 78/);
      const after = JSON.parse(docker('exec', '-u', 'root', name, 'node', '-e', INSPECT)) as { pid: string | null };
      // Only the first, healthy child (started before the bad mount) is running.
      expect(after.pid).toBe(info.pid);
    } finally {
      sh('root', "umount '/mnt/a b'");
    }
  });

  it('(s3b check 5, partial: Docker on Linux with the real image and launcher; needs a run on a real Fly Machine and a Sprite) still fails closed on a stack: a writable mount it cannot name, on the top of a stacked point, stops startup', async () => {
    sh('root', "mkdir -p /mnt/s && mount -t tmpfs tmpfs /mnt/s && mount -t tmpfs tmpfs /mnt/s && mkdir -p '/mnt/s/c d' && mount -t tmpfs tmpfs '/mnt/s/c d'");
    try {
      sh('root', 'rm -f /tmp/driver3.log');
      docker('exec', '-d', '-u', 'sideboard', name, 'node', '-e', DRIVER.replaceAll('/tmp/driver.log', '/tmp/driver3.log'));
      let log = '';
      for (let i = 0; i < 50 && !log.includes('exit'); i++) {
        await sleep(200);
        log = sh('root', 'cat /tmp/driver3.log 2>/dev/null').out;
      }
      expect(log).toMatch(/exit 78/);
      const after = JSON.parse(docker('exec', '-u', 'root', name, 'node', '-e', INSPECT)) as { pid: string | null };
      expect(after.pid).toBe(info.pid);
    } finally {
      sh('root', "umount '/mnt/s/c d'; umount /mnt/s; umount /mnt/s");
    }
  });

  it('(s3b check 5, partial: Docker on Linux with the real image and launcher; needs a run on a real Fly Machine and a Sprite) the launcher takes no arguments and the host cannot run anything else as root', () => {
    expect(sh('sideboard', 'sudo -n -C 4 /usr/local/bin/sideboard-connector-launch --evil').ok).toBe(false);
    expect(sh('sideboard', 'sudo -n /bin/sh -c id').ok).toBe(false);
    expect(sh('sideboard', 'sudo -n -u connector /usr/local/bin/node -e 1').ok).toBe(false);
  });
});
