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
/** A file in the container, written as root (stdin, so no quoting). */
function put(path: string, content: string): void {
  execFileSync('docker', ['exec', '-i', '-u', 'root', name, 'sh', '-c', `cat > ${path}`], { input: content, stdio: ['pipe', 'ignore', 'pipe'] });
}

/** Every connector child running in the container (uid connector). */
function childPids(): string[] {
  const out = sh('root', "for p in /proc/[0-9]*; do grep -q connector-child.cjs $p/cmdline 2>/dev/null && grep -q '^Uid:[[:space:]]*10004' $p/status 2>/dev/null && echo ${p#/proc/}; done").out;
  return out.split(/\s+/).filter(Boolean);
}

/**
 * Ground truth for writability: from the child's own root and working directory (`nsenter -r -w`; a plain
 * `nsenter -m` walks from the inspector's root, which hides a stacked or covered layout), try to create a file
 * in each directory (or open each file for append). Prints `writable <path>`, `refused <path>` or `absent <path>`.
 */
const PROBE = `for p in "$@"; do
  if [ -d "$p" ]; then f="$p/.sbx-probe-$$"; if ( : > "$f" ) 2>/dev/null; then rm -f "$f"; echo "writable $p"; else echo "refused $p"; fi
  elif [ -e "$p" ]; then if ( : >> "$p" ) 2>/dev/null; then echo "writable $p"; else echo "refused $p"; fi
  else echo "absent $p"; fi
done`;
function probeWrites(pid: string, paths: string[]): Map<string, string> {
  const out = docker('exec', '-u', 'root', name, 'nsenter', '-t', pid, '-m', '-r', '-w', '--', 'sh', '-c', PROBE, 'probe', ...paths);
  return new Map(out.split('\n').filter(Boolean).map((l) => { const [state, ...rest] = l.split(' '); return [rest.join(' '), state!]; }));
}
/** The child's mount points, decoded from mountinfo's octal escapes. */
function mountPoints(mounts: Mount[]): string[] {
  return [...new Set(mounts.map((m) => m.point.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)))))];
}

/**
 * Lay out `setup` (as root), start a child, and check from the child's own root and working directory that each
 * copy of hidden content lists empty (as root) and that its canary cannot be read (as uid connector). `teardown` runs after.
 */
async function startsWithCopiesHidden(tag: string, setup: string, teardown: string, copies: string[]): Promise<void> {
  sh('root', setup);
  let pid: string | null = null;
  try {
    const r = await launchFrom(tag, ['-u', 'sideboard', name, 'node', 'DRIVER_JS'], childPids());
    pid = r.pid;
    expect(r.log).toBe('');
    expect(pid).not.toBeNull();
    for (const c of copies) {
      expect(docker('exec', '-u', 'root', name, 'nsenter', '-t', pid!, '-m', '-r', '-w', '--', 'ls', '-A', c)).toBe('');
      const read = sh('root', `nsenter -t ${pid} -m -r -w -- setpriv --reuid=connector --regid=connector --clear-groups sh -c 'cat ${c}/* ${c}/*/* 2>&1; ls ${c} 2>&1'`);
      expect(read.out).not.toContain(CANARY);
    }
  } finally {
    if (pid) sh('root', `kill ${pid}`);
    for (let i = 0; i < 25 && pid && childPids().includes(pid); i++) await sleep(200);
    sh('root', teardown);
  }
}

/** Lay out `setup` (as root), start the launcher from the host side, and expect it to refuse: exit 78, no child. */
async function refusesToStart(tag: string, setup: string, teardown: string): Promise<void> {
  sh('root', setup);
  try {
    const before = childPids();
    const r = await launchFrom(tag, ['-u', 'sideboard', name, 'node', 'DRIVER_JS'], before);
    if (r.pid) sh('root', `kill ${r.pid}`);
    expect(r.pid).toBeNull();
    expect(r.log).toMatch(/exit 78/);
    expect(childPids()).toEqual(before);
  } finally {
    sh('root', teardown);
  }
}

