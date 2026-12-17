import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { judgeLauncherProbe, launcherProbeScript, newCanary } from '../testing/sprites-fixture-launcher.js';

/**
 * The fixture's S3b check 5 rows (H-7, H-8; testing/sprites-fixture-launcher.ts), in process: the script parses as
 * shell, never prints its canary, and each verdict passes only on what S3b's isolation e2e accepts.
 */

/** What the script printed on a host Sprite where everything held (the shape of a real run's output). */
const GOOD = [
  'launcher: 1a2b3c4d5e6f7a8b 755 root; child: present',
  'pid: 4242 driver: ',
  'env: CONNECTOR_IPC_FD PATH  ipc=3',
  'fds: 0=/dev/null 1=/dev/null 2=/dev/null 3=socket: ',
  'ids: Uid: 10004 10004 10004 10004;Gid: 10004 10004 10004 10004;Groups: ;NoNewPrivs: 1;CapInh: 0000000000000000;CapEff: 0000000000000000;CapBnd: 0000000000000000;CapAmb: 0000000000000000;',
  'writes: absent:/.fly refused:. refused:/ refused:/.sprite refused:/data refused:/etc/sideboard refused:/proc refused:/proc/sys/kernel/hostname refused:/run refused:/sys writable:/dev writable:/tmp ',
  'hidden: /data=0 /.sprite=0 /etc/sideboard=0 /.fly=absent ',
  'outside: api.sock=socket host-env=present canary=readable-by-root',
  'reads: /data/.sb-iso/vault.key=refused /data/.sb-iso/vault.json=refused /data/.sb-iso/acme.key=refused /data/.sb-iso/relay.secret=refused /etc/sideboard/host-env.json=refused  direct=refused',
  'sock: refused ENOENT',
  'dev: full null random tty urandom zero ',
  'procs: 1',
  'stacked: run=2 proc=3',
  'net: dns=ok internet=200 control=timeout',
  'after: children=0',
].join('\n');

const swap = (key: string, value: string) => GOOD.replace(new RegExp(`^${key}: .*$`, 'm'), `${key}: ${value}`);

describe('the fixture’s launcher rows (S3b check 5 on a real host Sprite)', () => {
  it('the script is valid shell and carries its canary only where it plants and compares it', () => {
    const canary = newCanary();
    const script = launcherProbeScript(canary);
    const dir = mkdtempSync(join(tmpdir(), 'sbsp-iso-'));
    try {
      writeFileSync(join(dir, 'iso.sh'), script);
      execFileSync('/bin/sh', ['-n', join(dir, 'iso.sh')]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(script.split(canary).length - 1).toBe(1); // CANARY='…' once; everything else uses "$CANARY"
    expect(script).toContain("spawn('sudo', ['-n', '-C', '4', '/usr/local/bin/sideboard-connector-launch']");
    expect(script).toContain('nsenter -t $pid -m -r -w --'); // probes from the child's own root and cwd
    expect(() => launcherProbeScript('not-a-canary')).toThrow();
  });

  it('passes both rows on a run where everything held', () => {
    const v = judgeLauncherProbe(GOOD);
    expect([v.h7.ok, v.h8.ok]).toEqual([true, true]);
  });

  it('fails H-7 when the child is missing or is not what the launcher promises', () => {
    for (const bad of [
      swap('pid', 'none driver: exit 78 '),
      swap('env', 'CONNECTOR_IPC_FD HOME PATH  ipc=3'),
      swap('fds', '0=/dev/null 1=/dev/null 2=/dev/null 3=socket: 4=/data/vault.json '),
      swap('fds', '0=/dev/null 1=/dev/null 2=/dev/null 3=socket: 5=socket: '),
      GOOD.replace('NoNewPrivs: 1', 'NoNewPrivs: 0'),
      GOOD.replace('CapEff: 0000000000000000', 'CapEff: 00000000a80425fb'),
      GOOD.replace('Groups: ;', 'Groups: 10001 ;'),
      swap('launcher', '1a2b3c4d5e6f7a8b 755 root; child: MISSING'),
    ]) expect(judgeLauncherProbe(bad).h7.ok).toBe(false);
  });

  it('fails H-8 on any writable host path, a visible secret, the control socket or the control API', () => {
    for (const bad of [
      GOOD.replace('refused:/run', 'writable:/run'),
      GOOD.replace('refused:.', 'writable:.'),
      swap('hidden', '/data=4 /.sprite=0 /etc/sideboard=0 /.fly=absent '),
      swap('hidden', '/data=0 /.sprite=3 /etc/sideboard=0 /.fly=absent '),
      swap('hidden', '/data=0 /.sprite=0 /etc/sideboard=1 /.fly=absent '),
      GOOD.replace('/etc/sideboard/host-env.json=refused', '/etc/sideboard/host-env.json=READ'),
      GOOD.replace('direct=refused', 'direct=READ'),
      swap('sock', 'CONNECTED'),
      swap('dev', 'full null random sda tty urandom zero '),
      swap('procs', '9'),
      swap('net', 'dns=ok internet=200 control=CONNECTED'),
      swap('net', 'dns=ENOTFOUND internet=200 control=timeout'),
      swap('outside', 'api.sock=none host-env=present canary=readable-by-root'), // a probe that proved nothing
      swap('after', 'children=1'),
    ]) expect(judgeLauncherProbe(bad).h8.ok).toBe(false);
  });
});
