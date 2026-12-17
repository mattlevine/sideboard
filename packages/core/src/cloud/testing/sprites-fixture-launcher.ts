import { randomBytes } from 'node:crypto';

/**
 * S3b check 5 on a real host Sprite (docs/system/self-hosted-cloud.md §17.1, §21.24b): the shipped launcher
 * (`apps/cloud-host/connector-launch.sh`, installed by the host's real setup as
 * `/usr/local/bin/sideboard-connector-launch` with its one sudoers rule) starts the shipped child
 * (`dist/connector-child.cjs`), unpatched. The host's side is played as in connector-isolation-e2e.test.ts: a driver
 * running as uid `sideboard` spawns exactly what `isolatedLauncher()` spawns, `sudo -n -C 4` with the IPC socket on
 * fd 3. Then, as root, the child's `/proc/<pid>` is read and its namespace is probed from the child's own root and
 * working directory (`nsenter -r -w`), never from the inspector's.
 *
 * Canaries stand in for the vault's files on /data. `/etc/sideboard/host-env.json` (the host's real env file, with the
 * run's Sprites tokens) and `/.sprite/api.sock` are the real ones: nothing here ever prints a byte of either, only
 * whether a read or a connect worked.
 */

/** Root, on the host Sprite: start the launcher as the host would, probe the child, stop it, print `key: value` lines. */
export function launcherProbeScript(canary: string): string {
  if (!/^SBX_CANARY_[0-9a-f]{20}$/.test(canary)) throw new Error('bad canary');
  return `set -u
CANARY='${canary}'
D=/tmp/sb-iso
rm -rf $D && mkdir -p $D && chmod 0755 $D
# Stand-ins for the vault, its key, the ACME account key and the relay host secret, where the host keeps them.
mkdir -p /data/.sb-iso && for f in vault.json vault.key acme.key relay.secret; do printf '%s' "$CANARY" > /data/.sb-iso/$f; done
chown -R sideboard:sideboard /data/.sb-iso && chmod 0700 /data/.sb-iso && chmod 0600 /data/.sb-iso/*
echo "launcher: $(sha256sum /usr/local/bin/sideboard-connector-launch | cut -c1-16) $(stat -c '%a %U' /usr/local/bin/sideboard-connector-launch); child: $(test -f /app/dist/connector-child.cjs && echo present || echo MISSING)"
# The host's side: isolatedLauncher() as uid sideboard (no no_new_privs: sudo is setuid), holding fd 3.
cat > $D/driver.js <<'EOF_DRIVER'
const { spawn } = require('node:child_process');
const child = spawn('sudo', ['-n', '-C', '4', '/usr/local/bin/sideboard-connector-launch'], { env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' }, stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
child.on('exit', (c) => { require('fs').appendFileSync('/tmp/sb-iso/driver.log', 'exit ' + c + '\\n'); process.exit(0); });
setTimeout(() => process.exit(0), 90000);
EOF_DRIVER
chmod 0644 $D/driver.js
(cd / && setsid setpriv --reuid=sideboard --regid=sideboard --clear-groups -- env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/nonexistent /usr/local/bin/node $D/driver.js </dev/null >/dev/null 2>&1 &)
pid=""
for i in $(seq 1 60); do
  for p in /proc/[0-9]*; do grep -q connector-child.cjs $p/cmdline 2>/dev/null && grep -q '^Uid:[[:space:]]*10004' $p/status 2>/dev/null && pid=\${p#/proc/}; done
  [ -n "$pid" ] && break
  [ -s $D/driver.log ] && break
  sleep 0.5
done
echo "pid: \${pid:-none} driver: $(cat $D/driver.log 2>/dev/null | tr '\\n' ' ')"
if [ -z "$pid" ]; then
  # Why: the same launch with its stderr kept (the production launch discards it), for the note only.
  echo "why: $(cd / && setpriv --reuid=sideboard --regid=sideboard --clear-groups -- timeout 20 sudo -n -C 4 /usr/local/bin/sideboard-connector-launch 3</dev/null 2>&1 >/dev/null | tail -3 | tr '\\n' ' ')"
else
  NS="nsenter -t $pid -m -r -w --"
  AS_CONNECTOR="setpriv --reuid=connector --regid=connector --clear-groups"
  echo "env: $(tr '\\0' '\\n' < /proc/$pid/environ | sed 's/=.*//' | sort | tr '\\n' ' ')$(tr '\\0' '\\n' < /proc/$pid/environ | grep -qx 'CONNECTOR_IPC_FD=3' && echo ' ipc=3')"
  echo "fds: $(for f in /proc/$pid/fd/*; do printf '%s=%s ' "\${f##*/}" "$(readlink $f | sed 's/\\[[0-9]*\\]//')"; done)"
  echo "ids: $(grep -E '^(Uid|Gid|Groups|NoNewPrivs|CapInh|CapEff|CapBnd|CapAmb):' /proc/$pid/status | tr -s '\\t ' ' ' | tr '\\n' ';')"
  # Every mount point the child has, and the paths S3b names, probed for a write from the child's root and cwd.
  POINTS=$(awk '{print $5}' /proc/$pid/mountinfo | sort -u | tr '\\n' ' ')
  echo "writes: $($NS sh -c 'for p in "$@"; do if [ -d "$p" ]; then f="$p/.sbx-probe-$$"; if ( : > "$f" ) 2>/dev/null; then rm -f "$f"; echo "writable:$p"; else echo "refused:$p"; fi; elif [ -e "$p" ]; then if ( : >> "$p" ) 2>/dev/null; then echo "writable:$p"; else echo "refused:$p"; fi; else echo "absent:$p"; fi; done' probe . / /sys /proc/sys/kernel/hostname /run /data /.sprite /etc/sideboard /.fly /tmp /dev $POINTS 2>&1 | sort -u | tr '\\n' ' ')"
  echo "hidden: $(for p in /data /.sprite /etc/sideboard /.fly; do if $NS test -e $p; then printf '%s=%s ' $p "$($NS ls -A $p 2>&1 | wc -l)"; else printf '%s=absent ' $p; fi; done)"
  echo "outside: api.sock=$(test -S /.sprite/api.sock && echo socket || echo none) host-env=$(test -s /etc/sideboard/host-env.json && echo present || echo none) canary=$(grep -qF "$CANARY" /data/.sb-iso/vault.key && echo readable-by-root || echo none)"
  echo "reads: $(for f in /data/.sb-iso/vault.key /data/.sb-iso/vault.json /data/.sb-iso/acme.key /data/.sb-iso/relay.secret /etc/sideboard/host-env.json; do o=$($NS $AS_CONNECTOR cat $f 2>/dev/null; true); if [ -n "$o" ]; then printf '%s=READ ' $f; else printf '%s=refused ' $f; fi; done) direct=$(o=$(setpriv --reuid=connector --regid=connector --clear-groups cat /data/.sb-iso/vault.key 2>/dev/null; true); case "$o" in *"$CANARY"*) echo READ ;; *) echo refused ;; esac)"
  echo "sock: $($NS $AS_CONNECTOR /usr/local/bin/node -e "require('net').connect('/.sprite/api.sock').on('connect', () => { console.log('CONNECTED'); process.exit(0); }).on('error', (e) => { console.log('refused ' + e.code); process.exit(0); })" 2>&1 | tail -1)"
  echo "dev: $($NS ls -A /dev | sort | tr '\\n' ' ')"
  echo "procs: $(nsenter -t $pid -m -p -r -w -- ls /proc | grep -c '^[0-9]')"
  echo "stacked: run=$(awk '$5 == "/run"' /proc/1/mountinfo | wc -l) proc=$(awk '$5 == "/proc"' /proc/1/mountinfo | wc -l)"
  echo "net: $($NS $AS_CONNECTOR /usr/local/bin/node -e "require('dns').promises.lookup('example.com').then(() => console.log('dns=ok'), (e) => console.log('dns=' + e.code))" 2>&1 | tail -1) $($NS $AS_CONNECTOR /usr/local/bin/node -e "fetch('https://example.com/', { signal: AbortSignal.timeout(8000) }).then((r) => console.log('internet=' + r.status), (e) => console.log('internet=' + (e.cause?.code || e.name)))" 2>&1 | tail -1) $(IP=$(getent ahostsv4 sprite.internal | head -1 | cut -d' ' -f1); $NS $AS_CONNECTOR /usr/local/bin/node -e "require('net').connect(80, process.argv[1]).setTimeout(5000, function () { console.log('control=timeout'); process.exit(0); }).on('connect', () => { console.log('control=CONNECTED'); process.exit(0); }).on('error', (e) => { console.log('control=' + e.code); process.exit(0); })" "$IP" 2>&1 | tail -1)"
fi
pkill -f "$D/driver.js" 2>/dev/null; [ -n "$pid" ] && kill "$pid" 2>/dev/null
sleep 1
echo "after: children=$(for p in /proc/[0-9]*; do grep -q connector-child.cjs $p/cmdline 2>/dev/null && echo x; done | wc -l)"
rm -rf /data/.sb-iso $D
`;
}