/** Start a host driver (uid sideboard by default) through `cmd`; resolves to its exit line, or null if a child started instead. */
async function launchFrom(tag: string, cmd: string[], before: string[]): Promise<{ log: string; pid: string | null }> {
  const log = `/tmp/driver-${tag}.log`;
  sh('root', `rm -f ${log}`);
  put(`/opt/driver-${tag}.js`, DRIVER.replaceAll('/tmp/driver.log', log));
  docker('exec', '-d', ...cmd.map((c) => c.replaceAll('DRIVER_JS', `/opt/driver-${tag}.js`)));
  for (let i = 0; i < 60; i++) {
    await sleep(200);
    const fresh = childPids().find((p) => !before.includes(p));
    if (fresh) return { log: '', pid: fresh };
    const out = sh('root', `cat ${log} 2>/dev/null`).out;
    if (out.includes('exit')) return { log: out, pid: null };
  }
  return { log: sh('root', `cat ${log} 2>/dev/null`).out, pid: null };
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
    // Ground truth, not a copy of the launcher's rule: from the child's own root and working directory, every
    // mount point (and ./) refuses a new file, except the child's own /tmp and /dev. Paths under /proc are files
    // of the child's own fresh proc (root can open those for write without effect), so /proc/sys is judged by a
    // real sysctl file instead: an empty append to it must be refused.
    const points = mountPoints(info.mounts).filter((p) => !p.startsWith('/proc/'));
    const result = probeWrites(info.pid!, [...points, '.', '/proc/sys/kernel/hostname']);
    const writable = [...result].filter(([, state]) => state === 'writable').map(([path]) => path).sort();
    expect(writable).toEqual(['/dev', '/tmp']);
    expect(result.get('.')).toBe('refused');
    expect(result.get('/')).toBe('refused');
    expect(result.get('/sys')).toBe('refused');
    expect(result.get('/proc/sys/kernel/hostname')).toBe('refused');
    const byPoint = new Map(info.mounts.map((m) => [m.point, m]));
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
    expect(probeWrites(info.pid!, ['/run']).get('/run')).toBe('refused');
  });

  it('(s3b check 5, partial: Docker on Linux with the real image and launcher; needs a run on a real Fly Machine and a Sprite) no /.sprite (api.sock, bin, log) and no /etc/sideboard (host-env.json, the vault key, Sprites tokens) in the child’s namespace', () => {
    // Root on the host sees them.
    expect(sh('root', 'cat /etc/sideboard/host-env.json').out).toContain(CANARY);
    expect(sh('root', 'node -e "require(\'net\').connect(\'/.sprite/api.sock\').on(\'data\', (d) => { console.log(String(d)); process.exit(0); })"').out).toContain('sprite-api');
    // Inside the child's namespace both are empty, unreadable tmpfs.
    for (const p of ['/.sprite', '/etc/sideboard']) {
      expect(sh('root', `nsenter -t ${info.pid} -m -- ls -A ${p}`).out).toBe('');
      expect(probeWrites(info.pid!, [p]).get(p)).toBe('refused');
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

  it('(s3b check 5, partial: Docker on Linux with the real image and launcher; needs a run on a real Fly Machine and a Sprite) the host working directory is not inherited: one on a mount covered after the host entered it leaves the child in /, unable to write through ./', async () => {
    sh('root', 'mkdir -p /mnt/wd && mount -t tmpfs -o mode=0777 tmpfs /mnt/wd');
    const before = childPids();
    let pid: string | null = null;
    try {
      // The host shell enters /mnt/wd, then root covers it before the launcher runs: the shell keeps the covered tmpfs as ./.
      const started = launchFrom('wd', ['-u', 'sideboard', '-w', '/mnt/wd', name, 'sh', '-c', 'sleep 1; exec node DRIVER_JS'], before);
      await sleep(300);
      sh('root', 'mount -t tmpfs tmpfs /mnt/wd');
      pid = (await started).pid;
      expect(pid).not.toBeNull();
      expect(sh('root', `readlink /proc/${pid}/cwd`).out).toBe('/');
      const result = probeWrites(pid!, ['.', '/mnt/wd']);
      expect(result.get('.')).toBe('refused');
      expect(result.get('/mnt/wd')).toBe('refused');
    } finally {
      if (pid) sh('root', `kill ${pid}`);
      for (let i = 0; i < 25 && pid && childPids().includes(pid); i++) await sleep(200);
      sh('root', 'umount /mnt/wd; umount /mnt/wd');
    }
  }, 30_000);

  it('(s3b check 5, partial: Docker on Linux with the real image and launcher; needs a run on a real Fly Machine and a Sprite) a mount stacked on / (a bind over the root, made read-only from its own top, with a writable mount under the old root) stops startup', async () => {
    // A host shell in its own mount namespace stacks a bind on / and keeps the old root, with a writable /mnt/rw, as its own.
    docker('exec', '-d', '-u', 'root', name, 'unshare', '-m', 'sh', '-c', 'mkdir -p /mnt/rw && mount -t tmpfs -o mode=0777 tmpfs /mnt/rw && mount --bind / / && exec sleep 3607');
    let shell = '';
    for (let i = 0; i < 25 && !shell; i++) {
      await sleep(200);
      shell = sh('root', "for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline 2>/dev/null | grep -q '^sleep 3607' && echo ${p#/proc/}; done").out.split(/\s+/)[0] ?? '';
    }
    expect(shell).not.toBe('');
    try {
      // Read-only from a process whose / is the top (entering the namespace lands on its top-most root).
      docker('exec', '-u', 'root', name, 'nsenter', '-t', shell, '-m', '--', 'mount', '-o', 'remount,bind,ro', '/');
      // Ground truth for the layout: the top refuses a write; the old root (the shell's own) has a writable /mnt/rw.
      expect(sh('root', `nsenter -t ${shell} -m -- sh -c ': > /sbx-top-probe'`).ok).toBe(false);
      expect(sh('root', `nsenter -t ${shell} -m -r -w -- sh -c ': > /mnt/rw/probe && echo written'`).out).toBe('written');
      // The host side runs from the shell's own root and working directory.
      put(
        '/opt/driver-exit.js',
        `const { spawn } = require('node:child_process');
const child = spawn('sudo', ['-n', '-C', '4', '/usr/local/bin/sideboard-connector-launch'], { env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' }, stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
child.stdio[3].on('data', () => {});
child.on('exit', (c) => { console.log('exit ' + c); process.exit(0); });
setTimeout(() => { console.log('still running'); process.exit(0); }, 8000);
`,
      );
      const before = childPids();
      const out = execFileSync('docker', ['exec', '-u', 'root', name, 'nsenter', '-t', shell, '-m', '-r', '-w', '--', 'setpriv', '--reuid=sideboard', '--regid=sideboard', '--init-groups', 'node', '/opt/driver-exit.js'], { encoding: 'utf8', timeout: 30_000 }).trim();
      // No child ran, so nothing could write /mnt/rw: the launcher exited without starting one.
      expect(out).toBe('exit 78');
      expect(childPids()).toEqual(before);
    } finally {
      sh('root', `kill ${shell}`);
    }
  }, 30_000);

  it('(s3b check 5, partial: Docker on Linux with the real image and launcher; needs a run on a real Fly Machine and a Sprite) hiding is by path, so a copy elsewhere is hidden too: a bind of /etc/sideboard, then the child starts and /mnt/sbx refuses a read', async () => {
    await startsWithCopiesHidden('sbx', 'mkdir -p /mnt/sbx && mount --bind /etc/sideboard /mnt/sbx', 'umount /mnt/sbx', ['/mnt/sbx']);
  }, 30_000);

  it('(s3b check 5, partial: Docker on Linux with the real image and launcher; needs a run on a real Fly Machine and a Sprite) the root disk mounted again (a bind of / at /mnt/rootb): its /etc/sideboard, /.sprite and /.fly are hidden at the matching paths', async () => {
    await startsWithCopiesHidden('rootb', 'mkdir -p /mnt/rootb && mount --bind / /mnt/rootb', 'umount /mnt/rootb', ['/mnt/rootb/etc/sideboard', '/mnt/rootb/.sprite', '/mnt/rootb/.fly']);
  }, 30_000);

  it('(s3b check 5, partial: Docker on Linux with the real image and launcher; needs a run on a real Fly Machine and a Sprite) an rbind of / at /mnt/rb: every copy of a hidden path in it, /data (another device) included, is hidden', async () => {
    await startsWithCopiesHidden('rb', 'mkdir -p /mnt/rb && mount --rbind / /mnt/rb', 'umount -R /mnt/rb', ['/mnt/rb/etc/sideboard', '/mnt/rb/.sprite', '/mnt/rb/data']);
  }, 30_000);

  it('(s3b check 5, partial: Docker on Linux with the real image and launcher; needs a run on a real Fly Machine and a Sprite) a bind of /data/sub elsewhere is hidden whole', async () => {
    await startsWithCopiesHidden(
      'datasub',
      `mkdir -p /data/sub /mnt/ds && echo ${CANARY} > /data/sub/v && chown -R sideboard:sideboard /data/sub && mount --bind /data/sub /mnt/ds`,
      'umount /mnt/ds; rm -rf /data/sub',
      ['/mnt/ds'],
    );
  }, 30_000);

  it('(s3b check 5, partial: Docker on Linux with the real image and launcher; needs a run on a real Fly Machine and a Sprite) a symlinked hidden path is hidden at its target: /.sprite pointing into /srv, with /srv bound elsewhere', async () => {
    await startsWithCopiesHidden(
      'symlink',
      'mkdir -p /srv /mnt/srvb && mv /.sprite /srv/sprite && ln -s /srv/sprite /.sprite && mount --bind /srv /mnt/srvb',
      'umount /mnt/srvb; rm /.sprite && mv /srv/sprite /.sprite',
      ['/.sprite', '/srv/sprite', '/mnt/srvb/sprite'],
    );
  }, 30_000);

  it('(s3b check 5, partial: Docker on Linux with the real image and launcher; needs a run on a real Fly Machine and a Sprite) a separate mount under a hidden path (a tmpfs at /etc/sideboard/keys) bound elsewhere is hidden too', async () => {
    await startsWithCopiesHidden(
      'keys',
      `mkdir -p /etc/sideboard/keys /mnt/k && mount -t tmpfs -o mode=0700 tmpfs /etc/sideboard/keys && echo ${CANARY} > /etc/sideboard/keys/k && mount --bind /etc/sideboard/keys /mnt/k`,
      'umount /mnt/k; umount /etc/sideboard/keys; rmdir /etc/sideboard/keys',
      ['/mnt/k'],
    );
  }, 30_000);

  it('(s3b check 5, partial: Docker on Linux with the real image and launcher; needs a run on a real Fly Machine and a Sprite) a hidden path that resolves to a name with whitespace stops startup: /.sprite pointing at "/srv/s p", where /srv/s and /p exist', async () => {
    await refusesToStart(
      'space',
      'mkdir -p /srv/s /p && mv /.sprite "/srv/s p" && ln -s "/srv/s p" /.sprite',
      'rm -f /.sprite; mv "/srv/s p" /.sprite; rmdir /srv/s /p',
    );
  }, 30_000);

  it('(s3b check 5, partial: Docker on Linux with the real image and launcher; needs a run on a real Fly Machine and a Sprite) a hidden path that resolves to a name with a backslash stops startup: a literal \\040 name, also bound elsewhere', async () => {
    await refusesToStart(
      'backslash',
      'mkdir -p /srv /mnt/ab && mv /.sprite "/srv/a\\\\040b" && ln -s "/srv/a\\\\040b" /.sprite && mount --bind "/srv/a\\\\040b" /mnt/ab',
      'umount /mnt/ab; rm -f /.sprite; mv "/srv/a\\\\040b" /.sprite',
    );
  }, 30_000);

  it('(s3b check 5, partial: Docker on Linux with the real image and launcher; needs a run on a real Fly Machine and a Sprite) a copy under the host /tmp is covered by the child own /tmp: a bind of /etc/sideboard at /tmp/esb, the child starts and /tmp/esb is absent', async () => {
    sh('root', 'mkdir -p /tmp/esb && mount --bind /etc/sideboard /tmp/esb');
    let pid: string | null = null;
    try {
      const r = await launchFrom('tmpcopy', ['-u', 'sideboard', name, 'node', 'DRIVER_JS'], childPids());
      pid = r.pid;
      expect(pid).not.toBeNull();
      expect(probeWrites(pid!, ['/tmp/esb']).get('/tmp/esb')).toBe('absent');
    } finally {
      if (pid) sh('root', `kill ${pid}`);
      for (let i = 0; i < 25 && pid && childPids().includes(pid); i++) await sleep(200);
      sh('root', 'umount /tmp/esb; rmdir /tmp/esb');
    }
  }, 30_000);

  it('(s3b check 5, partial: Docker on Linux with the real image and launcher; needs a run on a real Fly Machine and a Sprite) a copy that would cover a directory the connector needs stops startup with a reason: a bind of /etc inside /data', async () => {
    await refusesToStart('etcdata', 'mkdir -p /data/etcb && mount --bind /etc /data/etcb', 'umount /data/etcb; rmdir /data/etcb');
  }, 30_000);

  it('(s3b check 5, partial: Docker on Linux with the real image and launcher; needs a run on a real Fly Machine and a Sprite) the launcher takes no arguments and the host cannot run anything else as root', () => {
    expect(sh('sideboard', 'sudo -n -C 4 /usr/local/bin/sideboard-connector-launch --evil').ok).toBe(false);
    expect(sh('sideboard', 'sudo -n /bin/sh -c id').ok).toBe(false);
    expect(sh('sideboard', 'sudo -n -u connector /usr/local/bin/node -e 1').ok).toBe(false);
  });
});