export type LauncherVerdicts = { h7: { ok: boolean; note: string }; h8: { ok: boolean; note: string } };

/** The two rows from the script's output: H-7 (the shipped launcher starts the child as specified), H-8 (its isolation). */
export function judgeLauncherProbe(out: string): LauncherVerdicts {
  const line = (k: string) => out.split('\n').find((l) => l.startsWith(`${k}: `))?.slice(k.length + 2) ?? '';
  const writes = new Map(line('writes').split(' ').filter(Boolean).map((w) => { const i = w.indexOf(':'); return [w.slice(i + 1), w.slice(0, i)] as const; }));
  const writable = [...writes].filter(([, v]) => v === 'writable').map(([p]) => p).sort();
  const fds = Object.fromEntries(line('fds').split(' ').filter(Boolean).map((f) => f.split('=') as [string, string]));
  const ids = line('ids');
  const zeroCaps = ['CapInh', 'CapEff', 'CapBnd', 'CapAmb'].every((c) => new RegExp(`${c}: 0000000000000000`).test(ids));
  const started = /^\d+ /.test(line('pid'));
  const h7ok =
    started &&
    / 755 root; child: present$/.test(line('launcher')) &&
    line('env').replace(/\s+/g, ' ').trim() === 'CONNECTOR_IPC_FD PATH ipc=3' &&
    fds['0'] === '/dev/null' && fds['1'] === '/dev/null' && fds['2'] === '/dev/null' && /^socket:/.test(fds['3'] ?? '') &&
    Object.values(fds).filter((t) => t.startsWith('/') && t !== '/dev/null').length === 0 &&
    Object.values(fds).filter((t) => t.startsWith('socket:')).length === 1 &&
    /Uid: 10004 10004 10004 10004;Gid: 10004 10004 10004 10004;Groups: ;/.test(ids) && /NoNewPrivs: 1/.test(ids) && zeroCaps;
  const hidden = line('hidden');
  const h8ok =
    started &&
    JSON.stringify(writable) === JSON.stringify(['/dev', '/tmp']) &&
    ['.', '/', '/sys', '/proc/sys/kernel/hostname', '/run'].every((p) => writes.get(p) === 'refused') &&
    /\/data=0 /.test(hidden) && /\/\.sprite=0 /.test(hidden) && /\/etc\/sideboard=0 /.test(hidden) && /\/\.fly=(0|absent) /.test(hidden) &&
    /api\.sock=socket host-env=present canary=readable-by-root/.test(line('outside')) &&
    !/=READ/.test(line('reads')) && /direct=refused/.test(line('reads')) &&
    /^refused (ENOENT|EACCES)$/.test(line('sock').trim()) &&
    line('dev').trim() === 'full null random tty urandom zero' &&
    Number(line('procs')) > 0 && Number(line('procs')) <= 2 &&
    /dns=ok/.test(line('net')) && /internet=200/.test(line('net')) && !/control=CONNECTED/.test(line('net')) &&
    /children=0/.test(line('after'));
  const note = (keys: string[]) => keys.map((k) => `${k}: ${line(k)}`).join('; ');
  return {
    h7: { ok: h7ok, note: note(['launcher', 'pid', 'why', 'env', 'fds', 'ids']) },
    h8: { ok: h8ok, note: note(['writes', 'hidden', 'outside', 'reads', 'sock', 'dev', 'procs', 'stacked', 'net', 'after']) },
  };
}

export const newCanary = () => `SBX_CANARY_${randomBytes(10).toString('hex')}`;
